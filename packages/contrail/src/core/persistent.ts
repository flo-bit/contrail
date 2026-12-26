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
import { createIngestState } from "./jetstream";
import {
  maybeOptimize,
} from "./maintenance";
import {
  findTakeover,
  forgetTakeover,
  isPositionLost,
  isIdleTimeout,
  noteQuiet,
  FAILOVER_AFTER_MS,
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
  upsertAccountUpdate,
  WitnessedPositionTracker,
} from "./live-ingest";
import {
  accountUpdateStatements,
  indexedAuthors,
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
  const services = jetstreamServices(config.jetstreams ?? []);
  const pooled = services.length > 1;
  if (pooled && options?.createSubscription) {
    throw new TypeError("createSubscription reads one source; configure a single Jetstream service with it");
  }

  await prepareLiveIngestSession(db, config, services, state);

  const dependent = getDependentNsids(config).length > 0;
  let scope: ActorScope | undefined;

  const collections = getCollectionNsids(config);
  let reconnectAttempts = 0;
  let takeover: LiveSession | null = null;

  while (!signal?.aborted) {
    const position = await getLivePosition(db, services);
    // Reuse the full set on ordinary reconnects. A peer may have committed
    // new actors before the position we are about to resume, even on the
    // same service. Read the position first so a racing discovery is replayed.
    if (dependent && (!scope || scope.namespace !== position.namespace || scope.cursor !== position.cursor)) {
      const dids = await loadKnownActorDids(db, config);
      scope = { dids, namespace: position.namespace, cursor: position.cursor };
      log.log(`Loaded ${dids.size} known DIDs from database`);
    }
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
        scope,
        log,
        createSubscription: options?.createSubscription,
      });
      // Otherwise a service that closes every connection is redialed in a tight
      // loop, and never counts as failing.
      if (pooled && !stream.failure && !stream.progressed && !signal?.aborted) {
        stream.failure = new Error(`${session.service} closed the connection without sending anything new`);
      }
      if (stream.unstamped && !stream.progressed && isIdleTimeout(stream.failure)) {
        // Bad data, not the idle socket, is evidence of failure. A later
        // stamp in the same connection would have covered these events.
        stream.failure = new Error(`${session.service} sent new events without a witnessedAt`);
      }
      if (isIdleTimeout(stream.failure)) {
        if (!signal?.aborted && !stream.progressed && !session.fence.replaces) {
          await noteQuiet(db, position, log, stream.verified);
        }
        reconnectAttempts = 0;
        await sleepAbortable(1_000, signal);
        continue;
      }
      if (stream.progressed) reconnectAttempts = 0;
      if (stream.failure) {
        failure = stream.failure;
        throw failure;
      }
      reconnectAttempts = 0;
    } catch (err) {
      if (signal?.aborted) break;
      // Retrying a lost position until the service accepts the number again, at
      // another event, would turn this error into silent loss.
      if (isPositionLost(failure)) {
        if (!session.fence.replaces) await saveRejected(db, position);
        if (!pooled) throw err;
      }
      log.error(`${failure ? "Jetstream connection" : "Persistent ingestion"} error: ${err}`);
      const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 30_000);
      reconnectAttempts++;
      log.log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempts})...`);
      await sleepAbortable(delay, signal);
      if (pooled && failure && !signal?.aborted) {
        try {
          const current = await getLivePosition(db, services);
          if (current.namespace !== session.fence.namespace) {
            // Neither a failed candidate nor a replaced stream says anything
            // about the health of the current service.
            if (isPositionLost(failure) && session.fence.replaces?.namespace === current.namespace) {
              await forgetTakeover(db, current, session.service);
            }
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

interface ActorScope {
  dids: Set<string>;
  namespace: string | null;
  cursor: number | null;
}

interface StreamOptions {
  batchSize: number;
  flushIntervalMs: number;
  signal?: AbortSignal;
  collections: string[];
  scope?: ActorScope;
  log: Logger;
  createSubscription?: PersistentIngestOptions["createSubscription"];
}

async function streamAndFlush(
  db: Database,
  config: ContrailConfig,
  session: LiveSession,
  opts: StreamOptions,
): Promise<{ progressed: boolean; verified: boolean; unstamped: boolean; failure?: unknown }> {
  const { batchSize, flushIntervalMs, signal, collections, scope, log } = opts;
  const knownDids = scope?.dids;
  const { cursor } = session;
  const saved = (cursor: number) => {
    if (scope) {
      scope.cursor = cursor;
      scope.namespace = session.fence.namespace;
    }
  };
  let fence = session.fence;
  const sourceEpoch = namespacedEpoch(config.orderedSource?.epoch, fence.namespace);

  // Ends the read when the caller stops, or when another process moved to a
  // different service: nothing this stream reads can be saved any more then.
  const streamAbort = new AbortController();
  let replaced: unknown;
  let lastProgress = Date.now();
  let verified = !session.verify || session.verify === "timestamp";
  const subscription = opts.createSubscription
    ? opts.createSubscription(cursor, signal)
    : new JetstreamLiveSubscription({
        url: session.service,
        verify: session.verify,
        onVerified() { verified = true; },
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
    saved(initialCursor);
  }

  const dependentCollections = new Set(getDependentNsids(config));
  const discoverableCollections = new Set(getDiscoverableNsids(config));
  // Tracks actors newly seen in discoverable commits in the unflushed buffer
  // (`pendingKnownDids`) and in the currently flushing batch
  // (`inFlightKnownDids`) so dependent commits arriving while a flush is in
  // flight or retrying stay buffered until `knownDids` is updated.
  let pendingKnownDids = knownDids ? new Set<string>() : undefined;
  let inFlightKnownDids: Set<string> | undefined;
  let uncertain = false;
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
  // How long new traffic has gone without a covering witness.
  let unprovenSince: number | null = null;
  // How long it took to read stored events again.
  let rereadSince: number | null = null;
  let rereadMs = 0;
  // Moves with `pendingCursor`: both describe the last accounted event.
  const tracker = new WitnessedPositionTracker(session);
  const accounted = (event: JetstreamLiveEvent) => {
    tracker.account(event);
    // Every flush stores through this event. Only a stamp proves progress.
    pendingCursor = Math.max(pendingCursor ?? 0, event.seq);
    if (session.provable && event.witnessed_us === undefined) {
      unprovenSince ??= Date.now();
      return;
    }
    unprovenSince = null;
    progressed = true;
    lastProgress = Date.now();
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

  const flushWork = async () => {
    const checkpoint = pendingCursor;
    pendingCursor = null;
    // Read with the checkpoint: events accounted during the writes below belong
    // to the next one. A failed flush reads the then current position again.
    const position = tracker.position();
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
          // A lost response can turn a committed discovery into a superseded
          // replay. Recheck the retry's actors before dependent admission,
          // without promoting rejected candidates or scanning the whole DB.
          ...(uncertain ? { knownActorCache: knownDids } : { knownDids }),
          trailingStatements: [
            ...early.statements,
            ...accountUpdateStatements(db, accounts, config, sourceEpoch, fence.namespace !== null),
            ...jetstreamCheckpointStatements(db, config, lastCursor, position, fence),
          ],
        });
      } catch (error) {
        uncertain = true;
        // The transaction may have committed. Keep this exact batch at the front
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
        const unsaved = session.provable ? checkpoint : lastCursor;
        if (unsaved !== null) pendingCursor = Math.max(pendingCursor ?? 0, unsaved);
        throw error;
      }
      // A takeover is durable with its first checkpoint.
      uncertain = false;
      saved(lastCursor);
      fence = { namespace: fence.namespace };
      const { accepted, discoveredDids } = ingestResult;

      if (knownDids) {
        for (const did of discoveredDids) {
          knownDids.add(did);
        }
      }
      inFlightKnownDids = undefined;

      if (identityEntries.length > 0) {
        await flushIdentities(identityEntries);
      }

      const uniqueDids = indexedAuthors(config, accepted);
      if (uniqueDids.length > 0) {
        try {
          await refreshStaleIdentities(db, uniqueDids, config);
        } catch (err) {
          log.warn(`Identity refresh failed: ${err}`);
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
          saved(checkpoint);
          fence = { namespace: fence.namespace };
        } catch (error) {
          pendingCursor = Math.max(pendingCursor ?? 0, checkpoint);
          pendingExcluded += early.count;
          throw error;
        }
      }
    }
  };
  const flush = (): Promise<void> => {
    const work = flushPending.catch(() => {}).then(flushWork);
    flushPending = work;
    return work;
  };

  // Periodic flush decoupled from the main loop. Runs even when Jetstream is
  // idle, which is the whole point — without it, buffered events strand until
  // the next event or abort. Errors log and retry next interval rather than
  // propagate, so transient DB hiccups don't force a reconnect.
  const flushTimer = setInterval(() => {
    if (Date.now() - lastProgress >= FAILOVER_AFTER_MS) {
      log.warn(`[ingest] no verified progress on ${session.service}; quiet or stalled, staying on this service`);
      lastProgress = Date.now();
    }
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
      verified = true;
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
      await flush();
    }
  }
  if (replaced) throw replaced;
  return { progressed, verified, unstamped: unprovenSince !== null, failure };
}
