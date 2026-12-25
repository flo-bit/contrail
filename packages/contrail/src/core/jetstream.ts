import {
  JETSTREAM_V1_BRIDGE_OVERLAP_US,
  JetstreamLiveSubscription,
  advanceJetstreamCursor,
  isJetstreamTimestampCursor,
} from "./jetstream-live";
import type { ContrailConfig, IngestEvent, Database, Logger, Statement } from "./types";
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
import { applyIdentityEventStatement, freshIdentityDids, refreshStaleIdentities, type IdentityLookups } from "./identity";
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
  accountOriginUs,
  commitToIngestEvent,
  jetstreamCheckpointStatements,
  prepareLiveIngestSession,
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

/** Time a cycle has after its drain window to save what it read. After it no
 * further part is started; what is left is read again in the next cycle. With
 * the default drain window a cycle ends within 55 seconds, before the next one
 * of a cron that runs every minute. A live socket is read for the whole drain
 * window, so this is all the time there is for the authors of a part. */
const SAVE_GRACE_MS = 30_000;

/** Requests one cycle may make out of its isolate by default: database calls,
 * identity lookups, Constellation requests and connections to the source,
 * counted as they are made. A cycle has no way to ask the platform what is
 * left, so this is what a cycle could already spend before it read on: 250
 * records by 250 new authors with feeds came to about 290 database calls and
 * 500 requests. Without feeds the most was about 525, so such a deployment
 * can now make more. A target, not a hard limit: a batch of statements counts
 * as one call, the first part of a cycle is saved whatever it costs, and an
 * actor with several pages of followers costs more than is kept for it. */
export const DEFAULT_SCHEDULED_INGEST_REQUESTS = 800;
/** What a connection to the source is counted as: the HTTP check of a seq
 * cursor, and the socket. */
const REQUESTS_PER_CONNECTION = 2;
/** Requests kept for a part apart from its authors: its reads and its
 * transaction. A part by known authors makes about four. */
const REQUESTS_PER_PART = 8;
/** Requests kept for every author of a part that was not looked at yet, as
 * each may be new: the lookup, which may also ask the directory, and saving
 * its result. */
const REQUESTS_PER_NEW_AUTHOR = 3;
/** With feeds, in addition: one page of followers from Constellation, and what
 * it takes to store the follows of those who are known here, up to all 100 of
 * the page. An actor with more than one page costs more than this. */
const REQUESTS_PER_NEW_ACTOR_FOLLOWERS = 10;
/** Requests kept for pruning the feeds that grew in a read. */
const REQUESTS_AFTER_READ_WITH_FEEDS = 12;
/** Size of the pieces a read is cut into for a cycle. A part is made of as
 * many whole pieces as fit, so that it can be smaller than `BATCH_SIZE` when
 * the requests run low. */
const PIECE_SIZE = 1;
/** Authors a cycle remembers as looked at. */
const MAX_LOOKED_UP = 20_000;

/** Fixed estimate for the URI, source position, revision, CID, and other
 * metadata retained beside each serialized record body. Deletes consume only
 * this allowance. The byte budget is intentionally an admission threshold: the
 * candidate that reaches it is retained, bounding overshoot to one record plus
 * this allowance. */
export const SCHEDULED_INGEST_METADATA_BYTES = 512;

/** What one read of a scheduled cycle holds at most, and the time a cycle may
 * read. These bound memory: a read is saved and released before the next one
 * starts. They are not limits of the cycle, which has none by default and goes
 * on reading while there is a backlog, time and requests, see
 * {@link ScheduledIngestOptions}. Persistent ingestion has its own streaming
 * lifecycle and does not use them. They do not depend on CPU telemetry, which
 * Workers do not provide. */
