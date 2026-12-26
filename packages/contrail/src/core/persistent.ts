import {
  JetstreamLiveSubscription,
  JetstreamPositionError,
  type JetstreamLiveEvent,
} from "./jetstream-live";
import type { ContrailConfig, IngestEvent, Database, Logger, ResolvedContrailConfig } from "./types";
import {
  getCollectionNsids,
  getDependentNsids,
  getDiscoverableNsids,
  repositoryAllowed,
  buildFeedTargetCaps,
  jetstreamServices,
  resolveConfig,
} from "./types";
import {
  getLivePosition,
  isNamespaceReplacedError,
  loadKnownActorDids,
  namespacedEpoch,
  saveRejected,
} from "./db";
import { ingestRecords } from "./ingest";
import { refreshStaleIdentities } from "./identity";
import { repositoryExcludedByDid } from "./exclusion";
import { ingestDiagnosticsStatement } from "./diagnostics";
import { backfillFollowersFromConstellation } from "./constellation";
import { createIngestState } from "./jetstream";
import {
  FEED_PRUNE_RECOVERY_INTERVAL_MS,
  maybeOptimize,
  runFeedPruneSlice,
  runGrownFeedPrune,
} from "./maintenance";
import {
  findTakeover,
  forgetTakeover,
  isPositionLost,
  isIdleTimeout,
  resumeSession,
  type LiveSession,
} from "./failover";
import {
  accountUpdate,
  proofCollections,
  PROOF_COLLECTION,
  commitToIngestEvent,
  flushIdentityUpdates,
  jetstreamCheckpointStatements,
  prepareLiveIngestSession,
  quarantineRollbackTakedowns,
  upsertAccountUpdate,
  WitnessedPositionTracker,
} from "./live-ingest";
import {
  accountUpdateStatements,
  knownAccountDids,
  MODERATION_ACTION_NSID,
  type AccountUpdate,
} from "./moderation";
import { sleepAbortable } from "./scheduling";

/** With several services, how long new events without a witnessed time are read
 * before the service counts as failing. At least as long as it took to read the
 * stored ones again, so that a long stretch is not mostly read again. */
const UNPROVEN_MS = 60_000;

/** Time for one search for another Jetstream service. It continues with the next
 * failed connection. */
const SEARCH_MS = 30_000;

/** How often the long-lived persistent loop runs a bounded feed sweep. The
 *  process stays resident, so this in-memory throttle is reliable here (unlike
 *  the recycling cron isolate). */
const FEED_SWEEP_INTERVAL_MS = 10_000;

export interface PersistentJetstreamSubscription
  extends AsyncIterable<JetstreamLiveEvent> {
  /** Effective initial source coordinate, when the transport exposes one. */
  cursor?: number | null;
}

export interface PersistentIngestOptions {
  batchSize?: number;
  flushIntervalMs?: number;
  signal?: AbortSignal;
  /** Override subscription creation for testing or a custom transport. */
  createSubscription?: (
    cursor: number | null,
    signal?: AbortSignal,
  ) => PersistentJetstreamSubscription;
  logger?: Logger;
}

function getLogger(config: ContrailConfig, options?: PersistentIngestOptions): Logger {
  return options?.logger ?? config.logger ?? console;
}

