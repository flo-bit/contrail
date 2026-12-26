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
import { applyIdentityEventStatement, refreshStaleIdentities, type IdentityLookups } from "./identity";
import { identityPlaceholderStatements } from "./identity-store";
import { cachedRepositoryDecision, repositoryExcludedByDid } from "./exclusion";
import { ingestDiagnosticsStatement } from "./diagnostics";
import { sleepAbortable } from "./scheduling";
import { isDid } from "@atcute/lexicons/syntax";
import {
  drainPendingFollowerBackfills,
  followerBackfillEnabled,
  pendingFollowerBackfillStatements,
  type FollowerBackfillDrain,
} from "./constellation";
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

/** Candidates saved in one transaction, together with the position they reach. */
const BATCH_SIZE = 50;

/** Time after which a scheduled cycle starts no work, from its start. The only
 * limit of a cycle: it reads during the first half, starts batches until four
 * fifths, and the rest is for the work that follows saving. What is under way
 * finishes, so a cycle can end later; with a cron that runs every minute the
 * next cycle may then overlap it, which the fencing of positions allows. */
export const DEFAULT_SCHEDULED_INGEST_DEADLINE_MS = 50_000;
/** Share of the deadline in which a cycle may read from the source. */
const READ_SHARE = 0.5;
/** Share of the deadline after which no further batch is started. */
const SAVE_SHARE = 0.8;
/** A further read of a cycle ends when it received something and then nothing
 * for this long: the backlog is read, and the cycle does not hold the socket
 * for the rest of its time to read. The first read waits as it always did. */
const IDLE_FLUSH_MS = 2_000;
/** Authors a cycle remembers: those it has saved an identity row for, whose
 * handle it looks up after saving. Beyond it, lookups are left to reads. */
const MAX_REMEMBERED_AUTHORS = 20_000;

/** Fixed estimate for the URI, source position, revision, CID, and other
 * metadata retained beside each serialized record body. Deletes consume only
 * this allowance. The byte budget is intentionally an admission threshold: the
 * candidate that reaches it is retained, bounding overshoot to one record plus
 * this allowance. */
export const SCHEDULED_INGEST_METADATA_BYTES = 512;

/** What one read of a scheduled cycle holds at most. Fixed: a cycle saves and
 * releases a read before the next one, so it holds one at a time. Not a ceiling
 * on process memory: the record that reaches the byte threshold is kept, held
 * events wait beside the read, and the known-actor cache of an instance is
 * not bounded. A cycle has no number of records.
 * `maxDrainMs` is the time of a single `ingestEvents()` read. Persistent
 * ingestion has its own streaming lifecycle and does not use these. */
export const DEFAULT_SCHEDULED_INGEST_BUDGET = Object.freeze({
  maxDrainMs: DEFAULT_SCHEDULED_INGEST_DEADLINE_MS * READ_SHARE,
  maxCandidates: 2_000,
  maxIdentityUpdates: 250,
  maxAccountUpdates: 500,
  maxActorLookups: 20,
  maxSerializedBytes: 4 * 1024 * 1024,
}) satisfies ScheduledIngestBudget;

/** Most `excludeRepos.pds` identity lookups in one scheduled cycle. Authors
 * over it are admitted undecided and looked up on a later cycle. */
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

/** Options of released versions for a scheduled cycle. None has an effect any
 * more: a cycle reads up to 2,000 records or 4 MiB at a time, saves them in
 * batches of 50, each with the position it reaches, and reads on from there
 * while more is waiting, until one fixed deadline. Passing any of them logs
 * a warning that names it, once for each `IngestState` or `Contrail`
 * instance. Remove them; the type is kept so that existing call sites
 * compile. */
