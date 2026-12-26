import {
  JETSTREAM_V1_BRIDGE_OVERLAP_US,
  JetstreamLiveSubscription,
  advanceJetstreamCursor,
  isJetstreamTimestampCursor,
} from "./jetstream-live";
import type { ContrailConfig, IngestEvent, Database, Logger } from "./types";
import {
  DEFAULT_JETSTREAMS,
  getCollectionNsids,
  getDependentNsids,
  getDiscoverableNsids,
  repositoryAllowed,
  jetstreamService,
  jetstreamServices,
} from "./types";
import {
  getLivePosition,
  isNamespaceReplacedError,
  namespaceGuardStatements,
  saveRejected,
  saveInitialCursor,
  lookupKnownActorDids,
  namespacedEpoch,
  type LivePosition,
  type WitnessedPosition,
} from "./db";
import {
  ingestRecords,
  type IngestDropCounts,
  type IngestWarningSamples,
} from "./ingest";
import { refreshStaleIdentities } from "./identity";
import { repositoryExcludedByDid } from "./exclusion";
import { ingestDiagnosticsStatement } from "./diagnostics";
import { sleepAbortable } from "./scheduling";
import { backfillFollowersFromConstellation } from "./constellation";
import {
  maybeOptimize,
  runGatedFeedPrune,
} from "./maintenance";
import { findTakeover, forgetTakeover, isPositionLost, progressOverdue, resumeSession, type LiveSession } from "./failover";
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

export {
  FEED_PRUNE_SWEEP_ACTORS,
  FEED_PRUNE_RECOVERY_INTERVAL_MS,
  OPTIMIZE_LAST_MS_KEY,
  maybeOptimize,
  runFeedPruneSlice,
  runGrownFeedPrune,
  runGatedFeedPrune,
} from "./maintenance";

import { accountUpdateStatements, knownAccountDids, MODERATION_ACTION_NSID, type AccountUpdate } from "./moderation";

const BATCH_SIZE = 50;

/** Fixed estimate for the URI, source position, revision, CID, and other
 * metadata retained beside each serialized record body. Deletes consume only
 * this allowance. The byte budget is intentionally an admission threshold: the
 * candidate that reaches it is retained, bounding overshoot to one record plus
 * this allowance. */
export const SCHEDULED_INGEST_METADATA_BYTES = 512;

/** Conservative defaults for one D1/Worker scheduled drain. Persistent
 * ingestion has its own streaming lifecycle and does not use these limits. */
export const DEFAULT_SCHEDULED_INGEST_BUDGET = Object.freeze({
  maxDrainMs: 25_000,
  maxCandidates: 250,
  maxIdentityUpdates: 250,
  maxAccountUpdates: 500,
  maxActorLookups: 20,
  maxSerializedBytes: 4 * 1024 * 1024,
}) satisfies ScheduledIngestBudget;

/** Most `excludeRepos.pds` identity lookups in one scheduled cycle. Each can
 * cost two subrequests (Slingshot, then PLC), so this stays well under the
 * Workers per-invocation subrequest limit. Authors over it are admitted
 * undecided and looked up on a later cycle. */
const MAX_EXCLUSION_LOOKUPS_PER_CYCLE = 100;

/** Unconfirmed actors resolved by one lookup during a scheduled drain: one
 * query, since the lookup takes the whole batch as a single parameter. */
const ACTOR_LOOKUP_BATCH = 500;
/** Most source items held back while a lookup window fills. Held items are
 * not yet candidates, so this count (not `maxSerializedBytes`) bounds the
 * memory they use. */
const MAX_HELD_EVENTS = 500;

export interface ScheduledIngestBudget {
  maxDrainMs: number;
  maxCandidates: number;
  maxIdentityUpdates: number;
  maxAccountUpdates: number;
  maxActorLookups: number;
  maxSerializedBytes: number;
}

export interface ScheduledIngestOptions {
  /** Maximum wall time spent requesting source items. Default: 25 seconds. */
  maxDrainMs?: number;
  /** Maximum unique commit candidates retained by one drain. Default: 250. */
  maxCandidates?: number;
  /** Maximum distinct handle updates retained by one drain. Default: 250. */
  maxIdentityUpdates?: number;
  /** Maximum distinct-actor account events retained by one drain; reaching
   * it ends the drain so no lifecycle event is skipped. Default: 500. */
  maxAccountUpdates?: number;
  /** Maximum known-account lookups (one query each, up to 500 accounts) made
   * while draining collections that only keep records from known accounts.
   * Reaching it ends the drain; the rest replays next cycle. Default: 20. */
  maxActorLookups?: number;
  /** UTF-8 record bytes plus metadata allowances. Default: 4 MiB. */
  maxSerializedBytes?: number;
  /** @deprecated Compatibility alias for maxDrainMs. */
  timeoutMs?: number;
}

export interface RuntimeCpuUsageProcess {
  cpuUsage?: (previous?: { user: number; system: number }) => {
    user: number;
    system: number;
  };
}

/** Optional runtime telemetry must never become an ingestion capability gate.
 * Some edge runtimes expose Node-compatible process methods as throwing stubs. */
export function runtimeCpuUsage(
  runtimeProcess: RuntimeCpuUsageProcess | undefined,
): (() => number | null) | null {
  if (!runtimeProcess?.cpuUsage) return null;
  try {
    const start = runtimeProcess.cpuUsage();
    return () => {
      try {
        const elapsed = runtimeProcess.cpuUsage!(start);
        return Math.round((elapsed.user + elapsed.system) / 100) / 10;
      } catch {
        return null;
      }
    };
  } catch {
    return null;
  }
}

export type ScheduledIngestStopReason =
  | "idle"
  | "count"
  | "bytes"
  | "actor-lookups"
  | "drain-time";