export const DEFAULT_SCHEDULED_INGEST_BUDGET = Object.freeze({
  maxDrainMs: 25_000,
  maxCandidates: 2_000,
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

/** Limits of one scheduled cycle, which is one invocation.
 *
 * A cycle reads, saves what it read in parts, and reads again from the saved
 * position while the read before was cut for its size, so more is waiting.
 * Time and requests are one budget for all of it and are not renewed per
 * read. A limit you set here holds for the whole cycle, across its reads: it
 * is never exceeded, and a cycle may save less. Without a limit set, a cycle
 * has no fixed number of records. A single read still holds at most what
 * {@link DEFAULT_SCHEDULED_INGEST_BUDGET} says, whatever is set here.
 *
 * `ingestEvents()` is one read: there these are the bounds of that read. */
export interface ScheduledIngestOptions {
  /** Wall time, from the start of the cycle, in which it may read from the
   * source. Default: 25 seconds. Saving what was read, with the identity
   * lookups and Constellation backfill of its authors, may take 30 seconds
   * more before the rest is left to the next cycle. */
  maxDrainMs?: number;
  /** Most commit candidates a cycle retains. Default: no limit. */
  maxCandidates?: number;
  /** Most distinct handle updates a cycle retains. Default: no limit for the
   * cycle; those of a read beyond its 250 are left out. */
  maxIdentityUpdates?: number;
  /** Most distinct-actor account events a cycle retains; reaching it ends the
   * reading so no lifecycle event is skipped. Default: no limit. */
  maxAccountUpdates?: number;
  /** Most known-account lookups (one query each, up to 500 accounts) a cycle
   * makes while reading collections that only keep records from known
   * accounts. Reaching it ends the reading; the rest replays next cycle.
   * Default: no limit; each one counts as a request. */
  maxActorLookups?: number;
  /** UTF-8 record bytes plus metadata allowances at which a read ends. The
   * record that reaches it is kept, so each read can go over by one record.
   * Default: no limit. */
  maxSerializedBytes?: number;
  /** Requests the cycle may make out of its isolate: database calls, identity
   * lookups, Constellation requests and connections to the source. Once they
   * are used up no further part is saved and nothing more is read; the rest is
   * read again in the next cycle. Set it to what your plan leaves for
   * ingestion in one invocation. A batch counts as one call, not by its
   * statements. The first part of a cycle is saved whatever it costs, and
   * Constellation pages beyond the first of an actor are not kept for, so a
   * cycle can go over. A lookup for `excludeRepos.pds` counts as two.
   * Default: 800. */
  maxRequests?: number;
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

/** Pieces of a read that follow each other, as the one part they are saved in. */
function mergeParts(pieces: ScheduledIngestChunk[]): ScheduledIngestChunk {
  if (pieces.length === 1) return pieces[0]!;
  const accounts = new Map<string, AccountUpdate>();
  for (const piece of pieces) {
    for (const update of piece.accountUpdates) upsertAccountUpdate(accounts, update);
  }
  const last = pieces.at(-1)!;
  return {
    events: pieces.flatMap((piece) => piece.events),
    lastCursor: last.lastCursor,
    position: last.position,
    // The latest handle of an actor.
    identityUpdates: [...new Map(pieces.flatMap((piece) => piece.identityUpdates))],
    accountUpdates: [...accounts.values()],
    excludedRepository: pieces.reduce((sum, piece) => sum + piece.excludedRepository, 0),
  };
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive finite integer`);
  }
  return value;
}

/** Resolve and validate the bounds of one read. */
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
  /** @internal Candidates a part is closed at. */
  partSize = BATCH_SIZE,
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
  const silenceDeadline = Date.now() + (maxSilenceMs ?? budget.maxDrainMs);
  let received = false;
  const collected: IngestEvent[] = [];

  const collections = getCollectionNsids(config);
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
    wantedCollections: collections,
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
      const update: AccountUpdate = { did: event.did, active: event.account.active, status: event.account.status, timeUs: event.time_us, originUs: accountOriginUs(event), cursor: event.seq };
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
  const reread = { count: 0, through: 0, firstAt: 0, lastAt: 0 };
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

  // Fully handle one item, then report whether a work threshold was reached.
  const accountEvent = async (event: Ev): Promise<boolean> => {
    // A full part ends before the next seq: events that share one are saved
    // together, or the position between them would skip the second.
    if (collected.length - chunkedEvents >= partSize && event.seq !== accountedSeq) {
      closeChunk();
    }
    accountedSeq = event.seq;
    stats.observedSourceItems++;
    await handleEvent(event);
    // handleEvent either retained, filtered, deduplicated, or deliberately
    // handled the item. Only now is its cursor safe to checkpoint. Keep the
    // representable checkpoint monotonic across deliberate overlap replay.
    if (isProvable(event) && !isResumeOverlap(event)) {
      stats.lastAccountedCursor = advanceJetstreamCursor(
        stats.lastAccountedCursor,
        event.seq,
      );
    }
    if (isResumeOverlap(event)) {
      reread.lastAt = Date.now();
      if (reread.count++ === 0) reread.firstAt = reread.lastAt;
      reread.through = event.seq;
    } else {
      storedThrough = Math.max(storedThrough ?? 0, event.seq);
      tracker.account(event);
    }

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
    for (const event of events) {
      if (await accountEvent(event)) return true;
    }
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

  // A quiet stream leaves time after the saved number, more than the events before
  // it took to arrive. Reaching that number is not enough: what is stored grows
  // until reading it again fills the run, so a run that is stuck often just does.
  const pace = (reread.lastAt - reread.firstAt) / Math.max(1, reread.count - 1);
  const rereadCut =
    storedThrough === null &&
    reread.count > 0 &&
    stats.stopReason === "drain-time" &&
    Date.now() - reread.lastAt <=
      // The saved event itself may not be sent any more, after a change of filters.
      Math.max(2 * pace, reread.through >= effectiveStartCursor! ? 0 : budget.maxDrainMs / 10);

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
  /** Called before every connection of the search for another service. */
  onConnect: () => void,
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
      return result.silent ? ((await takeOver("silent")) ?? result) : result;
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
    const session = await findTakeover(db, config, services, position, {
      failure: cause,
      log: getLogger(config),
      // A third is kept for reading. What was found is saved either way.
      limitMs: deadline - Date.now() - maxDrainMs / 3,
      onConnect,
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
  budgetInput: ScheduledIngestOptions | ScheduledIngestBudget | number = {},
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

/** Count every call to the database as one request of the cycle. */
function countingDatabase(db: Database, requests: { used: number }): Database {
  const originals = new WeakMap<Statement, Statement>();
  const counted = (statement: Statement): Statement => {
    const wrapper: Statement = {
      bind: (...values) => counted(statement.bind(...values)),
      run: () => (requests.used++, statement.run()),
      all: () => (requests.used++, statement.all()),
      first: () => (requests.used++, statement.first()),
    };
    originals.set(wrapper, statement);
    return wrapper;
  };
  // An adapter takes the statements it prepared itself.
  const own = (statements: Statement[]) => statements.map((s) => originals.get(s) ?? s);
  return {
    dialect: db.dialect,
    prepare: (sql) => counted(db.prepare(sql)),
    batch: (statements) => (requests.used++, db.batch(own(statements))),
    ...(db.readBatch
      ? { readBatch: (statements: Statement[]) => (requests.used++, db.readBatch!(own(statements))) }
      : {}),
  };
}

/** The limits of a read that end it, so that more is known to be waiting. */
const CUT_FOR_SIZE: ReadonlySet<ScheduledIngestStopReason> = new Set(["count", "bytes", "actor-lookups"]);

type CycleStopReason = ScheduledIngestStopReason | "save-time" | "requests";

async function ingestCycle(
  database: Database,
  config: ContrailConfig,
  budgetInput: ScheduledIngestOptions | ScheduledIngestBudget | number = {},
  state?: IngestState,
): Promise<void> {
  const log = getLogger(config);
  // Validates what was passed. A read never holds more than the defaults.
  const { maxDrainMs } = resolveScheduledIngestBudget(budgetInput);
  const explicit: ScheduledIngestOptions = typeof budgetInput === "number" ? {} : budgetInput;
  // What is left of the limits the caller set. They hold for the whole cycle.
  const left = {
    maxCandidates: explicit.maxCandidates ?? Infinity,
    maxIdentityUpdates: explicit.maxIdentityUpdates ?? Infinity,
    maxAccountUpdates: explicit.maxAccountUpdates ?? Infinity,
    maxActorLookups: explicit.maxActorLookups ?? Infinity,
    maxSerializedBytes: explicit.maxSerializedBytes ?? Infinity,
  };
  // One budget of requests for everything the cycle does: every database call
  // through `db`, every lookup and every connection is counted as it is made.
  const requests = {
    used: 0,
    max: positiveInteger(explicit.maxRequests ?? DEFAULT_SCHEDULED_INGEST_REQUESTS, "maxRequests"),
  };
  const db = countingDatabase(database, requests);
  const scheduledUrls = config.jetstreams ?? DEFAULT_JETSTREAMS;
  const services = jetstreamServices(scheduledUrls);
  const pooled = services.length > 1;
  const wallStartedAt = Date.now();
  // One budget of time as well: reading within the drain window, and saving
  // until the deadline, however many reads there are.
  const readDeadline = wallStartedAt + maxDrainMs;
  const saveDeadline = readDeadline + SAVE_GRACE_MS;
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
  if (pooled && position.cursor === null) {
    // Otherwise a first service that is down could never be left.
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
  // What the authors of a part need beyond their records: a missing or stale
  // identity is looked up, and with feeds a newly known actor gets its followers
  // from Constellation. Best effort, as before. It runs for each part right
  // after that part commits, so that it counts against the same deadline and
  // the same requests, and a failure costs the follow-up of one part.
  const lookups: IdentityLookups = { deadline: saveDeadline, requests, made: 0, skipped: 0, failed: 0 };
  // Authors that need no lookup any more in this cycle: their identity was
  // looked at, or is known to be fresh.
  const lookedUp = new Set<string>();
  const askedFresh = new Set<string>();
  const excludesPds = Boolean(config.excludeRepos?.pds?.length);
  // What is kept for an author that was not looked at yet.
  const requestsPerNewAuthor =
    REQUESTS_PER_NEW_AUTHOR +
    (config.feeds ? REQUESTS_PER_NEW_ACTOR_FOLLOWERS : 0) +
    // Counted for the lookup of an author's PDS, see below.
    (excludesPds ? 2 : 0);
  let identityRefreshFailures = 0;
  let constellationFailures = 0;
  let constellationInserted = 0;
  const followUp = async (partAccepted: IngestEvent[], newlyKnownDids: string[]) => {
    const authors = [...new Set(partAccepted.map((e) => e.did))].filter((did) => !lookedUp.has(did));
    // Only saves looking again. Emptied rather than left to grow with the cycle.
    if (lookedUp.size >= MAX_LOOKED_UP) lookedUp.clear();
    for (const did of authors) lookedUp.add(did);
    if (authors.length > 0) {
      try {
        await refreshStaleIdentities(db, authors, config, lookups);
      } catch (error) {
        identityRefreshFailures++;
        sample(`identity refresh failed: ${String(error)}`);
      }
    }
    // Suppress helper per-subject logs and report bounded aggregate results in
    // the cycle summary. Not cut at the deadline or for requests: a skipped
    // backfill is never repeated, and a part has at most as many new actors as
    // records.
    const subjects = config.feeds ? newlyKnownDids : [];
    const quietConfig = { ...config, logger: { log() {}, warn() {}, error() {} } };
    for (const subj of subjects) {
      try {
        constellationInserted += await backfillFollowersFromConstellation(
          db, quietConfig, subj, () => void requests.used++,
        );
      } catch (error) {
        constellationFailures++;
        sample(`constellation failed for ${subj}: ${String(error)}`);
      }
    }
  };

  // Summed over the reads of the cycle.
  const total = {
    observedSourceItems: 0, commitObservations: 0, identityObservations: 0, retainedCandidates: 0,
    retainedIdentityUpdates: 0, identityUpdatesOmitted: 0, accountUpdatesFiltered: 0, actorLookups: 0,
    exactDuplicatesDropped: 0, resumeOverlapDropped: 0, sourceScopeFiltered: 0, sourceInconsistencies: 0,
    serializedCandidateBytes: 0, connections: 0, connectionCloses: 0, connectionErrors: 0,
  };
  let retainedAccountUpdates = 0;
  let acceptedMutations = 0;
  let databaseSubBatchesCommitted = 0;
  let savedCandidates = 0;
  let savedIdentityUpdates = 0;
  let lastPartMs = 0;
  let lastPartRequests = 0;
  // Authors of the last part that were not looked at before it.
  let lastPartAuthors = 0;
  // Requests kept for the work after a read, which with feeds prunes the feeds
  // that grew: what it took at most so far, and not less than this.
  let afterReadRequests = config.feeds ? REQUESTS_AFTER_READ_WITH_FEEDS : 0;
  // What a further part with this many such authors may cost. Each may be
  // new, and none is taken to cost less than those of the last part did. A
  // part with as many as the last is not taken to cost less than that either.
  const partMayCost = (authors: number) =>
    Math.max(
      REQUESTS_PER_PART +
        authors *
          Math.max(requestsPerNewAuthor, lastPartAuthors ? lastPartRequests / lastPartAuthors : 0),
      authors >= lastPartAuthors ? lastPartRequests : 0,
    );
  let reads = 0;
  let startingCursor: number | null = null;
  let lastAccountedCursor: number | null = null;
  let saved: number | null = null;
  let service = position.service;
  let stopReason: CycleStopReason = "idle";

  // A read, then its parts. Another read follows from the saved position only
  // while that is known to be worth a connection, see the end of the loop.
  for (;;) {
    const perRead: ScheduledIngestBudget = { ...DEFAULT_SCHEDULED_INGEST_BUDGET };
    for (const key of Object.keys(left) as Array<keyof typeof left>) {
      perRead[key] = Math.min(perRead[key], left[key]);
    }
    const drain = (session: LiveSession, drainMs: number, maxSilenceMs?: number) => {
      requests.used += REQUESTS_PER_CONNECTION;
      return ingestEvents(
        config,
        session.cursor,
        { ...perRead, maxDrainMs: drainMs },
        knownDids,
        (dids) => knownAccountDids(db, config, dids),
        knownActors,
        session,
        maxSilenceMs,
        PIECE_SIZE,
      );
    };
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
    } else if (pooled) {
      ({ session, drained } = await drainPool(
        db, config, services, position, session, maxDrainMs, drain,
        () => void (requests.used += REQUESTS_PER_CONNECTION),
      ));
    } else {
      try {
        drained = await drain(session, maxDrainMs);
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

    // Each part commits its records, the account events up to its last accounted
    // event and that position in one transaction. A cycle that dies, fails or is
    // stopped keeps every part before, and the next one reads on after them.
    // None commits once another writer has moved to a different service.
    const committed = session.committed;
    saved = committed;
    const accepted: IngestEvent[] = [];
    let stopped: "save-time" | "requests" | null = null;
    for (let piece = 0; piece < chunks.length; ) {
      // A part is up to 50 records. A further part of a cycle is as many of
      // them as the requests cover, so that it gets smaller, not skipped or
      // over, when they run low.
      const pieces: ScheduledIngestChunk[] = [];
      const unseen = new Set<string>();
      if (savedCandidates > 0) {
        // When the requests do not cover a full part of authors that may all
        // be new, one request tells which of them are known and fresh, so
        // that records by known authors are not held back for the reserve.
        const ahead = new Set<string>();
        for (let next = piece, events = 0; next < chunks.length && events < BATCH_SIZE; next++) {
          for (const event of chunks[next]!.events) if (!lookedUp.has(event.did)) ahead.add(event.did);
          events += chunks[next]!.events.length;
        }
        const left = requests.max - requests.used - afterReadRequests;
        if (ahead.size > 0 && partMayCost(ahead.size) > left && 1 + partMayCost(0) <= left) {
          // Each author is asked about once.
          const asked = [...ahead].filter((did) => !askedFresh.has(did)).slice(0, BATCH_SIZE);
          if (askedFresh.size >= MAX_LOOKED_UP) askedFresh.clear();
          for (const did of asked) askedFresh.add(did);
          if (asked.length > 0) {
            for (const did of await freshIdentityDids(db, asked, excludesPds)) lookedUp.add(did);
          }
        }
      }
      for (let events = 0; piece < chunks.length; piece++) {
        const next = chunks[piece]!;
        // Events that share a seq are one piece, and are saved together.
        if (events >= BATCH_SIZE) break;
        const fresh = next.events.map((e) => e.did).filter((did) => !lookedUp.has(did) && !unseen.has(did));
        if (
          savedCandidates > 0 &&
          requests.used + partMayCost(unseen.size + new Set(fresh).size) + afterReadRequests > requests.max
        ) {
          break;
        }
        for (const did of fresh) unseen.add(did);
        events += next.events.length;
        pieces.push(next);
      }
      if (pieces.length === 0) {
        stopped = "requests";
        break;
      }
      const chunk = mergeParts(pieces);
      const { lastCursor } = chunk;
      // A part without candidates saves an accounted range (identity-only,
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
      // The first part of a cycle is always saved in full, so a slow database
      // and a small budget still move on. A further one only if a part that
      // takes as long as the last would end in time. Its requests were
      // checked above.
      const partStartedAt = Date.now();
      const requestsBefore = requests.used;
      if (savedCandidates > 0 && partStartedAt + lastPartMs >= saveDeadline) {
        stopped = "save-time";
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
              ...accountUpdateStatements(db, chunk.accountUpdates, config, sourceEpoch),
              ...jetstreamCheckpointStatements(db, config, lastCursor, chunk.position, fence),
            ]
          : namespaceGuardStatements(db, fence)),
      ];
      let partAccepted: IngestEvent[] = [];
      const newlyKnownDids: string[] = [];
      if (chunk.events.length > 0) {
        const exclusionLookupsBefore = exclusionLookup.budget.remaining;
        const result = await ingestRecords(db, chunk.events, config, {
          knownActorCache: knownDids,
          warningSamples,
          exclusionLookup,
          trailingStatements,
        });
        // Each can cost two requests, to the resolver and to the directory.
        requests.used += 2 * (exclusionLookupsBefore - exclusionLookup.budget.remaining);
        partAccepted = result.accepted;
        accepted.push(...result.accepted);
        addDropCounts(dropped, result.dropped);
        if (knownDids) {
          for (const did of result.discoveredDids) {
            knownDids.add(did);
            newlyKnownDids.push(did);
          }
        }
      } else {
        await db.batch(trailingStatements);
      }
      databaseSubBatchesCommitted++;
      savedCandidates += chunk.events.length;
      savedIdentityUpdates += chunk.identityUpdates.length;
      if (lastCursor !== null) {
        saved = lastCursor;
        // A takeover is durable with its first checkpoint.
        fence = { namespace: fence.namespace };
      }
      await followUp(partAccepted, newlyKnownDids);
      lastPartMs = Date.now() - partStartedAt;
      lastPartRequests = requests.used - requestsBefore;
      lastPartAuthors = unseen.size;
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
    //
    // After every read, so that what a read stored is released before the next.
    if (config.feeds) {
      const requestsBefore = requests.used;
      await runGatedFeedPrune(db, config, accepted);
      afterReadRequests = Math.max(afterReadRequests, requests.used - requestsBefore);
    }
    acceptedMutations += accepted.length;

    // Read again, from the saved position? Only when all of this holds:
    // - Everything read was saved. Otherwise time or requests ran out.
    if (stopped) {
      stopReason = stopped;
      break;
    }
    // - The read was cut for its size, so more is waiting. One that ended at the
    //   live edge, in silence or because the source closed is not followed up.
    if (!CUT_FOR_SIZE.has(stats.stopReason)) break;
    // - The position moved, to a place the next read starts at. After events
    //   without a witnessed time it starts at the last proof again.
    if (saved === committed || drained.position?.unproven) break;
    // - No limit the caller set is used up.
    left.maxCandidates -= stats.retainedCandidates;
    left.maxIdentityUpdates -= stats.retainedIdentityUpdates;
    left.maxAccountUpdates -= drained.accountUpdates.length;
    left.maxActorLookups -= stats.actorLookups;
    left.maxSerializedBytes -= stats.serializedCandidateBytes;
    if (Object.values(left).some((value) => value <= 0)) break;
    // - There is time to read and to save a part, and there are requests for
    //   the connection and a part.
    if (Date.now() >= readDeadline) {
      stopReason = "drain-time";
      break;
    }
    if (Date.now() + lastPartMs >= saveDeadline) {
      stopReason = "save-time";
      break;
    }
    // What it brings is not known yet. A part like the last, and at least a
    // record by a new author. With the connection, and reading the position back.
    const nextMayCost = Math.max(lastPartRequests, partMayCost(1));
    if (requests.used + REQUESTS_PER_CONNECTION + 1 + nextMayCost + afterReadRequests > requests.max) {
      stopReason = "requests";
      break;
    }
    position = await getLivePosition(db, services);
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
    // The limits the caller set for the cycle; null where there is none.
    max_candidates: explicit.maxCandidates ?? null,
    max_identity_updates: explicit.maxIdentityUpdates ?? null,
    max_account_updates: explicit.maxAccountUpdates ?? null,
    actor_lookups: total.actorLookups,
    max_actor_lookups: explicit.maxActorLookups ?? null,
    max_serialized_bytes: explicit.maxSerializedBytes ?? null,
    max_drain_ms: maxDrainMs,
    reads,
    requests: requests.used,
    max_requests: requests.max,
    starting_cursor: startingCursor,
    last_accounted_cursor: lastAccountedCursor,
    safe_ending_cursor: saved,
    stop_reason: stopReason,
    candidates_deferred: total.retainedCandidates - savedCandidates,
    database_sub_batches_committed: databaseSubBatchesCommitted,
    projected_mutations_accepted: acceptedMutations,
    identity_updates_attempted: savedIdentityUpdates,
    identity_lookups: lookups.made,
    identity_lookups_skipped: lookups.skipped,
    identity_refresh_failures: identityRefreshFailures + lookups.failed,
    constellation_inserted: constellationInserted,
    constellation_failures: constellationFailures,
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