export interface ScheduledIngestOptions {
  /** @deprecated No effect. */
  maxDrainMs?: number;
  /** @deprecated No effect. */
  timeoutMs?: number;
  /** @deprecated No effect: a cycle has no number of records. */
  maxCandidates?: number;
  /** @deprecated No effect. */
  maxIdentityUpdates?: number;
  /** @deprecated No effect. */
  maxAccountUpdates?: number;
  /** @deprecated No effect. */
  maxActorLookups?: number;
  /** @deprecated No effect. */
  maxSerializedBytes?: number;
}

/** What to tell a caller that passed options to a scheduled cycle, or null. */
export function ignoredScheduledIngestOptions(options: unknown): string | null {
  if (options === undefined || options === null) return null;
  const names = typeof options === "object" ? Object.keys(options) : ["a time as a number"];
  if (names.length === 0) return null;
  return (
    `scheduled ingestion takes no options any more; ignored: ${names.join(", ")}. ` +
    "A cycle reads on through a backlog within a fixed deadline of " +
    `${DEFAULT_SCHEDULED_INGEST_DEADLINE_MS / 1_000} s and has no record limit. Remove the options`
  );
}

/** @internal Timing and bounds of a cycle for this package's own callers (the
 * dev command) and its tests. Not for applications, and not exported from the
 * package. */
export interface ScheduledIngestInternals {
  /** Time of the cycle. */
  deadlineMs?: number;
  /** Bounds of one read, so that a test can cut a read with a few events. */
  read?: Partial<Omit<ScheduledIngestBudget, "maxDrainMs">>;
  /** End the cycle after this many reads, so that a test can look between them. */
  maxReads?: number;
}

function resolveScheduledIngest(internals: ScheduledIngestInternals) {
  const deadlineMs = positiveInteger(
    internals.deadlineMs ?? DEFAULT_SCHEDULED_INGEST_DEADLINE_MS,
    "deadlineMs",
  );
  const read = resolveScheduledIngestBudget({
    ...internals.read,
    maxDrainMs: Math.max(1, Math.floor(deadlineMs * READ_SHARE)),
  });
  return {
    deadlineMs,
    readMs: read.maxDrainMs,
    saveMs: Math.max(1, Math.floor(deadlineMs * SAVE_SHARE)),
    read,
    maxReads: internals.maxReads ?? Infinity,
  };
}