export interface ScheduledIngestCollectionStats {
  observedSourceItems: number;
  commitObservations: number;
  identityObservations: number;
  retainedCandidates: number;
  retainedIdentityUpdates: number;
  identityUpdatesOmitted: number;
  /** Account events for actors this instance holds no data for. */
  accountUpdatesFiltered: number;
  /** Known-account lookups made for dependent collections. */
  actorLookups: number;
  exactDuplicatesDropped: number;
  resumeOverlapDropped: number;
  sourceScopeFiltered: number;
  /** Commits from `excludeRepos.dids`, dropped before buffering. */
  excludedRepository: number;
  sourceInconsistencies: number;
  serializedCandidateBytes: number;
  startingCursor: number | null;
  lastAccountedCursor: number | null;
  safeEndingCursor: number | null;
  stopReason: ScheduledIngestStopReason;
  connections: number;
  connectionCloses: number;
  connectionErrors: number;
  diagnosticSamples: string[];
  diagnosticSamplesOmitted: number;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive finite integer`);
  }
  return value;
}

/** Resolve and validate every scheduled collection threshold. */
export function resolveScheduledIngestBudget(
  value?: ScheduledIngestOptions | ScheduledIngestBudget | number,
): ScheduledIngestBudget {
  if (typeof value === "number") {
    return {
      ...DEFAULT_SCHEDULED_INGEST_BUDGET,
      maxDrainMs: positiveInteger(value, "maxDrainMs"),
    };
  }
  const options = (value ?? {}) as ScheduledIngestOptions;
  if (options.timeoutMs !== undefined) {
    positiveInteger(options.timeoutMs, "timeoutMs");
  }
  return {
    maxDrainMs: positiveInteger(
      options.maxDrainMs ??
        options.timeoutMs ??
        DEFAULT_SCHEDULED_INGEST_BUDGET.maxDrainMs,
      "maxDrainMs",
    ),
    maxCandidates: positiveInteger(
      options.maxCandidates ?? DEFAULT_SCHEDULED_INGEST_BUDGET.maxCandidates,
      "maxCandidates",
    ),
    maxIdentityUpdates: positiveInteger(
      options.maxIdentityUpdates ??
        DEFAULT_SCHEDULED_INGEST_BUDGET.maxIdentityUpdates,
      "maxIdentityUpdates",
    ),
    maxAccountUpdates: positiveInteger(
      options.maxAccountUpdates ??
        DEFAULT_SCHEDULED_INGEST_BUDGET.maxAccountUpdates,
      "maxAccountUpdates",
    ),
    maxActorLookups: positiveInteger(
      options.maxActorLookups ??
        DEFAULT_SCHEDULED_INGEST_BUDGET.maxActorLookups,
      "maxActorLookups",
    ),
    maxSerializedBytes: positiveInteger(
      options.maxSerializedBytes ??
        DEFAULT_SCHEDULED_INGEST_BUDGET.maxSerializedBytes,
      "maxSerializedBytes",
    ),
  };
}

/** Mutable state that persists across ingest cycles within the same process. */
export interface IngestState {
  /** Known actors. Persistent ingestion loads the complete set once; scheduled
   * ingestion only keeps the actors it has confirmed so far. */
  cachedKnownDids?: Set<string>;
  schemaInitialized: boolean;
}

export function createIngestState(): IngestState {
  return {
    schemaInitialized: false,
  };
}

function getLogger(config: ContrailConfig): Logger {
  return config.logger ?? console;
}

/** Sentinel returned by `nextWithDeadline` when the wait timed out. */
const INGEST_TIMEOUT = Symbol("ingest-timeout");

/** Await the iterator's next value, but give up after `ms`. Without this a
 * quiet Jetstream can hold a scheduled drain past its deadline. */
function nextWithDeadline<T>(
  iterator: AsyncIterator<T>,
  ms: number,
): Promise<IteratorResult<T> | typeof INGEST_TIMEOUT> {
  let timer: ReturnType<typeof setTimeout>;
  const next = iterator.next();
  // If the timer wins, cancellation is triggered by ingestEvents' cleanup.
  // Swallow that later abort rejection because this race has already settled.
  next.catch(() => {});
  const timeout = new Promise<typeof INGEST_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(INGEST_TIMEOUT), ms);
  });
  return Promise.race([next, timeout]).finally(() => clearTimeout(timer));
}

const utf8 = new TextEncoder();
const MAX_DIAGNOSTIC_SAMPLES = 5;
const MAX_DIAGNOSTIC_SAMPLE_LENGTH = 320;

function addDiagnosticSample(
  stats: Pick<
    ScheduledIngestCollectionStats,
    "diagnosticSamples" | "diagnosticSamplesOmitted"
  >,
  message: string,
): void {
  if (stats.diagnosticSamples.length >= MAX_DIAGNOSTIC_SAMPLES) {
    stats.diagnosticSamplesOmitted++;
    return;
  }
  stats.diagnosticSamples.push(message.slice(0, MAX_DIAGNOSTIC_SAMPLE_LENGTH));
}

/** JSON normalization used only for transport-observation fingerprints. The
 * Jetstream payload has already been decoded from JSON, so sorting object keys
 * makes semantically identical payloads stable across decoder/property order. */
function normalizedJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => normalizedJson(item)).join(",")}]`;
  }
  const fields: string[] = [];
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const field = (value as Record<string, unknown>)[key];
    if (field === undefined) continue;
    fields.push(`${JSON.stringify(key)}:${normalizedJson(field)}`);
  }
  return `{${fields.join(",")}}`;
}

interface JetstreamCommitObservation {
  /** One logical Jetstream source slot, before source ID/epoch prefixing. */
  key: string;
  /** Stable operation/CID/normalized-payload identity for that slot. */
  fingerprint: string;
  uri: string;
}

/** Jetstream owns the transport-specific observation identity. Core collection
 * adds the configured source ID and epoch before cycle-local deduplication. */
