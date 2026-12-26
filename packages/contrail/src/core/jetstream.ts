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
  processRecords,
  checkArrivals,
  type IngestDropCounts,
  type IngestWarningSamples,
} from "./ingest";
import { applyIdentityEventStatement, refreshStaleIdentities, type IdentityLookups } from "./identity";
import { identityPlaceholderStatements } from "./identity-store";
import { cachedRepositoryDecision, repositoryExcludedByDid } from "./exclusion";
import { ingestDiagnosticsStatement } from "./diagnostics";
import { sleepAbortable } from "./scheduling";
import {
  maybeOptimize,
} from "./maintenance";
import { findTakeover, forgetTakeover, isPositionLost, isIdleTimeout, noteQuiet, resumeSession, type LiveSession } from "./failover";
import {
  accountUpdate,
  proofCollections,
  PROOF_COLLECTION,
  commitToIngestEvent,
  jetstreamCheckpointStatements,
  prepareLiveIngestSession,
  WitnessedPositionTracker,
} from "./live-ingest";

export {
  OPTIMIZE_LAST_MS_KEY,
  maybeOptimize,
} from "./maintenance";

import { accountUpdateStatements, indexedAuthors, knownAccountDids, MODERATION_ACTION_NSID, type AccountUpdate } from "./moderation";

/** Candidates saved in one transaction, together with the position they reach. */
const BATCH_SIZE = 50;

/** Target for scheduled record ingestion, not a hard runtime limit. Reads
 * get the first half and further batches start until four fifths. The first
 * batch, in-flight work and optional maintenance can run late. */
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
 * events wait beside the read. Actor confirmations last only this read.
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
interface ScheduledIngestChunk {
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
  /** @deprecated Ignored. Persistent ingestion owns its actor scope; scheduled reads recheck storage. */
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
  budgetInput: Partial<ScheduledIngestBudget> | { timeoutMs?: number } | number = {},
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
) {
  // Preserve the single-read API, including its original 250-candidate
  // default and whole-read account and handle coalescing.
  const options: Partial<ScheduledIngestBudget> & { timeoutMs?: number } =
    typeof budgetInput === "number" ? { maxDrainMs: budgetInput } : budgetInput;
  const { chunks, lastCursor, stats } = await readEvents(
    config, cursor, { ...options, maxCandidates: options.maxCandidates ?? 250 }, knownDids, knownAccounts, knownActors,
    { chunkSize: Infinity },
  );
  const { events, identityUpdates, accountUpdates } = chunks[0]!;
  return { events, lastCursor, identityUpdates: new Map(identityUpdates), accountUpdates, stats };
}