/** Time a scheduled cycle reads for, of its deadline. */
export function scheduledIngestReadMs(deadlineMs = DEFAULT_SCHEDULED_INGEST_DEADLINE_MS): number {
  return resolveScheduledIngest({ deadlineMs }).readMs;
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
  | "drain-time"
  /** Something new arrived, and then nothing for a while. */
  | "caught-up";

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

/** One part of a drain, saved in a single transaction: its candidates, then the
 * handle changes, the account events and the position up to its last accounted
 * event. Parts follow each other in source order, so every one that is saved
 * leaves a position behind that all earlier events are stored for. */
export interface ScheduledIngestChunk {
  events: IngestEvent[];
  lastCursor: number | null;
  position: WitnessedPosition | null;
  /** Latest handle per actor among the identity events of this part. */
  identityUpdates: Array<[did: string, handle: string]>;
  accountUpdates: AccountUpdate[];
  /** Commits from `excludeRepos.dids` dropped in this part. */
  excludedRepository: number;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive finite integer`);
  }
  return value;
}

/** Resolve and validate the bounds of one `ingestEvents()` read. */
export function resolveScheduledIngestBudget(
  value?: Partial<ScheduledIngestBudget> | { timeoutMs?: number } | number,
): ScheduledIngestBudget {
  if (typeof value === "number") {
    return {
      ...DEFAULT_SCHEDULED_INGEST_BUDGET,
      maxDrainMs: positiveInteger(value, "maxDrainMs"),
    };
  }
  const options = (value ?? {}) as Partial<ScheduledIngestBudget> & { timeoutMs?: number };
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
  /** @internal The warnings about options were logged once. */
  optionsWarned?: boolean;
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
  budgetInput: Partial<ScheduledIngestBudget> | { timeoutMs?: number } | number =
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
  /** @internal Once something new was received, end the drain when nothing
   * more arrives for this long. */
  idleFlushMs = Infinity,
): Promise<{
  events: IngestEvent[];
  /** The same events and account updates, in the parts they are saved in. */
  chunks: ScheduledIngestChunk[];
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
  let lastNewAt = 0;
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
  // Latest handle per actor in the part being read. A handle is saved with the
  // position of its part: written ahead, a cycle that saves only some of its
  // parts would let the next one put an older handle back.
  let identityUpdates = new Map<string, string>();
  // `maxIdentityUpdates` counts the actors of the whole drain.
  const identityActors = new Set<string>();
  // Latest event per actor: the stored state only depends on the newest one.
  // Each part of the drain keeps its own, see `closeChunk`.
  let accountUpdates = new Map<string, AccountUpdate>();
  let retainedAccounts = 0;
  // Actors with retained commits this drain; their records commit before the
  // account statements, so their lifecycle events are kept unresolved.
  const commitDids = new Set<string>();
  // Account events awaiting a batched known-actor lookup: those of the part
  // being read, and those of closed parts with the part they are retained in.
  let unresolvedAccounts = new Map<string, AccountUpdate>();
  const unresolvedEarlier: Array<{ unresolved: typeof accountUpdates; retained: typeof accountUpdates }> = [];
  let unresolvedEarlierCount = 0;
  const retainAccount = (update: AccountUpdate, into = accountUpdates) => {
    retainedAccounts -= into.size;
    upsertAccountUpdate(into, update);
    retainedAccounts += into.size;
    stats.serializedCandidateBytes += SCHEDULED_INGEST_METADATA_BYTES;
  };
  const resolveAccounts = async () => {
    const waiting = [
      ...unresolvedEarlier.splice(0),
      { unresolved: unresolvedAccounts, retained: accountUpdates },
    ];
    unresolvedAccounts = new Map();
    unresolvedEarlierCount = 0;
    const dids = new Set(waiting.flatMap((part) => [...part.unresolved.keys()]));
    if (!dids.size) return;
    const known = await knownAccounts!([...dids]);
    for (const { unresolved, retained } of waiting) {
      for (const update of unresolved.values()) {
        if (known.has(update.did)) retainAccount(update, retained);
        // The actor's first record follows in this drain, maybe in a later
        // part. A deactivation the event followed is stored the same way.
        else if (commitDids.has(update.did)) {
          const after = update.after && { ...update.after, arriving: true };
          retainAccount({ ...update, arriving: true, ...(after ? { after } : {}) }, retained);
        } else stats.accountUpdatesFiltered++;
      }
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
        identityActors.has(event.did) ||
        identityActors.size < budget.maxIdentityUpdates
      ) {
        identityActors.add(event.did);
        identityUpdates.set(event.did, event.identity.handle);
        stats.retainedIdentityUpdates = identityActors.size;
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
      if (unresolvedEarlierCount + unresolvedAccounts.size >= 100) await resolveAccounts();
    }
  };

  // Only such an event can be shown again as proof. If a drain has none, the
  // position still moves past what it stored, and the next drain reads from the
  // last proof over it.
  let storedThrough: number | null = null;
  let lastRereadAt: number | undefined;
  const isProvable = (event: Ev) =>
    !session?.provable || event.witnessed_us !== undefined;

  // Never read the transport cursor again here: it may have moved when a frame
  // was buffered but not yielded. The constructor cursor captured above and the
  // maximum fully-accounted yielded seq are the only safe positions.
  const accountedCursor = () =>
    stats.lastAccountedCursor === null
      ? effectiveStartCursor
      : advanceJetstreamCursor(effectiveStartCursor, stats.lastAccountedCursor);
  const parts: Array<
    Omit<ScheduledIngestChunk, "accountUpdates"> & { accounts: typeof accountUpdates }
  > = [];
  let chunkedEvents = 0;
  let chunkedExcluded = 0;
  let accountedSeq: number | null = null;
  /** End a part at the last accounted event. It takes the account events up to
   * there with it, also those still waiting for their lookup: one that arrives
   * later never merges into them, so none is left behind its position. */
  const closeChunk = () => {
    const position = tracker.position();
    // Without a proof so far the part moves the position as unproven, see
    // `storedThrough`. A cycle that is cut while saving would otherwise start
    // over every time.
    const unproven =
      session?.start !== undefined && position !== null &&
      stats.lastAccountedCursor === null && storedThrough !== null;
    if (unproven) position.unproven = true;
    parts.push({
      events: collected.slice(chunkedEvents),
      lastCursor: unproven
        ? advanceJetstreamCursor(effectiveStartCursor, storedThrough!)
        : accountedCursor(),
      position,
      identityUpdates: [...identityUpdates],
      accounts: accountUpdates,
      excludedRepository: stats.excludedRepository - chunkedExcluded,
    });
    identityUpdates = new Map();
    if (unresolvedAccounts.size) {
      unresolvedEarlier.push({ unresolved: unresolvedAccounts, retained: accountUpdates });
      unresolvedEarlierCount += unresolvedAccounts.size;
      unresolvedAccounts = new Map();
    }
    accountUpdates = new Map();
    chunkedEvents = collected.length;
    chunkedExcluded = stats.excludedRepository;
  };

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
    // A seq shared by several observations must not straddle a checkpoint.
    if (collected.length - chunkedEvents >= BATCH_SIZE && event.seq !== accountedSeq) closeChunk();
    accountedSeq = event.seq;
    stats.observedSourceItems++;
    await handleEvent(event);
    markAccounted(event);
    if (
      stats.retainedCandidates >= budget.maxCandidates ||
      retainedAccounts >= budget.maxAccountUpdates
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
      // After a pause in what arrives, the source has nothing more for now.
      const remainingMs =
        (received ? Math.min(deadline, lastNewAt + idleFlushMs) : silenceDeadline) - Date.now();
      if (remainingMs <= 0) {
        stats.stopReason = "drain-time";
        break;
      }

      const step = await nextWithDeadline(iterator, remainingMs).catch((error) => {
        if (session) session.sourceFailed = true;
        throw error;
      });
      if (step === INGEST_TIMEOUT) {
        stats.stopReason = received && Date.now() < deadline ? "caught-up" : "drain-time";
        break;
      }
      if (step.done) {
        stats.stopReason = "idle";
        break;
      }
      const event = step.value;
      if (isProvable(event) && !isResumeOverlap(event)) {
        received = true;
        lastNewAt = Date.now();
      }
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

  // A short quiet tail is ambiguous: packets can arrive in bursts. Reserve a
  // fixed margin rather than guessing the next gap from the average pace.
  const rereadCut =
    storedThrough === null &&
    lastRereadAt !== undefined &&
    stats.stopReason === "drain-time" &&
    Date.now() - lastRereadAt < Math.min(1_000, budget.maxDrainMs / 10);

  closeChunk();
  const chunks = parts.map(({ accounts, ...part }) => ({
    ...part,
    accountUpdates: [...accounts.values()],
  }));
  const { lastCursor, position } = chunks.at(-1)!;
  if (position?.unproven) stats.lastAccountedCursor = lastCursor;
  stats.safeEndingCursor = lastCursor;
  return {
    events: collected,
    chunks,
    lastCursor,
    identityUpdates: new Map(chunks.flatMap((chunk) => chunk.identityUpdates)),
    accountUpdates: chunks.flatMap((chunk) => chunk.accountUpdates),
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
          ? "sent more events without a witnessedAt than can be read again in the time of one run"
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

/** Run one scheduled ingest cycle: read, save in batches with their position,
 * and read on while more is waiting, within a fixed deadline. `options` are
 * those of earlier releases and have no effect; passing any logs a warning. */
export async function runIngestCycle(
  db: Database,
  config: ContrailConfig,
  options?: ScheduledIngestOptions | number,
  state?: IngestState,
): Promise<void> {
  const s = state ?? createIngestState();
  const ignored = ignoredScheduledIngestOptions(options);
  // Once for a process that keeps its state, not with every cycle.
  if (ignored && !s.optionsWarned) {
    getLogger(config).warn(`[ingest] ${ignored}`);
    s.optionsWarned = true;
  }
  await runScheduledIngest(db, config, {}, s);
}

/** @internal `runIngestCycle` with the timing of this package's own callers. */
export async function runScheduledIngest(
  db: Database,
  config: ContrailConfig,
  internals: ScheduledIngestInternals = {},
  state?: IngestState,
): Promise<void> {
  try {
    await ingestCycle(db, config, internals, state);
  } catch (error) {
    if (!isNamespaceReplacedError(error)) throw error;
    // Nothing is lost: the other cycle saved the position everyone resumes from.
    getLogger(config).warn(
      "[ingest] an overlapping cycle moved ingestion to another Jetstream service; this one was discarded",
    );
  }
}

/** The limits of a read that end it, so that more is known to be waiting. */
const CUT_FOR_SIZE: ReadonlySet<ScheduledIngestStopReason> = new Set(["count", "bytes", "actor-lookups"]);

type CycleStopReason = ScheduledIngestStopReason | "save-time";

async function ingestCycle(
  db: Database,
  config: ContrailConfig,
  internals: ScheduledIngestInternals = {},
  state?: IngestState,
): Promise<void> {
  const log = getLogger(config);
  const plan = resolveScheduledIngest(internals);
  const s = state ?? createIngestState();
  const scheduledUrls = config.jetstreams ?? DEFAULT_JETSTREAMS;
  const services = jetstreamServices(scheduledUrls);
  const pooled = services.length > 1;
  // One deadline for the cycle. It reads until `readDeadline`, starts no batch
  // after `saveDeadline`, and what follows saving ends at `deadline`.
  const wallStartedAt = Date.now();
  const readDeadline = wallStartedAt + plan.readMs;
  const saveDeadline = wallStartedAt + plan.saveMs;
  const deadline = wallStartedAt + plan.deadlineMs;
  const finishCpuUsage = runtimeCpuUsage(
    (
      globalThis as typeof globalThis & {
        process?: RuntimeCpuUsageProcess;
      }
    ).process,
  );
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

  const dropped = emptyDropCounts();
  // `excludeRepos.pds` decides admission, so its lookups are part of saving a
  // batch, bounded as they were: an author not decided is admitted, as one
  // whose lookup fails, and looked up on a later cycle.
  const exclusionLookup = {
    budget: { remaining: MAX_EXCLUSION_LOOKUPS_PER_CYCLE },
    deadline: saveDeadline,
  };
  const warningSamples: IngestWarningSamples = {
    maxSamples: MAX_DIAGNOSTIC_SAMPLES,
    samples: [],
    omitted: 0,
  };
  const sample = (message: string) => {
    if (warningSamples.samples.length < warningSamples.maxSamples) {
      warningSamples.samples.push(message.slice(0, MAX_DIAGNOSTIC_SAMPLE_LENGTH));
    } else {
      warningSamples.omitted++;
    }
  };
  // Authors this cycle stored something by. A batch saves an identity row for
  // each that has none, with its records: the row is what makes an actor known
  // to follows, labels and account events. Handles and PDS are looked up after
  // the cycle has saved, see below.
  const authors = new Set<string>();
  const backfillsFollowers = followerBackfillEnabled(config);

  // Summed over the reads of the cycle.
  const total = {
    observedSourceItems: 0, commitObservations: 0, identityObservations: 0, retainedCandidates: 0,
    retainedIdentityUpdates: 0, identityUpdatesOmitted: 0, accountUpdatesFiltered: 0, actorLookups: 0,
    exactDuplicatesDropped: 0, resumeOverlapDropped: 0, sourceScopeFiltered: 0, sourceInconsistencies: 0,
    serializedCandidateBytes: 0, connections: 0, connectionCloses: 0, connectionErrors: 0,
  };
  let retainedAccountUpdates = 0;
  let acceptedMutations = 0;
  let batchesCommitted = 0;
  let savedCandidates = 0;
  let savedIdentityUpdates = 0;
  let reads = 0;
  let startingCursor: number | null = null;
  let lastAccountedCursor: number | null = null;
  let saved: number | null = null;
  let service = position.service;
  let stopReason: CycleStopReason = "idle";

  // A read, then its batches. Another read follows from the saved position
  // only while more is known to wait, see the end of the loop.
  for (;;) {
    const drain = (session: LiveSession, drainMs: number, maxSilenceMs?: number) =>
      ingestEvents(
        config,
        session.cursor,
        { ...plan.read, maxDrainMs: drainMs },
        knownDids,
        (dids) => knownAccountDids(db, config, dids),
        knownActors,
        session,
        maxSilenceMs,
        reads > 0 ? IDLE_FLUSH_MS : undefined,
      );
    let session = resumeSession(position, pooled);
    let drained: Awaited<ReturnType<typeof ingestEvents>>;
    if (reads > 0) {
      // A further read is an extra. If the source fails it now, the cycle ends
      // with what it saved, and the next one meets the failure as its first read.
      try {
        drained = await drain(session, Math.max(1, readDeadline - Date.now()));
      } catch (error) {
        if (!session.sourceFailed) throw error;
        sample(`a further read failed: ${String(error)}`);
        break;
      }
    } else if (pooled || position.rollback) {
      // What is left of the time to read: setting up took some of it.
      ({ session, drained } = await drainPool(
        db, config, services, position, session, Math.max(1, readDeadline - Date.now()), drain,
      ));
    } else {
      try {
        drained = await drain(session, Math.max(1, readDeadline - Date.now()));
      } catch (error) {
        if (isPositionLost(error)) await saveRejected(db, position);
        throw error;
      }
    }
    if (reads++ === 0) startingCursor = session.cursor;
    let { fence } = session;
    service = session.service;
    const sourceEpoch = namespacedEpoch(config.orderedSource?.epoch, fence.namespace);
    const { chunks, stats } = drained;
    for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += stats[key];
    retainedAccountUpdates += drained.accountUpdates.length;
    dropped.excludedRepository += stats.excludedRepository;
    for (const message of stats.diagnosticSamples) sample(message);
    warningSamples.omitted += stats.diagnosticSamplesOmitted;
    lastAccountedCursor = stats.lastAccountedCursor ?? lastAccountedCursor;
    stopReason = stats.stopReason;

    // Each batch commits its records, the account events up to its last
    // accounted event and that position in one transaction. A cycle that dies,
    // fails or is stopped keeps every batch before, and the next one reads on
    // after them. None commits once another writer has moved to a different
    // service.
    const committed = session.committed;
    saved = committed;
    const accepted: IngestEvent[] = [];
    let outOfTime = false;
    for (const chunk of chunks) {
      const { lastCursor } = chunk;
      // A batch without candidates saves an accounted range (identity-only,
      // filtered-only), account events, or Atcute's constructor cursor for an
      // empty first drain, so that the next cron cannot silently start later. No
      // observed item means there is no new source work to save, even if the
      // subscription buffered ahead.
      if (
        chunk.events.length === 0 &&
        (lastCursor === null || (lastCursor === saved && chunk.accountUpdates.length === 0))
      ) {
        continue;
      }
      // The first batch of a cycle is always saved, so that a slow database
      // still moves on. The rest is read again in the next cycle.
      if (batchesCommitted > 0 && Date.now() >= saveDeadline) {
        outOfTime = true;
        break;
      }
      // Commits dropped before buffering are counted with the cursor they advance.
      const excluded = chunk.excludedRepository
        ? ingestDiagnosticsStatement(db, { excluded_repository: chunk.excludedRepository })
        : null;
      // Handle changes are UPDATE-only, so those of unknown actors are no-ops.
      const updatedAt = Date.now();
      const trailingStatements = [
        ...chunk.identityUpdates.map(([did, handle]) =>
          applyIdentityEventStatement(db, did, handle, updatedAt),
        ),
        ...(lastCursor !== null
          ? [
              ...(excluded ? [excluded] : []),
              ...accountUpdateStatements(db, chunk.accountUpdates, config, sourceEpoch, fence.namespace !== null),
              ...jetstreamCheckpointStatements(db, config, lastCursor, chunk.position, fence),
            ]
          : namespaceGuardStatements(db, fence)),
      ];
      if (chunk.events.length > 0) {
        let batchAuthors: string[] = [];
        const result = await ingestRecords(db, chunk.events, config, {
          knownActorCache: knownDids,
          warningSamples,
          exclusionLookup,
          // In the transaction of the records: the identity rows of their
          // authors, and with feeds a marker for every actor they make known,
          // whose followers are asked for after the cycle has saved.
          admittedStatements: (admitted, discoveredDids) => {
            batchAuthors = [...new Set(admitted.map((event) => event.did))].filter((did) => isDid(did) && !authors.has(did));
            return [
              // Not for an author whose PDS is not known under a PDS rule: it
              // may be excluded, and such a repository has no identity here.
              // Its lookup after saving creates the row, or does not.
              ...identityPlaceholderStatements(
                db,
                batchAuthors.filter((did) => cachedRepositoryDecision(config, did) === "admitted"),
                config,
              ),
              ...(backfillsFollowers ? pendingFollowerBackfillStatements(db, discoveredDids) : []),
            ];
          },
          trailingStatements,
        });
        for (const did of batchAuthors) {
          if (authors.size < MAX_REMEMBERED_AUTHORS) authors.add(did);
        }
        accepted.push(...result.accepted);
        addDropCounts(dropped, result.dropped);
        if (knownDids) {
          for (const did of result.discoveredDids) knownDids.add(did);
        }
      } else {
        await db.batch(trailingStatements);
      }
      batchesCommitted++;
      savedCandidates += chunk.events.length;
      savedIdentityUpdates += chunk.identityUpdates.length;
      if (lastCursor !== null) {
        saved = lastCursor;
        // A takeover is durable with its first checkpoint.
        fence = { namespace: fence.namespace };
      }
    }

    // Prune feed_items to per-collection caps. Every statement is index-backed and
    // O(cap) (see sweepFeedItems), so it can never exhaust D1's per-query CPU
    // budget and reset the shared DO — unlike the old global window+anti-join.
    //
    // A feed only goes over cap right after a row is inserted, and on this path
    // rows are inserted by this batch's fan-out and follow backfill (Constellation
    // prunes its own backfill). So we prune the feeds this batch grew, and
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
    //
    // After every read, so that what a read stored is released before the next.
    if (config.feeds) await runGatedFeedPrune(db, config, accepted);
    acceptedMutations += accepted.length;

    // Read again, from the saved position? Only when all of this holds:
    // - Everything read was saved.
    if (outOfTime) {
      stopReason = "save-time";
      break;
    }
    // - The read was cut for its size, so more is waiting. One that ended at the
    //   live edge, in silence or because the source closed is not followed up.
    if (!CUT_FOR_SIZE.has(stats.stopReason)) break;
    // - The position moved, to a place the next read starts at. After events
    //   without a witnessed time it starts at the last proof again.
    if (saved === committed || drained.position?.unproven) break;
    if (reads >= plan.maxReads) break;
    // - There is time to read, and to save what that brings.
    if (Date.now() >= readDeadline) {
      stopReason = "drain-time";
      break;
    }
    position = await getLivePosition(db, services);
  }

  // What follows saving, in the time that is left. Neither holds up a record
  // or a position, and a cycle that ends before or during it loses nothing:
  // - Handles and PDS of the authors whose identity is missing or stale. One
  //   that is not looked up keeps its row, and the next record of the author
  //   or the first profile read looks it up.
  // - Followers from Constellation for actors that became known, in this cycle
  //   or an earlier one. Their markers are in the database until it is done.
  const lookups: IdentityLookups = { deadline, made: 0, skipped: 0, failed: 0 };
  let identityRefreshFailures = 0;
  let followers: FollowerBackfillDrain = { completed: 0, deferred: 0, retired: 0, failures: 0, inserted: 0, errors: [] };
  await Promise.all([
    authors.size > 0 && Date.now() < deadline
      ? refreshStaleIdentities(db, [...authors], config, lookups).catch((error) => {
          identityRefreshFailures++;
          sample(`identity refresh failed: ${String(error)}`);
        })
      : undefined,
    backfillsFollowers
      ? // The `excludeRepos.pds` lookups of followers share the allowance of the cycle.
        drainPendingFollowerBackfills(db, config, deadline, { budget: exclusionLookup.budget, deadline }).then(
          (result) => {
            followers = result;
            for (const message of result.errors) sample(message);
          },
          (error) => sample(`follower backfill failed: ${String(error)}`),
        )
      : undefined,
  ]);

  // Opt-in planner-stat maintenance (gated + persisted cadence; no-op unless
  // config.maintenance.optimize is set).
  await maybeOptimize(db, config, log);

  const summary = {
    observed_source_items: total.observedSourceItems,
    commit_observations: total.commitObservations,
    identity_observations: total.identityObservations,
    retained_account_updates: retainedAccountUpdates,
    account_updates_filtered: total.accountUpdatesFiltered,
    retained_candidates: total.retainedCandidates,
    retained_identity_updates: total.retainedIdentityUpdates,
    identity_updates_omitted: total.identityUpdatesOmitted,
    exact_duplicates_dropped: total.exactDuplicatesDropped,
    resume_overlap_dropped: total.resumeOverlapDropped,
    source_scope_filtered: total.sourceScopeFiltered,
    admission_policy_filtered: admissionFilteredCount(dropped),
    excluded_repository: dropped.excludedRepository,
    candidates_superseded: dropped.superseded,
    source_inconsistencies: total.sourceInconsistencies,
    serialized_candidate_bytes: total.serializedCandidateBytes,
    // The bounds of one read.
    max_candidates: plan.read.maxCandidates,
    max_identity_updates: plan.read.maxIdentityUpdates,
    max_account_updates: plan.read.maxAccountUpdates,
    actor_lookups: total.actorLookups,
    max_actor_lookups: plan.read.maxActorLookups,
    max_serialized_bytes: plan.read.maxSerializedBytes,
    max_drain_ms: plan.readMs,
    deadline_ms: plan.deadlineMs,
    reads,
    starting_cursor: startingCursor,
    last_accounted_cursor: lastAccountedCursor,
    safe_ending_cursor: saved,
    stop_reason: stopReason,
    candidates_deferred: total.retainedCandidates - savedCandidates,
    database_sub_batches_committed: batchesCommitted,
    projected_mutations_accepted: acceptedMutations,
    identity_updates_attempted: savedIdentityUpdates,
    identity_lookups: lookups.made,
    identity_lookups_skipped: lookups.skipped,
    identity_refresh_failures: identityRefreshFailures + lookups.failed,
    follower_backfills_completed: followers.completed,
    follower_backfills_deferred: followers.deferred,
    follower_backfills_retired: followers.retired,
    constellation_inserted: followers.inserted,
    constellation_failures: followers.failures,
    connections: total.connections,
    connection_closes: total.connectionCloses,
    connection_errors: total.connectionErrors,
    ...(pooled ? { service } : {}),
    wall_ms: Date.now() - wallStartedAt,
    cpu_ms: finishCpuUsage?.() ?? null,
    diagnostic_samples: warningSamples.samples,
    diagnostic_samples_omitted: warningSamples.omitted,
  };
  log.log(`[ingest] cycle summary ${JSON.stringify(summary)}`);
}