function jetstreamCommitObservation(
  event: {
    did: string;
    seq: number;
    time_us: number;
    commit: {
      rev?: string;
      collection: string;
      rkey: string;
      operation: string;
      cid?: string;
      record?: unknown;
    };
  },
): JetstreamCommitObservation {
  const { commit } = event;
  const uri = `at://${event.did}/${commit.collection}/${commit.rkey}`;
  return {
    key: String(event.seq),
    fingerprint: JSON.stringify([
      uri,
      commit.rev ?? null,
      commit.operation,
      commit.cid ?? null,
      commit.operation === "delete" ? null : normalizedJson(commit.record),
    ]),
    uri,
  };
}

export async function ingestEvents(
  config: ContrailConfig,
  cursor: number | null,
  budgetInput: ScheduledIngestOptions | ScheduledIngestBudget | number =
    DEFAULT_SCHEDULED_INGEST_BUDGET,
  knownDids?: Set<string>,
  /** Resolves which account-event actors this instance holds data for. When
   * set, network-wide account traffic for unknown actors is dropped before it
   * spends the `maxAccountUpdates` budget. */
  knownAccounts?: (dids: string[]) => Promise<Set<string>>,
  /** Resolves which authors of dependent-collection events are known. When
   * set, `knownDids` only needs to hold the actors confirmed so far; the rest
   * are looked up in batches during the drain, before they can spend the
   * candidate budget. */
  knownActors?: (dids: string[]) => Promise<Set<string>>,
  /** @internal The namespace this drain reads in. */
  session?: LiveSession,
  /** @internal End the drain this early when nothing was received by then. */
  maxSilenceMs?: number,
): Promise<{
  events: IngestEvent[];
  lastCursor: number | null;
  identityUpdates: Map<string, string>;
  accountUpdates: AccountUpdate[];
  /** Witnessed position of the last accounted event, when the service sent one. */
  position: WitnessedPosition | null;
  /** The time went into reading events again that are stored already, and there
   * was none left to see whether more follow. */
  rereadCut: boolean;
  stats: ScheduledIngestCollectionStats;
}> {
  const budget = resolveScheduledIngestBudget(budgetInput);
  const deadline = Date.now() + budget.maxDrainMs;
  let silenceDeadline = Date.now() + (maxSilenceMs ?? budget.maxDrainMs);
  let received = false;
  const collected: IngestEvent[] = [];

  const collections = getCollectionNsids(config);
  const proofOnly = (collection: string) => collection === PROOF_COLLECTION && !collections.includes(collection);
  const dependentCollections = new Set(getDependentNsids(config));
  const discoverableCollections = new Set(getDiscoverableNsids(config));
  const provisionalKnownDids = knownDids
    ? new Set(knownDids)
    : knownActors
      ? new Set<string>()
      : undefined;
  // Actors the lookup did not find this drain.
  const unknownActors = new Set<string>();
  const urls = config.jetstreams ?? DEFAULT_JETSTREAMS;
  const sourceId = config.orderedSource?.source ?? "jetstream";
  const sourceEpoch = namespacedEpoch(
    config.orderedSource?.epoch,
    session?.fence.namespace ?? null,
  );

  const seenObservations = new Map<string, Set<string>>();
  const identityUpdates = new Map<string, string>();
  // Latest event per actor: the stored state only depends on the newest one.
  const accountUpdates = new Map<string, AccountUpdate>();
  // Actors with retained commits this drain; their records commit before the
  // account statements, so their lifecycle events are kept unresolved.
  const commitDids = new Set<string>();
  // Account events awaiting a batched known-actor lookup.
  const unresolvedAccounts = new Map<string, AccountUpdate>();
  const retainAccount = (update: AccountUpdate) => {
    upsertAccountUpdate(accountUpdates, update);
    stats.serializedCandidateBytes += SCHEDULED_INGEST_METADATA_BYTES;
  };
  const resolveAccounts = async () => {
    if (!unresolvedAccounts.size) return;
    const batch = [...unresolvedAccounts.values()];
    unresolvedAccounts.clear();
    const known = await knownAccounts!(batch.map((u) => u.did));
    for (const update of batch) {
      if (known.has(update.did) || commitDids.has(update.did)) retainAccount(update);
      else stats.accountUpdatesFiltered++;
    }
  };
  const stats: ScheduledIngestCollectionStats = {
    observedSourceItems: 0,
    commitObservations: 0,
    identityObservations: 0,
    retainedCandidates: 0,
    retainedIdentityUpdates: 0,
    identityUpdatesOmitted: 0,
    accountUpdatesFiltered: 0,
    actorLookups: 0,
    exactDuplicatesDropped: 0,
    resumeOverlapDropped: 0,
    sourceScopeFiltered: 0,
    excludedRepository: 0,
    sourceInconsistencies: 0,
    serializedCandidateBytes: 0,
    startingCursor: cursor,
    lastAccountedCursor: null,
    safeEndingCursor: cursor,
    stopReason: "idle",
    connections: 0,
    connectionCloses: 0,
    connectionErrors: 0,
    diagnosticSamples: [],
    diagnosticSamplesOmitted: 0,
  };

  const tracker = new WitnessedPositionTracker(session);
  const requestedCursor = cursor;
  const subscriptionAbort = new AbortController();
  const subscription = new JetstreamLiveSubscription({
    url: session?.service ?? jetstreamService(urls),
    verify: session?.verify,
    verifyCollection: session?.verifyCollection,
    includeStart: session?.includeStart,
    wantedCollections: proofCollections(collections, !!session?.provable, session?.verifyCollection),
    ...(requestedCursor !== null ? { cursor: requestedCursor } : {}),
    signal: subscriptionAbort.signal,
    onConnectionOpen() {
      stats.connections++;
    },
    onConnectionClose() {
      stats.connectionCloses++;
    },
    onConnectionError(event) {
      stats.connectionErrors++;
      addDiagnosticSample(stats, `Jetstream connection error: ${String(event.error)}`);
    },
  });

  // Capture the adapter's effective lower bound before iteration can buffer
  // frames and move it ahead. With no durable cursor this is a timestamp-domain
  // bridge and must be persisted even when the first drain stays empty.
  const effectiveStartCursor = session?.committed ?? cursor ?? subscription.cursor ?? null;
  stats.safeEndingCursor = effectiveStartCursor;

  const iterator = subscription[Symbol.asyncIterator]();
  type Ev = typeof subscription extends AsyncIterable<infer V> ? V : never;

  const isResumeOverlap = (event: Ev): boolean =>
    effectiveStartCursor !== null &&
    !isJetstreamTimestampCursor(effectiveStartCursor) &&
    event.seq <= effectiveStartCursor;

  const accountSourceItem = (event: Ev): boolean => {
    // The v2 wire is inclusive. The official client normally removes this
    // overlap itself; keep the boundary guard so custom/test transports cannot
    // make the already-committed seq consume a scheduled work budget.
    if (isResumeOverlap(event)) {
      stats.resumeOverlapDropped++;
      return true;
    }

    return false;
  };

  // Fully account for one yielded seq before the loop considers any stop
  // threshold. The resume overlap is suppressed before evolving source-scope
  // policy; ordinary cheap filters still precede cycle-local dedupe.
  const handleEvent = async (event: Ev): Promise<void> => {
    if (event.kind === "commit") {
      const { commit } = event;
      stats.commitObservations++;
      if (proofOnly(commit.collection)) return;
      const observation = jetstreamCommitObservation(event);
      const dedupeKey = JSON.stringify([
        sourceId,
        sourceEpoch,
        observation.key,
      ]);
      if (accountSourceItem(event)) {
        return;
      }

      if (!repositoryAllowed(config, commit.collection, event.did)) {
        stats.sourceScopeFiltered++;
        return;
      }
      if (repositoryExcludedByDid(config, event.did)) {
        stats.excludedRepository++;
        return;
      }
      if (commit.collection === MODERATION_ACTION_NSID && !config.moderation?.moderators.includes(event.did)) {
        stats.sourceScopeFiltered++;
        return;
      }
      if (
        provisionalKnownDids &&
        discoverableCollections.has(commit.collection) &&
        commit.collection !== MODERATION_ACTION_NSID &&
        commit.operation !== "delete"
      ) {
        provisionalKnownDids.add(event.did);
      }
      if (
        dependentCollections.has(commit.collection) &&
        provisionalKnownDids &&
        !provisionalKnownDids.has(event.did)
      ) {
        stats.sourceScopeFiltered++;
        return;
      }

      const fingerprints = seenObservations.get(dedupeKey);
      if (fingerprints?.has(observation.fingerprint)) {
        stats.exactDuplicatesDropped++;
        return;
      }
      if (fingerprints) {
        stats.sourceInconsistencies++;
        addDiagnosticSample(
          stats,
          `source slot changed payload: ${observation.uri} seq=${event.seq}`,
        );
        fingerprints.add(observation.fingerprint);
      } else {
        seenObservations.set(dedupeKey, new Set([observation.fingerprint]));
      }

      const candidate = commitToIngestEvent(event, config, sourceId, sourceEpoch);
      collected.push(candidate);
      commitDids.add(event.did);
      stats.retainedCandidates++;
      stats.serializedCandidateBytes +=
        SCHEDULED_INGEST_METADATA_BYTES +
        (candidate.record === null ? 0 : utf8.encode(candidate.record).byteLength);
    } else if (event.kind === "identity") {
      stats.identityObservations++;
      if (accountSourceItem(event)) return;
      if (event.identity.handle === undefined) return;
      if (
        identityUpdates.has(event.did) ||
        identityUpdates.size < budget.maxIdentityUpdates
      ) {
        identityUpdates.set(event.did, event.identity.handle);
        stats.retainedIdentityUpdates = identityUpdates.size;
      } else {
        // Handle updates are best-effort and do not define record projection.
        // Account overflow so global identity traffic cannot starve commits.
        stats.identityUpdatesOmitted++;
      }
    } else if (event.kind === "account") {
      if (accountSourceItem(event)) return;
      const update = accountUpdate(event);
      if (
        !knownAccounts ||
        accountUpdates.has(event.did) ||
        commitDids.has(event.did) ||
        knownDids?.has(event.did)
      ) {
        retainAccount(update);
        return;
      }
      upsertAccountUpdate(unresolvedAccounts, update);
      if (unresolvedAccounts.size >= 100) await resolveAccounts();
    }
  };

  // Only such an event can be shown again as proof. If a drain has none, the
  // position still moves past what it stored, and the next drain reads from the
  // last proof over it.
  let storedThrough: number | null = null;
  let lastRereadAt: number | undefined;
  const isProvable = (event: Ev) =>
    !session?.provable || event.witnessed_us !== undefined;

  // Only for the fully accounted prefix, including deliberate no-ops.
  const markAccounted = (event: Ev) => {
    if (isProvable(event) && !isResumeOverlap(event)) {
      stats.lastAccountedCursor = advanceJetstreamCursor(
        stats.lastAccountedCursor,
        event.seq,
      );
    }
    if (isResumeOverlap(event)) {
      lastRereadAt = Date.now();
      // Give a packet just beyond the saved boundary a chance to arrive.
      // Never extend the overall run, nor extend on each new unstamped event.
      if (event.seq === effectiveStartCursor) {
        silenceDeadline = Math.min(deadline, Math.max(silenceDeadline, lastRereadAt + 1_000));
      }
    } else {
      storedThrough = Math.max(storedThrough ?? 0, event.seq);
      tracker.account(event);
    }
  };

  // Fully handle one item, then report whether a work threshold was reached.
  const accountEvent = async (event: Ev): Promise<boolean> => {
    stats.observedSourceItems++;
    await handleEvent(event);
    markAccounted(event);
    if (
      stats.retainedCandidates >= budget.maxCandidates ||
      accountUpdates.size >= budget.maxAccountUpdates
    ) {
      stats.stopReason = "count";
      return true;
    }
    if (stats.serializedCandidateBytes >= budget.maxSerializedBytes) {
      stats.stopReason = "bytes";
      return true;
    }
    return false;
  };

  // A dependent event from an unconfirmed actor waits here, with everything
  // after it so source order is kept, until one lookup resolves the window.
  const heldEvents: Ev[] = [];
  // At most one lightweight proof per held prefix (MAX_HELD_EVENTS). Never
  // count these towards the held window or keep their profile bodies.
  const heldProofs = new Map<number, Ev>();
  const heldActors = new Set<string>();
  // Events that are dropped whoever wrote them never cost a lookup.
  const needsActorLookup = (event: Ev): boolean =>
    knownActors !== undefined &&
    event.kind === "commit" &&
    dependentCollections.has(event.commit.collection) &&
    !provisionalKnownDids!.has(event.did) &&
    !unknownActors.has(event.did) &&
    !isResumeOverlap(event) &&
    repositoryAllowed(config, event.commit.collection, event.did) &&
    !repositoryExcludedByDid(config, event.did);
  /** Resolve and handle the held window with one lookup. A window is only
   * opened while a lookup is left in the budget, so this always may run, also
   * after the drain deadline. Items after a reached threshold are left
   * unaccounted, so the next cycle replays them. */
  const releaseHeld = async (): Promise<boolean> => {
    if (heldEvents.length === 0) return false;
    const actors = [...heldActors];
    heldActors.clear();
    const events = heldEvents.splice(0);
    if (actors.length > 0) {
      stats.actorLookups++;
      const known = await knownActors!(actors);
      for (const did of actors) {
        if (known.has(did)) provisionalKnownDids!.add(did);
        else unknownActors.add(did);
      }
    }
    for (const [index, event] of events.entries()) {
      if (await accountEvent(event)) return true;
      // A cutoff above leaves this and every later proof for the next run.
      const proof = heldProofs.get(index + 1);
      if (proof) markAccounted(proof);
    }
    heldProofs.clear();
    return false;
  };
  let thresholdReached = false;

  try {
    for (;;) {
      // Check the deadline before requesting another item. A hot iterator must
      // not get one extra next() after any threshold has been reached.
      const remainingMs = (received ? deadline : silenceDeadline) - Date.now();
      if (remainingMs <= 0) {
        stats.stopReason = "drain-time";
        break;
      }

      const step = await nextWithDeadline(iterator, remainingMs).catch((error) => {
        if (session) session.sourceFailed = true;
        throw error;
      });
      if (step === INGEST_TIMEOUT) {
        stats.stopReason = "drain-time";
        break;
      }
      if (step.done) {
        stats.stopReason = "idle";
        break;
      }
      const event = step.value;
      if (isProvable(event) && !isResumeOverlap(event)) received = true;
      if (heldEvents.length && event.kind === "commit" && proofOnly(event.commit.collection)) {
        // Profile traffic must not fill a held window and spend another actor
        // lookup. A later accounted event can cover all these no-ops at once.
        stats.observedSourceItems++;
        stats.commitObservations++;
        if (event.witnessed_us !== undefined || !heldProofs.has(heldEvents.length)) {
          heldProofs.set(heldEvents.length, event.commit.operation === "delete"
            ? event : { ...event, commit: { ...event.commit, record: undefined } });
        }
        continue;
      }
      const lookup = needsActorLookup(event);
      if (
        lookup &&
        heldEvents.length === 0 &&
        stats.actorLookups >= budget.maxActorLookups
      ) {
        // Leave this item unaccounted: the next cycle resumes from it.
        stats.stopReason = "actor-lookups";
        thresholdReached = true;
        break;
      }
      if (lookup || heldEvents.length > 0) {
        heldEvents.push(event);
        if (lookup) heldActors.add(event.did);
        if (
          heldActors.size >= ACTOR_LOOKUP_BATCH ||
          heldEvents.length >= MAX_HELD_EVENTS
        ) {
          thresholdReached = await releaseHeld();
          if (thresholdReached) break;
        }
        continue;
      }
      thresholdReached = await accountEvent(event);
      if (thresholdReached) break;
    }
  } finally {
    // Abort first so a pending async-generator pull and the transport's
    // reconnect loop settle before return() is queued behind that pull.
    subscriptionAbort.abort();
    Promise.resolve(iterator.return?.()).catch(() => {});
  }
  // The stream went idle or ran out of time with a window still held.
  if (!thresholdReached) await releaseHeld();
  // Every accounted seq's account event is either retained or known to be a
  // no-op before the drain's cursor can be saved.
  await resolveAccounts();

  const position = tracker.position();
  if (session?.start && position && stats.lastAccountedCursor === null && storedThrough !== null) {
    stats.lastAccountedCursor = storedThrough;
    position.unproven = true;
  }
  // A short quiet tail is ambiguous: packets can arrive in bursts. Reserve a
  // fixed margin rather than guessing the next gap from the average pace.
  const rereadCut =
    storedThrough === null &&
    lastRereadAt !== undefined &&
    stats.stopReason === "drain-time" &&
    Date.now() - lastRereadAt < Math.min(1_000, budget.maxDrainMs / 10);

  // Never read the transport cursor again here: it may have moved when a frame
  // was buffered but not yielded. The constructor cursor captured above and the
  // maximum fully-accounted yielded seq are the only safe positions.
  const lastCursor =
    stats.lastAccountedCursor === null
      ? effectiveStartCursor
      : advanceJetstreamCursor(
          effectiveStartCursor,
          stats.lastAccountedCursor,
        );
  stats.safeEndingCursor = lastCursor;
  return {
    events: collected,
    lastCursor,
    identityUpdates,
    accountUpdates: [...accountUpdates.values()],
    position,
    rereadCut,
    stats,
  };
}