/** @internal One read for the incremental writer. */
export async function readEvents(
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
  { session, idleFlushMs = Infinity, chunkSize = BATCH_SIZE }: {
    session?: LiveSession;
    idleFlushMs?: number;
    chunkSize?: number;
  } = {},
): Promise<{
  chunks: ScheduledIngestChunk[];
  knownBefore: Set<string>;
  lastCursor: number | null;
  /** Witnessed position of the last accounted event, when the service sent one. */
  position: WitnessedPosition | null;
  /** The time went into reading events again that are stored already, and there
   * was none left to see whether more follow. */
  rereadCut: boolean;
  verified: boolean;
  unstampedOnly: boolean;
  stats: ScheduledIngestCollectionStats;
}> {
  const budget = resolveScheduledIngestBudget(budgetInput);
  const deadline = Date.now() + budget.maxDrainMs;
  let received = false;
  let lastNewAt = 0;
  let unstampedDeadline = Infinity;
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
  // Only the flat public reader reports the latest update per actor. Actual
  // writers apply every transition in order, even within a single batch.
  const latest = chunkSize === Infinity ? new Map<string, AccountUpdate>() : undefined;
  let accountUpdates: AccountUpdate[] = [];
  let retainedAccounts = 0;
  const commitDids = new Set<string>();
  const knownBefore = new Set<string>();
  // Keep the destination with each event so an indexed lookup can span cuts.
  const pendingAccounts: { update: AccountUpdate; into: AccountUpdate[] }[] = [];
  const retainAccount = (update: AccountUpdate, into: AccountUpdate[]) => {
    if (latest) {
      latest.delete(update.did);
      latest.set(update.did, update);
      retainedAccounts = latest.size;
    } else {
      into.push(update);
      retainedAccounts++;
    }
    stats.serializedCandidateBytes += SCHEDULED_INGEST_METADATA_BYTES;
  };
  const resolveAccounts = async () => {
    if (!pendingAccounts.length) return;
    const dids = new Set(pendingAccounts.map(({ update }) => update.did));
    const missing = [...dids].filter((did) => !knownBefore.has(did));
    if (missing.length) for (const did of await knownAccounts!(missing)) knownBefore.add(did);
    for (const { update, into } of pendingAccounts) {
      if (knownBefore.has(update.did)) retainAccount(update, into);
      else if (commitDids.has(update.did)) retainAccount({ ...update, arriving: true }, into);
      else stats.accountUpdatesFiltered++;
    }
    pendingAccounts.length = 0;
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
  let verified = !session?.verify || session.verify === "timestamp";
  let idleTimeout = false;
  const subscriptionAbort = new AbortController();
  const subscription = new JetstreamLiveSubscription({
    url: session?.service ?? jetstreamService(urls),
    verify: session?.verify,
    onVerified() { verified = true; },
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
      if (!knownAccounts) return retainAccount(update, accountUpdates);
      pendingAccounts.push({ update, into: accountUpdates });
      if (pendingAccounts.length >= Math.min(100, budget.maxAccountUpdates - retainedAccounts)) await resolveAccounts();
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
  const chunks: ScheduledIngestChunk[] = [];
  let chunkedEvents = 0;
  let chunkedExcluded = 0;
  let accountedSeq: number | null = null;
  /** End a part at the last accounted event. It takes the account events up to
   * there with it, also those still waiting for their lookup: one that arrives
   * later never merges into them, so none is left behind its position. */
  const closeChunk = () => {
    const position = tracker.position();
    // Checkpoint everything committed, even after a stamp in this read.
    // Only a read with *no* covering progress is a source failure.
    const tail = session?.provable && position && storedThrough !== null && storedThrough > position.witnessedSeq;
    chunks.push({
      events: collected.slice(chunkedEvents),
      lastCursor: tail
        ? advanceJetstreamCursor(effectiveStartCursor, storedThrough!)
        : accountedCursor(),
      position,
      identityUpdates: [...identityUpdates],
      accountUpdates: latest ? [...latest.values()] : accountUpdates,
      excludedRepository: stats.excludedRepository - chunkedExcluded,
    });
    identityUpdates = new Map();
    accountUpdates = [];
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
      // A late inclusive proof alone is not a stalled reread.
      if (session?.start && event.seq > session.start.seq) lastRereadAt = Date.now();
    } else {
      storedThrough = Math.max(storedThrough ?? 0, event.seq);
      tracker.account(event);
    }
  };

  // Fully handle one item, then report whether a work threshold was reached.
  const accountEvent = async (event: Ev): Promise<boolean> => {
    // A seq shared by several observations must not straddle a checkpoint.
    if (collected.length - chunkedEvents >= chunkSize && event.seq !== accountedSeq) closeChunk();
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
  // At most the last stamp and the last unstamped seq per held prefix.
  // Never count these towards the held window or keep profile bodies.
  const heldProofs = new Map<number, { proof?: Ev; tail?: Ev }>();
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
      if (proof?.proof) markAccounted(proof.proof);
      if (proof?.tail) markAccounted(proof.tail);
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
        Math.min(deadline, received ? lastNewAt + idleFlushMs : unstampedDeadline) - Date.now();
      if (remainingMs <= 0) {
        stats.stopReason = "drain-time";
        break;
      }

      const step = await nextWithDeadline(iterator, remainingMs).catch((error): typeof INGEST_TIMEOUT => {
        if (stats.connections && isIdleTimeout(error)) {
          idleTimeout = true;
          return INGEST_TIMEOUT;
        }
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
      verified = true; // The adapter verifies the first envelope before yielding.
      if (!isResumeOverlap(event)) {
        if (isProvable(event)) {
          received = true;
          lastNewAt = Date.now();
        } else if (session?.start && !received && unstampedDeadline === Infinity) {
          // New malformed data, not silence. Give a following stamp a chance
          // to cover this prefix, but leave time to try a healthy peer during
          // a sustained gap. Never shorten the reread of stored events.
          unstampedDeadline = Date.now() + IDLE_FLUSH_MS;
        }
      }
      if (heldEvents.length && event.kind === "commit" && proofOnly(event.commit.collection)) {
        // Profile traffic must not fill a held window and spend another actor
        // lookup. A later accounted event can cover all these no-ops at once.
        stats.observedSourceItems++;
        stats.commitObservations++;
        const light = event.commit.operation === "delete"
          ? event : { ...event, commit: { ...event.commit, record: undefined } };
        heldProofs.set(heldEvents.length, event.witnessed_us !== undefined
          ? { proof: light } : { ...heldProofs.get(heldEvents.length), tail: light });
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
    !idleTimeout && storedThrough === null &&
    lastRereadAt !== undefined &&
    stats.stopReason === "drain-time" &&
    Date.now() - lastRereadAt < Math.min(1_000, budget.maxDrainMs / 10);

  closeChunk();
  const { lastCursor, position } = chunks.at(-1)!;
  const unstampedOnly = !!session?.provable && storedThrough !== null && stats.lastAccountedCursor === null;
  if (storedThrough !== null) stats.lastAccountedCursor = lastCursor;
  stats.safeEndingCursor = lastCursor;
  return {
    chunks,
    knownBefore,
    lastCursor,
    position,
    rereadCut,
    unstampedOnly,
    verified,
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
  ) => ReturnType<typeof readEvents>,
) {
  const deadline = Date.now() + maxDrainMs;
  const left = () => Math.max(1, deadline - Date.now());
  const drainOf = async (session: LiveSession) => {
    const drained = await drain(session, left());
    const { stats, position: reached } = drained;
    if (drained.unstampedOnly && reached) {
      getLogger(config).error(
        `[ingest] ${session.service} only sent new events without a witnessedAt. They are stored up to ` +
          `seq ${drained.lastCursor}, and read again from seq ${reached.witnessedSeq} until one has it`,
      );
      return { session, drained };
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
    return { session, drained };
  };
  let failure: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await drainOf(current);
      if (result.drained.unstampedOnly) {
        // Sustained malformed data is a source failure, unlike no data. If
        // no safe takeover is available we still store this exact prefix.
        return (await takeOver(new Error("new events without a witnessedAt"))) ?? result;
      }
      if (result.drained.lastCursor === current.committed) await noteQuiet(db, position, getLogger(config), result.drained.verified);
      return result;
    } catch (error) {
      // A database that fails says nothing about the service.
      if (!current.sourceFailed) throw error;
      current.sourceFailed = false;
      failure = error;
      const delay = RECONNECT_DELAYS_MS[attempt];
      if (isPositionLost(error) || delay === undefined || position.failingSince !== null || left() <= delay) break;
      await sleepAbortable(delay);
    }
  }
  if (isPositionLost(failure)) await saveRejected(db, position);
  const next = await takeOver(failure);
  if (!next) throw failure;
  return next;

  async function takeOver(cause: unknown) {
    const session = await findTakeover(db, config, services, position, {
      failure: cause,
      log: getLogger(config),
      // A third is kept for reading. What was found is saved either way.
      limitMs: deadline - Date.now() - maxDrainMs / 3,
    });
    if (!session) return null;
    try {
      const result = await drainOf(session);
      return result.drained.lastCursor === session.committed || result.drained.unstampedOnly ? null : result;
    } catch (error) {
      if (!session.sourceFailed) throw error;
      if (isPositionLost(error)) {
        await forgetTakeover(db, await getLivePosition(db, services), session.service);
      }
      return null;
    }
  }
}

/** Run a scheduled cycle using the fixed read and save windows. */
export async function runIngestCycle(
  db: Database,
  config: ContrailConfig,
  state?: IngestState,
): Promise<void> {
  if (arguments.length > 3 || (state !== undefined && typeof state?.schemaInitialized !== "boolean")) {
    throw new TypeError("Scheduled options were removed. Use runIngestCycle(db, config, state?) and allow for a 50-second cycle plus in-flight work.");
  }
  await runScheduledIngest(db, config, {}, state);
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
    // A legacy writer trips the same constraint. Surface its restore guidance
    // rather than reporting an ordinary overlap.
    await getLivePosition(db, jetstreamServices(config.jetstreams ?? DEFAULT_JETSTREAMS));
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
  // One clock for the read, further batches and identity enrichment.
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
  if (position.cursor === null) {
    // Pin the bridge before dialing, even on one service. A failed first
    // transaction must not move the lower bound forward on the next cron.
    // Re-read the winner in case another fresh invocation was here first.
    const initial = pooled ? Date.now() * 1_000 - JETSTREAM_V1_BRIDGE_OVERLAP_US
      : new JetstreamLiveSubscription({ url: position.service }).cursor;
    await saveInitialCursor(db, initial);
    position = await getLivePosition(db, services);
  }

  const dependent = getDependentNsids(config).length > 0;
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
    // A read starts after the previous one committed. Recheck membership in
    // durable storage; neither a warm isolate nor a prior provisional discovery
    // can admit a dependent event. Persistent ingestion keeps its own full set.
    const knownDids = dependent ? new Set<string>() : undefined;
    const knownActors = knownDids && (async (dids: string[]) => {
      const known = await lookupKnownActorDids(db, config, dids);
      for (const did of known) knownDids.add(did);
      return known;
    });
    const drain = (session: LiveSession, drainMs: number) =>
      readEvents(
        config,
        session.cursor,
        { ...plan.read, maxDrainMs: drainMs },
        knownDids,
        (dids) => knownAccountDids(db, config, dids),
        knownActors,
        { session, idleFlushMs: reads > 0 ? IDLE_FLUSH_MS : undefined },
      );
    let session = resumeSession(position, pooled);
    let drained: Awaited<ReturnType<typeof readEvents>>;
    if (reads > 0) {
      // A further read is an extra. If the source fails it now, the cycle ends
      // with what it saved, and the next one meets the failure as its first read.
      try {
        drained = await drain(session, Math.max(1, readDeadline - Date.now()));
      } catch (error) {
        if (!session.sourceFailed) throw error;
        if (isPositionLost(error)) await saveRejected(db, position);
        sample(`a further read failed: ${String(error)}`);
        break;
      }
    } else if (pooled) {
      // What is left of the time to read: setting up took some of it.
      ({ session, drained } = await drainPool(
        db, config, services, position, session, Math.max(1, readDeadline - Date.now()), drain,
      ));
    } else {
      try {
        drained = await drain(session, Math.max(1, readDeadline - Date.now()));
        if (drained.stats.connections && drained.lastCursor === session.committed) {
          await noteQuiet(db, position, log, drained.verified);
        }
      } catch (error) {
        if (session.sourceFailed && isPositionLost(error)) await saveRejected(db, position);
        throw error;
      }
    }
    if (reads++ === 0) startingCursor = session.cursor;
    let { fence } = session;
    service = session.service;
    const sourceEpoch = namespacedEpoch(config.orderedSource?.epoch, fence.namespace);
    const { chunks, stats } = drained;
    for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += stats[key];
    for (const chunk of chunks) retainedAccountUpdates += chunk.accountUpdates.length;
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
    const checks = await checkArrivals(db, config, chunks, {
      knownActorCache: knownDids, warningSamples, exclusionLookup,
    });
    saved = committed;
    // A negative preview isn't final: a peer may establish a missing subject
    // before we project a later candidate. Keep the original transitions in
    // order, only through this bounded read. They grant no eligibility.
    let unresolved: AccountUpdate[] = [];
    let outOfTime = false;
    for (const [index, chunk] of chunks.entries()) {
      const { lastCursor } = chunk;
      // A batch without candidates saves an accounted range (identity-only,
      // filtered-only) or account events. The initial bound is already durable.
      // No observed item means there is no new source work to save, even if the
      // subscription buffered ahead.
      if (
        chunk.events.length === 0 &&
        (lastCursor === null || (lastCursor === saved && !chunk.accountUpdates.length &&
          !chunk.identityUpdates.length && !chunk.excludedRepository))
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
      // Recheck only actors touched again. The same transactional existence
      // check covers both our own puts and a peer winning on a guard retry.
      let accounts = chunk.accountUpdates;
      if (unresolved.length) {
        const touched = new Set(chunk.events.map((event) => event.did));
        for (const update of accounts) touched.add(update.did);
        accounts = [...unresolved.filter((update) => touched.has(update.did)), ...accounts];
      }
      // A peer may already have finished this read, even before our first
      // commit. Anchor at a deactivation being applied now (including carries).
      // Only a matching durable account checkpoint can use the read-ahead.
      let histories: Map<string, AccountUpdate[]> | undefined;
      if (fence.namespace !== null && accounts.some((u) => !u.active)) {
        histories = new Map();
        for (const u of accounts) {
          if (!u.active && !histories.has(u.did)) histories.set(u.did, []);
          histories.get(u.did)?.push(u);
        }
        for (let i = index + 1; i < chunks.length; i++) {
          for (const u of chunks[i]!.accountUpdates) histories.get(u.did)?.push(u);
        }
      }
      // Handle changes are UPDATE-only, so those of unknown actors are no-ops.
      const updatedAt = Date.now();
      const checkpoint = (removed?: ReadonlySet<string>) => [
        ...chunk.identityUpdates.map(([did, handle]) =>
          applyIdentityEventStatement(db, did, handle, updatedAt),
        ),
        ...(lastCursor !== null
          ? [
              ...(excluded ? [excluded] : []),
              ...accountUpdateStatements(db, accounts, config, sourceEpoch, fence.namespace !== null,
                drained.knownBefore, removed, histories),
              ...jetstreamCheckpointStatements(db, config, lastCursor, chunk.position, fence),
            ]
          : namespaceGuardStatements(db, fence)),
      ];
      if (chunk.events.length > 0) {
        let batchAuthors: string[] = [];
        let removedAuthors: ReadonlySet<string> | undefined;
        const result = await processRecords(db, chunk.events, config, {
          knownActorCache: knownDids,
          warningSamples,
          exclusionLookup,
          // Save identity placeholders with the records, but never for an
          // undecided repository under a PDS exclusion rule.
          admittedStatements: (admitted) => {
            batchAuthors = indexedAuthors(config, admitted).filter((did) => !authors.has(did));
            return identityPlaceholderStatements(
              db,
              batchAuthors.filter((did) => cachedRepositoryDecision(config, did) === "admitted"),
              config,
            );
          },
          checkpoint: (removed) => {
            removedAuthors = removed;
            return checkpoint(removed);
          },
        }, checks);
        for (const did of batchAuthors) {
          if (authors.size < MAX_REMEMBERED_AUTHORS) authors.add(did);
        }
        // Later chunks already did their lookup. Carry only the successful
        // attempt's evidence, never that of a rolled-back projection.
        if (chunks.length > 1) {
          if (removedAuthors) for (const did of removedAuthors) drained.knownBefore.add(did);
          for (const event of result.accepted) {
            if (event.operation !== "delete" && event.collection !== MODERATION_ACTION_NSID) drained.knownBefore.add(event.did);
          }
        }
        acceptedMutations += result.accepted.length;
        addDropCounts(dropped, result.dropped);
        if (knownDids) {
          for (const did of result.discoveredDids) knownDids.add(did);
        }
      } else {
        await db.batch(checkpoint());
      }
      if (chunk !== chunks[chunks.length - 1] && (unresolved.length || chunk.accountUpdates.length)) {
        unresolved = [...unresolved, ...chunk.accountUpdates].filter(
          (update) => !update.arriving && !drained.knownBefore.has(update.did),
        );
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
    if (saved === committed || (session.provable && drained.position && saved !== drained.position.witnessedSeq)) break;
    if (reads >= plan.maxReads) break;
    // - There is time to read, and to save what that brings.
    if (Date.now() >= readDeadline) {
      stopReason = "drain-time";
      break;
    }
    position = await getLivePosition(db, services);
  }

  // Enrich after saving. A later record or profile read can retry skipped authors.
  const lookups: IdentityLookups = { deadline, made: 0, skipped: 0, failed: 0 };
  let identityRefreshFailures = 0;
  if (authors.size > 0 && Date.now() < deadline) {
    try {
      await refreshStaleIdentities(db, [...authors], config, lookups);
    } catch (error) {
      identityRefreshFailures++;
      sample(`identity refresh failed: ${String(error)}`);
    }
  }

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