export async function runPersistent(
  db: Database,
  config: ContrailConfig,
  options?: PersistentIngestOptions,
): Promise<void> {
  // Ingestion, count updates, and query planning read `_resolved`
  // and silently skip features when it's missing. The Contrail class resolves
  // in its constructor; callers using this raw export must also get a resolved
  // config, so do it defensively here. resolveConfig is idempotent.
  if (!(config as ResolvedContrailConfig)._resolved) {
    config = resolveConfig(config);
  }
  const log = getLogger(config, options);
  const batchSize = options?.batchSize ?? 50;
  const flushIntervalMs = options?.flushIntervalMs ?? 5_000;
  const signal = options?.signal;
  const state = createIngestState();
  const feedState = {
    lastFeedSweepMs: 0,
    lastFullFeedPassMs: 0,
    feedDirty: false,
  };
  const services = jetstreamServices(config.jetstreams ?? []);
  const pooled = services.length > 1;
  if (pooled && options?.createSubscription) {
    throw new TypeError("createSubscription reads one source; configure a single Jetstream service with it");
  }

  await prepareLiveIngestSession(db, config, services, state);

  // Load known DIDs for dependent collection filtering
  const dependentCollections: Set<string> = new Set(getDependentNsids(config));
  let knownDids: Set<string> | undefined;
  if (dependentCollections.size > 0) {
    knownDids = await loadKnownActorDids(db, config);
    state.cachedKnownDids = knownDids;
    log.log(`Loaded ${knownDids.size} known DIDs from database`);
  }

  const collections = getCollectionNsids(config);
  let reconnectAttempts = 0;
  let takeover: LiveSession | null = null;

  while (!signal?.aborted) {
    const position = await getLivePosition(db, services);
    await quarantineRollbackTakedowns(db, position, log);
    const session: LiveSession = takeover ?? resumeSession(position, pooled);
    if (session.verify && options?.createSubscription) {
      throw new JetstreamPositionError(
        `the source has rejected the saved cursor ${position.cursor}, and a custom subscription cannot be verified`,
      );
    }
    takeover = null;
    const { cursor } = session;
    log.log(`Starting persistent ingestion. Cursor: ${cursor ?? "none"}, Collections: ${collections.join(", ")}`);

    // Failures of the service, as opposed to those of the database.
    let failure: unknown;
    try {
      const stream = await streamAndFlush(db, config, session, {
        batchSize,
        flushIntervalMs,
        signal,
        collections,
        knownDids,
        newlyKnownDids: new Set<string>(),
        feedState,
        log,
        createSubscription: options?.createSubscription,
      });
      // Otherwise a service that closes every connection is redialed in a tight
      // loop, and never counts as failing.
      if (pooled && !stream.failure && !stream.progressed && !signal?.aborted) {
        stream.failure = new Error(`${session.service} closed the connection without sending anything new`);
      }
      if (pooled && (stream.progressed || isIdleTimeout(stream.failure))) reconnectAttempts = 0;
      if (stream.failure) {
        failure = stream.failure;
        throw failure;
      }
      reconnectAttempts = 0;
    } catch (err) {
      if (signal?.aborted) break;
      // Retrying a lost position until the service accepts the number again, at
      // another event, would turn this error into silent loss.
      if (isPositionLost(err) && !session.fence.replaces) await saveRejected(db, position);
      if (!pooled && !position.rollback && isPositionLost(err)) throw err;
      log.error(`${failure ? "Jetstream connection" : "Persistent ingestion"} error: ${err}`);
      const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 30_000);
      reconnectAttempts++;
      log.log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempts})...`);
      await sleepAbortable(delay, signal);
      if ((pooled || position.rollback) && failure && !signal?.aborted) {
        // Silence arrives here too: the client ends a connection that delivered
        // nothing for a minute. Read again, as the stream may have saved more.
        try {
          const current = await getLivePosition(db, services);
          if (session.fence.replaces && current.namespace !== session.fence.namespace) {
            // The other service failed before anything was saved from it. That says
            // nothing about the current one, which is tried again first.
            if (isPositionLost(failure)) await forgetTakeover(db, current, session.service);
          } else {
            takeover = await findTakeover(db, config, services, current, {
              failure,
              log,
              signal,
              limitMs: SEARCH_MS,
            });
          }
        } catch (error) {
          log.error(`Could not look for another Jetstream service: ${error}`);
        }
      }
    }
  }

  log.log("Persistent ingestion stopped");
}

interface PersistentFeedState {
  lastFeedSweepMs: number;
  lastFullFeedPassMs: number;
  feedDirty: boolean;
}

interface StreamOptions {
  batchSize: number;
  flushIntervalMs: number;
  signal?: AbortSignal;
  collections: string[];
  knownDids?: Set<string>;
  /** DIDs that crossed from unknown→known during this stream's lifetime.
   *  Drained on each flush so Constellation reverse-lookups can run for them. */
  newlyKnownDids?: Set<string>;
  feedState: PersistentFeedState;
  log: Logger;
  createSubscription?: PersistentIngestOptions["createSubscription"];
}

async function streamAndFlush(
  db: Database,
  config: ContrailConfig,
  session: LiveSession,
  opts: StreamOptions,
): Promise<{ progressed: boolean; failure?: unknown }> {
  const { batchSize, flushIntervalMs, signal, collections, knownDids, feedState, log } = opts;
  const { cursor } = session;
  let fence = session.fence;
  const sourceEpoch = namespacedEpoch(config.orderedSource?.epoch, fence.namespace);

  // Ends the read when the caller stops, or when another process moved to a
  // different service: nothing this stream reads can be saved any more then.
  const streamAbort = new AbortController();
  let replaced: unknown;
  const subscription = opts.createSubscription
    ? opts.createSubscription(cursor, signal)
    : new JetstreamLiveSubscription({
        url: session.service,
        verify: session.verify,
        verifyCollection: session.verifyCollection,
        includeStart: session.includeStart,
        wantedCollections: proofCollections(collections, session.provable, session.verifyCollection),
        ...(cursor !== null ? { cursor } : {}),
        signal: streamAbort.signal,
        onConnectionOpen() { log.log("Connected to Jetstream v2"); },
        onConnectionClose(event) { log.log(`Disconnected: ${event.code ?? ""} ${event.reason ?? ""}`); },
        onConnectionError(event) { log.error("Jetstream v2 error:", event.error); },
      });

  // A fresh v2 subscription begins from a timestamp-domain overlap bridge.
  // Persist that exact lower bound before the first pull so failed connection
  // attempts cannot create progressively newer bridges and skip the outage.
  const initialCursor = cursor === null ? subscription.cursor : null;
  if (initialCursor !== null && initialCursor !== undefined) {
    if (!Number.isSafeInteger(initialCursor) || initialCursor < 0) {
      throw new TypeError(
        "persistent Jetstream subscription cursor must be a non-negative safe integer",
      );
    }
    await db.batch(jetstreamCheckpointStatements(db, config, initialCursor, null, fence));
  }

  const dependentCollections = new Set(getDependentNsids(config));
  const discoverableCollections = new Set(getDiscoverableNsids(config));
  // Tracks actors newly seen in discoverable commits in the unflushed buffer
  // (`pendingKnownDids`) and in the currently flushing batch
  // (`inFlightKnownDids`) so dependent commits arriving while a flush is in
  // flight or retrying stay buffered until `knownDids` is updated.
  let pendingKnownDids = knownDids ? new Set<string>() : undefined;
  let inFlightKnownDids: Set<string> | undefined;
  const buffer: IngestEvent[] = [];
  // Newest account event per actor; stored state only depends on the newest.
  const accountBuffer = new Map<string, AccountUpdate>();
  // Latest handle per actor; flushed in DB batches instead of serially on the stream loop.
  const identityBuffer = new Map<string, string>();
  const bufferAccount = (update: AccountUpdate) => {
    upsertAccountUpdate(accountBuffer, update);
  };
  /** Drop network-wide account traffic for actors this instance holds no data
   * for before it costs SQL. Batch authors stay: their records commit first. */
  const relevantAccounts = async (
    updates: AccountUpdate[],
    batch: IngestEvent[],
  ): Promise<AccountUpdate[]> => {
    const local = new Set(batch.map((event) => event.did));
    const unresolved = updates
      .map((u) => u.did)
      .filter((did) => !local.has(did) && !knownDids?.has(did));
    const known = await knownAccountDids(db, config, unresolved);
    return updates.filter(
      (u) => local.has(u.did) || knownDids?.has(u.did) || known.has(u.did),
    );
  };
  // Highest fully handled v2 seq not yet committed. This includes identity
  // events, so a commit-quiet stream still advances and does not replay global
  // identity traffic forever after restart.
  let pendingCursor: number | null = null;
  let progressed = false;
  // Events after it that cannot be proven later: since when, and up to which seq.
  let unprovenSince: number | null = null;
  let unprovenThrough: number | null = null;
  // How long it took to read stored events again.
  let rereadSince: number | null = null;
  let rereadMs = 0;
  // Moves with `pendingCursor`: both describe the last accounted event.
  const tracker = new WitnessedPositionTracker(session);
  const accounted = (event: JetstreamLiveEvent) => {
    tracker.account(event);
    // Only an event that can be proven later counts as progress. See `flushWork`
    // for the others.
    if (session.provable && event.witnessed_us === undefined) {
      unprovenSince ??= Date.now();
      unprovenThrough = event.seq;
      return;
    }
    unprovenSince = null;
    unprovenThrough = null;
    pendingCursor = Math.max(pendingCursor ?? 0, event.seq);
    progressed = true;
  };
  // Commits from `excludeRepos.dids` dropped before buffering, counted in the
  // diagnostics with the next checkpoint.
  let pendingExcluded = 0;
  const takeExcludedDiagnostics = () => {
    const count = pendingExcluded;
    pendingExcluded = 0;
    const statement = count ? ingestDiagnosticsStatement(db, { excluded_repository: count }) : null;
    return { count, statements: statement ? [statement] : [] };
  };
  // Serializes the periodic timer flush and main-loop flushes (the timer is a
  // second entry point on another tick). Chaining rather than skipping means
  // the final flush always runs after any in-flight one.
  let flushPending: Promise<void> = Promise.resolve();

  const flushIdentities = async (entries: Array<[string, string]>) => {
    await flushIdentityUpdates(db, entries, batchSize, fence, (chunk, err) => {
      log.warn(`Identity update batch failed (${chunk.length}): ${err}`);
    });
  };

  const flushWork = async (last: boolean) => {
    const proven = pendingCursor;
    pendingCursor = null;
    // Read with the checkpoint: events accounted during the writes below belong
    // to the next one. A failed flush reads the then current position again.
    let position = tracker.position();
    let checkpoint = proven;
    // A connection that ends without better progress saves how far it stored, so
    // the next one goes on from there. It still starts at the last event that can
    // be proven, and reads over the stored ones.
    if (last && proven === null && unprovenThrough !== null && position) {
      checkpoint = unprovenThrough;
      position = { ...position, unproven: true };
    }
    const identityEntries = identityBuffer.size > 0 ? [...identityBuffer] : [];
    identityBuffer.clear();
    if (buffer.length > 0 || accountBuffer.size > 0) {
      const batch = buffer.splice(0);
      const flushingKnownDids = pendingKnownDids;
      if (pendingKnownDids) {
        inFlightKnownDids = flushingKnownDids;
        pendingKnownDids = new Set<string>();
      }
      const accountBatch = [...accountBuffer.values()];
      accountBuffer.clear();
      const lastCursor = session.provable
        ? (checkpoint ?? session.committed ?? initialCursor!)
        : Math.max(checkpoint ?? 0, ...batch.map((event) => Number(event.source?.cursor)));
      let ingestResult: Awaited<ReturnType<typeof ingestRecords>>;
      const early = takeExcludedDiagnostics();
      try {
        const accounts = await relevantAccounts(accountBatch, batch);
        ingestResult = await ingestRecords(db, batch, config, {
          knownDids,
          trailingStatements: [
            ...early.statements,
            ...accountUpdateStatements(db, accounts, config, sourceEpoch, fence.namespace !== null),
            ...jetstreamCheckpointStatements(db, config, lastCursor, position, fence),
          ],
        });
      } catch (error) {
        // The cursor transaction failed, so keep this exact batch at the front
        // for the timer's next attempt rather than losing it in memory.
        buffer.unshift(...batch);
        pendingExcluded += early.count;
        if (flushingKnownDids && pendingKnownDids) {
          for (const did of flushingKnownDids) pendingKnownDids.add(did);
        }
        inFlightKnownDids = undefined;
        for (const update of accountBatch) bufferAccount(update);
        for (const [did, handle] of identityEntries) {
          if (!identityBuffer.has(did)) identityBuffer.set(did, handle);
        }
        const unsaved = session.provable ? proven : lastCursor;
        if (unsaved !== null) pendingCursor = Math.max(pendingCursor ?? 0, unsaved);
        throw error;
      }
      // A takeover is durable with its first checkpoint.
      fence = { namespace: fence.namespace };
      const { accepted, discoveredDids } = ingestResult;

      if (knownDids) {
        for (const did of discoveredDids) {
          knownDids.add(did);
          opts.newlyKnownDids?.add(did);
        }
      }
      inFlightKnownDids = undefined;

      if (identityEntries.length > 0) {
        await flushIdentities(identityEntries);
      }

      // A feed can only go over cap right after this batch's fan-out or follow
      // backfill, so prune the feeds it grew (see the cron path in
      // jetstream.ts). If the fan-out overflowed the budget or the prune
      // failed, the sweep below picks up the rest.
      if (config.feeds) {
        try {
          if (await runGrownFeedPrune(db, config, accepted)) {
            feedState.feedDirty = true;
          }
        } catch (err) {
          log.warn(`Grown-feed prune failed: ${err}`);
          feedState.feedDirty = true;
        }
      }

      const uniqueDids = [...new Set(accepted.map((e) => e.did))];
      if (uniqueDids.length > 0) {
        try {
          await refreshStaleIdentities(db, uniqueDids, config);
        } catch (err) {
          log.warn(`Identity refresh failed: ${err}`);
        }
      }

      // Drain newly-known DIDs and ask Constellation for back-edges. It prunes
      // the feeds its follows backfill; whatever a failed backfill leaves over
      // cap waits for the recovery pass.
      if (config.feeds && opts.newlyKnownDids && opts.newlyKnownDids.size > 0) {
        const drained = [...opts.newlyKnownDids];
        opts.newlyKnownDids.clear();
        for (const subj of drained) {
          try {
            await backfillFollowersFromConstellation(db, config, subj);
          } catch (err) {
            log.warn(`[constellation] subject=${subj} failed: ${err}`);
          }
        }
      }

      // Opt-in planner-stat maintenance (gated + persisted cadence).
      try {
        await maybeOptimize(db, config, log);
      } catch (err) {
        log.warn(`[maintenance] optimize check failed: ${err}`);
      }

      log.log(
        `Flushed ${accepted.length}/${batch.length} records. Cursor: ${lastCursor}`,
      );
    } else {
      if (identityEntries.length > 0) {
        await flushIdentities(identityEntries);
      }
      if (checkpoint !== null) {
        const early = takeExcludedDiagnostics();
        try {
          await db.batch([...early.statements, ...jetstreamCheckpointStatements(db, config, checkpoint, position, fence)]);
          fence = { namespace: fence.namespace };
        } catch (error) {
          if (proven !== null) pendingCursor = Math.max(pendingCursor ?? 0, proven);
          pendingExcluded += early.count;
          throw error;
        }
      }
    }

    // Bounded, cursored feed prune (see sweepFeedItems / runFeedPruneSlice).
    // Runs whether or not this tick had events: a batch whose grown-feed prune
    // overflowed or failed is swept promptly (throttled by the sweep
    // interval), and the recovery interval still fires on a fully idle
    // stream — the timer drives this flush, and
    // the old "return early when the buffer is empty" path starved recovery,
    // so over-cap rows from a lowered cap or a bulk import never drained while
    // the stream was quiet. The recovery clock tracks the last *completed*
    // full pass (not the last slice), so an overdue pass keeps slicing each
    // tick until the cursor wraps rather than advancing one slice per interval.
    if (config.feeds) {
      const caps = buildFeedTargetCaps(config);
      if (caps.size > 0) {
        const now = Date.now();
        const dirtyDue =
          feedState.feedDirty &&
          now - feedState.lastFeedSweepMs > FEED_SWEEP_INTERVAL_MS;
        const recoveryDue =
          now - feedState.lastFullFeedPassMs > FEED_PRUNE_RECOVERY_INTERVAL_MS;
        if (dirtyDue || recoveryDue) {
          const { pruned, done } = await runFeedPruneSlice(db, config);
          if (done) feedState.lastFullFeedPassMs = now;
          if (dirtyDue) {
            feedState.feedDirty = false;
            feedState.lastFeedSweepMs = now;
          }
          if (pruned > 0) {
            log.log(
              `Pruned ${pruned} feed items (sweep, reason=${dirtyDue ? "dirty" : "recovery"})`,
            );
          }
        }
      }
    }
  };
  const flush = (last = false): Promise<void> => {
    const work = flushPending.catch(() => {}).then(() => flushWork(last));
    flushPending = work;
    return work;
  };

  // Periodic flush decoupled from the main loop. Runs even when Jetstream is
  // idle, which is the whole point — without it, buffered events strand until
  // the next event or abort. Errors log and retry next interval rather than
  // propagate, so transient DB hiccups don't force a reconnect.
  const flushTimer = setInterval(() => {
    flush().catch((err) => {
      log.error(`Timer flush failed: ${err}`);
      if (isNamespaceReplacedError(err)) {
        replaced = err;
        streamAbort.abort();
      }
    });
  }, flushIntervalMs);

  const onAbort = () => {
    clearInterval(flushTimer);
    streamAbort.abort();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const iterator = subscription[Symbol.asyncIterator]();
  let failure: unknown;

  try {
    while (!streamAbort.signal.aborted) {
      // Per-iteration abort race so the handler can be removed synchronously
      // after the race settles — otherwise addEventListener calls accumulate on
      // the signal across the streamAndFlush lifetime.
      let abortHandler!: () => void;
      const abortPromise = new Promise<IteratorResult<any>>((resolve) => {
        abortHandler = () => resolve({ value: undefined, done: true });
        streamAbort.signal.addEventListener("abort", abortHandler, { once: true });
      });

      let result: IteratorResult<any>;
      try {
        // Only promises of this iteration: one that outlives it would keep a
        // reaction for every event of the stream.
        result = await Promise.race([iterator.next(), abortPromise]);
      } catch (error) {
        failure = error ?? new Error("the subscription failed");
        break;
      } finally {
        streamAbort.signal.removeEventListener("abort", abortHandler);
      }

      if (result.done) break;
      const event = result.value;
      if (event.witnessed_us === undefined && unprovenSince !== null && Date.now() - unprovenSince > Math.max(UNPROVEN_MS, rereadMs)) {
        failure = new Error(
          `${session.service} goes on without a witnessedAt. What it sent is stored, and read again ` +
            `from seq ${tracker.position()?.witnessedSeq} until an event has one`,
        );
        break;
      }
      // Read again only to prove where the stream starts.
      if (
        session.start &&
        session.committed !== null &&
        event.seq <= session.committed
      ) {
        rereadSince ??= Date.now();
        rereadMs = Date.now() - rereadSince;
        continue;
      }

      if (event.kind === "commit" && event.commit.collection === PROOF_COLLECTION && !collections.includes(PROOF_COLLECTION)) {
        accounted(event);
        continue;
      }
      if (event.kind === "commit" && repositoryExcludedByDid(config, event.did)) {
        pendingExcluded++;
      } else if (event.kind === "commit" && repositoryAllowed(config, event.commit.collection, event.did)) {
        const { commit } = event;
        if (
          commit.collection === MODERATION_ACTION_NSID &&
          !config.moderation?.moderators.includes(event.did)
        ) {
          accounted(event);
          continue;
        }
        if (
          pendingKnownDids &&
          discoverableCollections.has(commit.collection) &&
          commit.collection !== MODERATION_ACTION_NSID &&
          commit.operation !== "delete"
        ) {
          pendingKnownDids.add(event.did);
        }
        if (
          commit.operation !== "delete" &&
          commit.collection !== MODERATION_ACTION_NSID &&
          dependentCollections.has(commit.collection) &&
          knownDids &&
          !knownDids.has(event.did) &&
          !pendingKnownDids?.has(event.did) &&
          !inFlightKnownDids?.has(event.did)
        ) {
          accounted(event);
          continue;
        }

        buffer.push(
          commitToIngestEvent(
            event,
            config,
            config.orderedSource?.source ?? "jetstream",
            sourceEpoch,
          ),
        );
      } else if (event.kind === "account") {
        bufferAccount(accountUpdate(event));
      } else if (
        event.kind === "identity" &&
        event.identity.handle !== undefined
      ) {
        identityBuffer.set(event.did, event.identity.handle);
      }

      accounted(event);

      // Account and identity events are mostly unrelated network traffic;
      // flush them on the timer unless enough distinct actors accumulate.
      if (
        buffer.length >= batchSize ||
        accountBuffer.size >= batchSize * 10 ||
        identityBuffer.size >= batchSize * 10
      ) {
        await flush();
      }
    }
  } finally {
    clearInterval(flushTimer);
    signal?.removeEventListener("abort", onAbort);
    try {
      const closing = iterator.return?.({ value: undefined, done: true });
      // A custom source may still be waiting for its next event.
      if (replaced) Promise.resolve(closing).catch(() => {});
      else await closing;
    } finally {
      await flush(true);
    }
  }
  if (replaced) throw replaced;
  return { progressed, failure };
}