function emptyDropCounts(): IngestDropCounts {
  return {
    unknownCollection: 0,
    invalidRecord: 0,
    lexiconValidation: 0,
    cidMismatch: 0,
    cidEncoding: 0,
    missingCid: 0,
    recordFilter: 0,
    excludedRepository: 0,
    unknownActor: 0,
    unknownSubject: 0,
    superseded: 0,
  };
}

function addDropCounts(target: IngestDropCounts, value: IngestDropCounts): void {
  for (const key of Object.keys(target) as Array<keyof IngestDropCounts>) {
    target[key] += value[key];
  }
}

function admissionFilteredCount(dropped: IngestDropCounts): number {
  return Object.entries(dropped).reduce(
    (total, [key, value]) => key === "superseded" ? total : total + value,
    0,
  );
}

/** Pauses before the connection is tried again within one cycle. */
const RECONNECT_DELAYS_MS = [1_000, 3_000];

/** Drain the current service of several, or another one that can take over. */
async function drainPool(
  db: Database,
  config: ContrailConfig,
  services: string[],
  position: LivePosition,
  current: LiveSession,
  maxDrainMs: number,
  drain: (
    session: LiveSession,
    maxDrainMs: number,
    maxSilenceMs?: number,
  ) => ReturnType<typeof ingestEvents>,
) {
  const deadline = Date.now() + maxDrainMs;
  const left = () => Math.max(1, deadline - Date.now());
  // Once nothing was saved for a while, half the time is kept for looking elsewhere,
  // unless the service delivers after all.
  const reserve = progressOverdue(position) ? Math.floor(maxDrainMs / 2) : 0;
  const drainOf = async (session: LiveSession, maxSilenceMs?: number) => {
    const drained = await drain(session, left(), maxSilenceMs);
    const { stats, position: reached } = drained;
    if (reached?.unproven) {
      getLogger(config).error(
        `[ingest] ${session.service} only sent new events without a witnessedAt. They are stored up to ` +
          `seq ${drained.lastCursor}, and read again from seq ${reached.witnessedSeq} until one has it`,
      );
      return { session, drained, silent: true };
    }
    if (drained.lastCursor !== session.committed) return { session, drained };
    const failure =
      stats.stopReason === "idle"
        ? "closed the connection without sending anything new"
        : drained.rereadCut
          ? "sent more events without a witnessedAt than can be read again in the time of one run; " +
            "a larger maxDrainMs may get past them"
          : stats.connections === 0 && stats.observedSourceItems === 0
            ? "did not answer in time"
            : null;
    if (failure) {
      session.sourceFailed = true;
      throw new Error(`${session.service} ${failure}`);
    }
    return { session, drained, silent: true };
  };
  let failure: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await drainOf(current, Math.max(1, left() - reserve));
      return result.silent ? ((await takeOver(result.drained.position?.unproven ? "unproven" : "silent")) ?? result) : result;
    } catch (error) {
      // A database that fails says nothing about the service.
      if (!current.sourceFailed) throw error;
      current.sourceFailed = false;
      failure = error;
      const delay = RECONNECT_DELAYS_MS[attempt];
      if (isPositionLost(error) || delay === undefined || left() - reserve <= delay) break;
      await sleepAbortable(delay);
    }
  }
  if (isPositionLost(failure)) await saveRejected(db, position);
  const next = await takeOver(failure);
  if (!next) throw failure;
  return next;

  async function takeOver(cause: unknown) {
    if (maxDrainMs <= 5_000 && progressOverdue(position)) {
      getLogger(config).warn("[ingest] a short maxDrainMs may not cover failover handshakes; use the default 25000 ms if search stalls");
    }
    const session = await findTakeover(db, config, services, position, {
      failure: cause,
      log: getLogger(config),
      // A third is kept for reading. What was found is saved either way.
      limitMs: deadline - Date.now() - maxDrainMs / 3,
    });
    if (!session) return null;
    try {
      const result = await drainOf(session);
      return result.silent ? null : result;
    } catch (error) {
      if (!session.sourceFailed) throw error;
      if (isPositionLost(error)) {
        await forgetTakeover(db, await getLivePosition(db, services), session.service);
      }
      return null;
    }
  }
}

// Run a full ingest cycle: init schema, load cursor, ingest, apply, save cursor
export async function runIngestCycle(
  db: Database,
  config: ContrailConfig,
  budgetInput: ScheduledIngestOptions | ScheduledIngestBudget | number =
    DEFAULT_SCHEDULED_INGEST_BUDGET,
  state?: IngestState,
): Promise<void> {
  try {
    await ingestCycle(db, config, budgetInput, state);
  } catch (error) {
    if (!isNamespaceReplacedError(error)) throw error;
    // Nothing is lost: the other cycle saved the position everyone resumes from.
    getLogger(config).warn(
      "[ingest] an overlapping cycle moved ingestion to another Jetstream service; this one was discarded",
    );
  }
}

async function ingestCycle(
  db: Database,
  config: ContrailConfig,
  budgetInput: ScheduledIngestOptions | ScheduledIngestBudget | number =
    DEFAULT_SCHEDULED_INGEST_BUDGET,
  state?: IngestState,
): Promise<void> {
  const log = getLogger(config);
  const budget = resolveScheduledIngestBudget(budgetInput);
  const scheduledUrls = config.jetstreams ?? DEFAULT_JETSTREAMS;
  const services = jetstreamServices(scheduledUrls);
  const pooled = services.length > 1;
  const wallStartedAt = Date.now();
  const finishCpuUsage = runtimeCpuUsage(
    (
      globalThis as typeof globalThis & {
        process?: RuntimeCpuUsageProcess;
      }
    ).process,
  );
  const s = state ?? createIngestState();

  await prepareLiveIngestSession(db, config, services, s);

  let position = await getLivePosition(db, services);
  await quarantineRollbackTakedowns(db, position, log);
  if (pooled && position.cursor === null) {
    // Do not move the start forward on each failed attempt.
    await saveInitialCursor(db, Date.now() * 1_000 - JETSTREAM_V1_BRIDGE_OVERLAP_US);
    position = await getLivePosition(db, services);
  }

  // Known actors for filtering dependent collections
  const dependentCollections = getDependentNsids(config);
  let knownDids: Set<string> | undefined;

  if (dependentCollections.length > 0) {
    // Scheduled isolates are recycled nearly every run, so loading the whole
    // actor set here would scan the index each time. Only the actors a cycle
    // meets are looked up; confirmed ones stay cached while the isolate lives.
    knownDids = s.cachedKnownDids ??= new Set<string>();
  }
  const confirmed = knownDids;
  const knownActors = confirmed
    ? async (dids: string[]) => {
        const known = await lookupKnownActorDids(db, config, dids);
        for (const did of known) confirmed.add(did);
        return known;
      }
    : undefined;

  const drain = (
    session: LiveSession,
    maxDrainMs = budget.maxDrainMs,
    maxSilenceMs?: number,
  ) =>
    ingestEvents(
      config,
      session.cursor,
      { ...budget, maxDrainMs },
      knownDids,
      (dids) => knownAccountDids(db, config, dids),
      knownActors,
      session,
      maxSilenceMs,
    );
  let session = resumeSession(position, pooled);
  let drained: Awaited<ReturnType<typeof ingestEvents>>;
  if (pooled || position.rollback) {
    ({ session, drained } = await drainPool(
      db, config, services, position, session, budget.maxDrainMs, drain,
    ));
  } else {
    try {
      drained = await drain(session);
    } catch (error) {
      if (isPositionLost(error)) await saveRejected(db, position);
      throw error;
    }
  }
  const { cursor, fence } = session;
  const sourceEpoch = namespacedEpoch(config.orderedSource?.epoch, fence.namespace);
  const {
    events,
    lastCursor,
    identityUpdates,
    accountUpdates,
    position: witnessed,
    stats,
  } = drained;

  const accepted: IngestEvent[] = [];
  const newlyKnownDids: string[] = [];
  const dropped = emptyDropCounts();
  dropped.excludedRepository = stats.excludedRepository;
  const exclusionLookup = {
    budget: { remaining: MAX_EXCLUSION_LOOKUPS_PER_CYCLE },
    deadline: wallStartedAt + budget.maxDrainMs + 15_000,
  };
  // Commits dropped before buffering are counted with the cursor they advance.
  const earlyDiagnostics = () => {
    const statement = stats.excludedRepository
      ? ingestDiagnosticsStatement(db, { excluded_repository: stats.excludedRepository })
      : null;
    return statement ? [statement] : [];
  };
  let databaseSubBatchesCommitted = 0;
  const warningSamples: IngestWarningSamples = {
    maxSamples: MAX_DIAGNOSTIC_SAMPLES,
    samples: stats.diagnosticSamples,
    omitted: stats.diagnosticSamplesOmitted,
  };
  // Apply the independently capped handle changes in bounded database batches.
  // UPDATE-only statements make unknown DIDs no-ops without spending one D1
  // round-trip apiece. Failures are sampled into the bounded cycle summary.
  // Before the checkpoint, so that a cycle that dies replays them.
  let identityUpdateFailures = 0;
  databaseSubBatchesCommitted += await flushIdentityUpdates(
    db,
    [...identityUpdates],
    BATCH_SIZE,
    fence,
    (chunk, error) => {
      identityUpdateFailures += chunk.length;
      if (warningSamples.samples.length < warningSamples.maxSamples) {
        warningSamples.samples.push(
          `identity update batch failed (${chunk.length}, first=${chunk[0]?.[0]}): ${String(error)}`.slice(
            0,
            MAX_DIAGNOSTIC_SAMPLE_LENGTH,
          ),
        );
      } else {
        warningSamples.omitted++;
      }
    },
  );

  for (let i = 0; i < events.length; i += BATCH_SIZE) {
    const batch = events.slice(i, i + BATCH_SIZE);
    const isFinalBatch = i + BATCH_SIZE >= events.length;
    const result = await ingestRecords(db, batch, config, {
      knownActorCache: knownDids,
      warningSamples,
      exclusionLookup,
      // Earlier batches may commit without moving the cursor. A crash replays
      // them safely; the final batch atomically commits the exact source cursor.
      // None commits once another writer has moved to a different service.
      trailingStatements:
        isFinalBatch && lastCursor !== null
          ? [
              ...earlyDiagnostics(),
              ...accountUpdateStatements(db, accountUpdates, config, sourceEpoch, fence.namespace !== null),
              ...jetstreamCheckpointStatements(db, config, lastCursor, witnessed, fence),
            ]
          : namespaceGuardStatements(db, fence),
    });
    databaseSubBatchesCommitted++;
    accepted.push(...result.accepted);
    addDropCounts(dropped, result.dropped);
    if (knownDids) {
      for (const did of result.discoveredDids) {
        knownDids.add(did);
        newlyKnownDids.push(did);
      }
    }
  }

  // A commit batch saves its source cursor in the projection transaction above.
  // Identity-only, filtered-only, or otherwise candidate-free accounted ranges
  // checkpoint only after best-effort identity handling. No observed item means
  // there is no new source work to save, even if the subscription buffered ahead.
  if (
    lastCursor !== null &&
    events.length === 0 &&
    // Save an accounted range, or capture Atcute's constructor cursor for an
    // empty first drain so the next cron cannot silently start later.
    (stats.lastAccountedCursor !== null || accountUpdates.length > 0 || cursor === null)
  ) {
    await db.batch([
      ...earlyDiagnostics(),
      ...accountUpdateStatements(db, accountUpdates, config, sourceEpoch, fence.namespace !== null),
      ...jetstreamCheckpointStatements(db, config, lastCursor, witnessed, fence),
    ]);
    databaseSubBatchesCommitted++;
  }

  // Refresh stale/missing identities for DIDs in this batch (best-effort; runs
  // after the cursor save so its network latency can't strand forward progress).
  const uniqueDids = [...new Set(accepted.map((e) => e.did))];
  let identityRefreshFailures = 0;
  if (uniqueDids.length > 0) {
    try {
      await refreshStaleIdentities(db, uniqueDids, config);
    } catch (error) {
      identityRefreshFailures++;
      if (warningSamples.samples.length < warningSamples.maxSamples) {
        warningSamples.samples.push(
          `identity refresh failed: ${String(error)}`.slice(
            0,
            MAX_DIAGNOSTIC_SAMPLE_LENGTH,
          ),
        );
      } else {
        warningSamples.omitted++;
      }
    }
  }

  // Newly-discovered DIDs: ask Constellation for back-edges. Suppress helper
  // per-subject logs and report bounded aggregate results in the cycle summary.
  let constellationFailures = 0;
  let constellationInserted = 0;
  if (config.feeds && newlyKnownDids.length > 0) {
    const quietConfig = {
      ...config,
      logger: { log() {}, warn() {}, error() {} },
    };
    for (const subj of newlyKnownDids) {
      try {
        constellationInserted += await backfillFollowersFromConstellation(
          db,
          quietConfig,
          subj,
        );
      } catch (error) {
        constellationFailures++;
        if (warningSamples.samples.length < warningSamples.maxSamples) {
          warningSamples.samples.push(
            `constellation failed for ${subj}: ${String(error)}`.slice(
              0,
              MAX_DIAGNOSTIC_SAMPLE_LENGTH,
            ),
          );
        } else {
          warningSamples.omitted++;
        }
      }
    }
  }

  // Prune feed_items to per-collection caps. Every statement is index-backed and
  // O(cap) (see sweepFeedItems), so it can never exhaust D1's per-query CPU
  // budget and reset the shared DO — unlike the old global window+anti-join.
  //
  // A feed only goes over cap right after a row is inserted, and on this path
  // rows are inserted by this batch's fan-out and follow backfill (Constellation
  // prunes its own backfill above). So we prune the feeds this batch grew, and
  // nothing on ticks that ingested nothing feed-relevant — the overwhelming
  // majority.
  //
  // The cron isolate recycles each tick, so the recovery sweep's cursor and
  // clock live in the DB. The clock tracks when a *full pass* over every actor
  // last completed, not the last slice: while a pass is overdue we keep slicing
  // every tick (bounded cost) until the cursor wraps, then reset the clock. So a
  // feed the grown-feed prune didn't reach (including one a failed Constellation
  // backfill grew), a lowered cap, or a bulk import all drain within one
  // recovery interval plus the pass's lap time.
  if (config.feeds) {
    await runGatedFeedPrune(db, config, accepted);
  }

  // Opt-in planner-stat maintenance (gated + persisted cadence; no-op unless
  // config.maintenance.optimize is set).
  await maybeOptimize(db, config, log);

  const summary = {
    observed_source_items: stats.observedSourceItems,
    commit_observations: stats.commitObservations,
    identity_observations: stats.identityObservations,
    retained_account_updates: accountUpdates.length,
    account_updates_filtered: stats.accountUpdatesFiltered,
    retained_candidates: stats.retainedCandidates,
    retained_identity_updates: stats.retainedIdentityUpdates,
    identity_updates_omitted: stats.identityUpdatesOmitted,
    exact_duplicates_dropped: stats.exactDuplicatesDropped,
    resume_overlap_dropped: stats.resumeOverlapDropped,
    source_scope_filtered: stats.sourceScopeFiltered,
    admission_policy_filtered: admissionFilteredCount(dropped),
    excluded_repository: dropped.excludedRepository,
    candidates_superseded: dropped.superseded,
    source_inconsistencies: stats.sourceInconsistencies,
    serialized_candidate_bytes: stats.serializedCandidateBytes,
    max_candidates: budget.maxCandidates,
    max_identity_updates: budget.maxIdentityUpdates,
    max_account_updates: budget.maxAccountUpdates,
    actor_lookups: stats.actorLookups,
    max_actor_lookups: budget.maxActorLookups,
    max_serialized_bytes: budget.maxSerializedBytes,
    max_drain_ms: budget.maxDrainMs,
    starting_cursor: cursor,
    last_accounted_cursor: stats.lastAccountedCursor,
    safe_ending_cursor: stats.safeEndingCursor,
    stop_reason: stats.stopReason,
    database_sub_batches_committed: databaseSubBatchesCommitted,
    projected_mutations_accepted: accepted.length,
    identity_updates_attempted: identityUpdates.size,
    identity_update_failures: identityUpdateFailures,
    identity_refresh_failures: identityRefreshFailures,
    constellation_inserted: constellationInserted,
    constellation_failures: constellationFailures,
    connections: stats.connections,
    connection_closes: stats.connectionCloses,
    connection_errors: stats.connectionErrors,
    ...(pooled ? { service: session.service } : {}),
    wall_ms: Date.now() - wallStartedAt,
    cpu_ms: finishCpuUsage?.() ?? null,
    diagnostic_samples: warningSamples.samples,
    diagnostic_samples_omitted: warningSamples.omitted,
  };
  log.log(`[ingest] cycle summary ${JSON.stringify(summary)}`);
}
