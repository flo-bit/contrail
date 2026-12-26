import { isDid, parseCanonicalResourceUri } from "@atcute/lexicons/syntax";
import type { ProjectionCheckpoint } from "./db/projections";
import { MODERATION_ACTION_NSID, parseModerationAction, type AccountUpdate } from "./moderation";
import type {
  ContrailConfig,
  Database,
  IngestEvent,
  Logger,
  MutationSource,
  Statement,
} from "./types";
import {
  getNestedValue,
  resolveCollectionKey,
  collectionAcquisition,
  repositoryAllowed,
  nsidForShortName,
} from "./types";
import {
  isProjectionConflictError,
  lookupKnownActorDids,
  lookupRecordVersions,
  projectEvents,
  selectAuthoritativeMutations,
  selectMutationWinners,
  type ExistingRecordInfo,
  type RecordVersionInfo,
} from "./db/records";
import {
  addIngestDiagnosticCounts,
  ingestDiagnosticsStatement,
  type IngestDiagnosticCounts,
} from "./diagnostics";
import {
  excludesByPds,
  findExcludedRepositories,
  repositoryExcludedByDid,
  type ExclusionLookupOptions,
} from "./exclusion";
import {
  validateCanonicalRecord,
  type RecordValidationFailure,
} from "./validation";

export interface RecordEventInput {
  uri?: string;
  did: string;
  collection: string;
  rkey: string;
  operation: "create" | "update" | "delete";
  cid?: string | null;
  value?: unknown;
  /** Record/application time used by query ordering. */
  timeUs: number;
  indexedAt?: number;
  /** Source ordering metadata. Defaults to a local observation. */
  source?: Partial<MutationSource> & Pick<MutationSource, "id">;
}

/** Normalize a source record into Contrail's canonical mutation shape. */
export function createIngestEvent(input: RecordEventInput): IngestEvent {
  const deleted = input.operation === "delete";
  const serialized = deleted ? null : JSON.stringify(input.value);
  const indexedAt = input.indexedAt ?? Date.now() * 1000;
  return {
    uri:
      input.uri ??
      `at://${input.did}/${input.collection}/${input.rkey}`,
    did: input.did,
    collection: input.collection,
    rkey: input.rkey,
    operation: input.operation,
    cid: deleted ? null : (input.cid ?? null),
    record: serialized ?? null,
    time_us: input.timeUs,
    indexed_at: indexedAt,
    source: {
      id: input.source?.id ?? "local",
      ...(input.source?.epoch === undefined
        ? {}
        : { epoch: input.source.epoch }),
      // Preserve pre-0.13.1 ordering for callers that do not yet provide a
      // separate source clock; adapters always pass source.time_us explicitly.
      time_us: input.source?.time_us ?? input.timeUs,
      revision: input.source?.revision ?? null,
      cursor: input.source?.cursor ?? null,
    },
  };
}

const DEFAULT_TIME_FIELD = "createdAt";

/**
 * Parse a record's configured application time independently of source order.
 * Missing, invalid, and future values fall back to the source observation time.
 */
export function recordTimeUs(
  record: unknown,
  collection: string,
  config: ContrailConfig,
  fallbackUs: number,
): number {
  const short = resolveCollectionKey(config, collection);
  const collectionConfig = short ? config.collections[short] : undefined;
  const field = collectionConfig?.timeField ?? DEFAULT_TIME_FIELD;
  if (field === false) return fallbackUs;
  const raw =
    record && typeof record === "object"
      ? (record as Record<string, unknown>)[field]
      : undefined;
  if (typeof raw !== "string") return fallbackUs;
  const milliseconds = Date.parse(raw);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return fallbackUs;
  const microseconds = milliseconds * 1000;
  return microseconds > fallbackUs ? fallbackUs : microseconds;
}

export interface IngestProjection {
  selectCurrent(
    db: Database,
    events: IngestEvent[],
  ): Promise<{ applied: IngestEvent[]; superseded: number }>;
  project(
    db: Database,
    events: IngestEvent[],
    config: ContrailConfig,
    options: IngestRecordsOptions & { sourceOrderingChecked: true },
  ): Promise<{ applied: IngestEvent[]; superseded: number }>;
}

export interface IngestWarningSamples {
  /** Fixed maximum number of warning strings retained by the caller. */
  maxSamples: number;
  samples: string[];
  omitted: number;
}

export interface IngestRecordsOptions {
  skipReplayDetection?: boolean;
  /** Skip FTS and relation-count maintenance for a bulk load that will rebuild
   * both projections once canonical records are durable. */
  skipDerivedProjections?: boolean;
  /** Pre-fetched rows, used by immediate synchronization. */
  existing?: Map<string, ExistingRecordInfo>;
  /** Known actors used to filter dependent records without another DB read. */
  knownDids?: ReadonlySet<string>;
  /** Known actors confirmed so far, when the caller does not hold the complete
   * set. Actors this batch depends on are looked up and added before
   * filtering. Ignored when `knownDids` is given. */
  knownActorCache?: Set<string>;
  /** Statements committed after projection in the same database batch. */
  trailingStatements?: Statement[];
  /** @internal Further statements for the same batch, from what it admits:
   * the accepted events and the actors they make known. Called once for every
   * attempt of the projection, so it must only build statements. */
  admittedStatements?: (accepted: IngestEvent[], discoveredDids: string[]) => Statement[];
  /** Private extensions own their version state and must never touch public tables. */
  projection?: IngestProjection;
  skipDiagnostics?: boolean;
  /** The source response is a current authoritative snapshot, so it supersedes
   * durable observations whatever their source order. */
  authoritativeSourceObservation?: boolean;
  /** When the request behind an `authoritativeSourceObservation` was sent
   * (local clock, microseconds). The response supersedes every version this
   * index received before that moment, whatever its source time. The one
   * exception is a commit from the ordered live source received since then
   * (`indexed_at`, also a local clock): it may be newer than the response,
   * and the source that delivered it also delivers whatever follows, so it
   * is kept. Every other observation is still superseded. */
  sourceRequestedAtUs?: number;
  /** @internal Fast path strictly for fresh unpublished single-writer bulk
   * loads (such as Alluvium export bootstrap) whose URIs are unique and not
   * already present in the database. Skips pre-insert version/record SELECTs
   * and per-URI optimistic projection-guard statements so each batch commits
   * in one database round-trip. */
  freshBulkLoad?: boolean;
  /** @internal Aggregate private diagnostics for one bulk run. The caller
   * flushes this bounded object once after concurrent page processing. */
  aggregateDiagnostics?: IngestDiagnosticCounts;
  /** Collect bounded warning details instead of logging per-record lines. */
  warningSamples?: IngestWarningSamples;
  /** Deadline, lookup budget and retry policy for `excludeRepos.pds` lookups. */
  exclusionLookup?: ExclusionLookupOptions;
}

export interface IngestDropCounts {
  unknownCollection: number;
  invalidRecord: number;
  lexiconValidation: number;
  cidMismatch: number;
  cidEncoding: number;
  missingCid: number;
  recordFilter: number;
  /** Author excluded by `excludeRepos`. */
  excludedRepository: number;
  unknownActor: number;
  unknownSubject: number;
  /** Duplicate or stale mutations rejected by durable source ordering. */
  superseded: number;
}

export interface IngestRecordsResult {
  accepted: IngestEvent[];
  dropped: IngestDropCounts;
  /** Discoverable actors admitted by this batch but absent from knownDids. */
  discoveredDids: string[];
}

function emitIngestWarning(
  logger: Pick<Logger, "warn">,
  samples: IngestWarningSamples | undefined,
  message: string,
): void {
  if (!samples) {
    logger.warn(message);
    return;
  }
  if (samples.samples.length >= samples.maxSamples) {
    samples.omitted++;
    return;
  }
  samples.samples.push(message.slice(0, 320));
}

/** The record key of `uri` when it names a record in `did`'s own
 * `collection`, else null. A PDS listing must not speak for another repo. */
export function ownRecordKey(uri: unknown, did: string, collection: string): string | null {
  if (typeof uri !== "string") return null;
  try {
    const parsed = parseCanonicalResourceUri(uri);
    if (parsed.repo !== did || parsed.collection !== collection) return null;
    if (uri !== `at://${did}/${collection}/${parsed.rkey}`) return null;
    return parsed.rkey;
  } catch {
    return null;
  }
}

/** Whether `event.uri` names the event's own record: its DID, collection
 * (as NSID or as given) and record key. Isolated projections use their own URI
 * scheme and prefix, so only the `<did>/<collection>/<rkey>` suffix is fixed. */
function ownRecordUri(event: IngestEvent, nsid: string | undefined, isolated: boolean): boolean {
  for (const collection of new Set([event.collection, nsid ?? event.collection])) {
    const path = `${event.did}/${collection}/${event.rkey}`;
    if (isolated ? event.uri.endsWith(`/${path}`) : event.uri === `at://${path}`) return true;
  }
  return false;
}

/**
 * The single admission and projection path for records from every source.
 *
 * Jetstream, persistent subscriptions, PDS backfill, and immediate
 * synchronization all produce the same IngestEvent shape and enter here.
 * Source connection and checkpoint handling remain outside this function.
 */
export async function ingestRecords(
  db: Database,
  events: IngestEvent[],
  config: ContrailConfig,
  options: IngestRecordsOptions = {},
): Promise<IngestRecordsResult> {
  return processRecords(db, events, config, options);
}

/** Internal to a single scheduled read. Looking ahead for an account whose
 * first record is in a later batch must not call application filters twice. */
interface ReadChecks {
  validation: Map<IngestEvent, RecordValidationFailure | null>;
  filters: Map<IngestEvent, boolean>;
  /** Durable hits belong to this read, even if an earlier batch removes
   * their last row. Proposed discoveries belong only to the preview. */
  confirmed?: Set<string>;
}

/** Account SQL already sees same-batch puts. Before bypassing its existence
 * check for a later batch, test that actor's candidates and any discovery
 * their subject depends on. Keep provisional discoveries out of the writer. */
export async function checkArrivals(
  db: Database,
  config: ContrailConfig,
  chunks: { events: IngestEvent[]; accountUpdates: AccountUpdate[] }[],
  options: Pick<IngestRecordsOptions, "knownActorCache" | "warningSamples" | "exclusionLookup">,
): Promise<ReadChecks | undefined> {
  const pending = new Set<string>();
  const relevant = new Set<string>();
  for (const chunk of chunks) {
    for (const update of chunk.accountUpdates) {
      if (update.arriving) pending.add(update.did);
    }
    // Even a put in the account's own chunk may rely on a subject whose
    // last post an earlier chunk will remove. Confirm it before any writes.
    if (chunk === chunks[0] || !pending.size) continue;
    for (const event of chunk.events) {
      if (!pending.has(event.did) || event.operation === "delete") continue;
      relevant.add(event.did);
      const key = resolveCollectionKey(config, event.collection);
      const field = key && config.collections[key]?.subjectField;
      const record = field && parseRecord(event.record);
      const subject = field && record && getNestedValue(record, field);
      if (typeof subject === "string" && isDid(subject)) relevant.add(subject);
    }
  }
  if (!pending.size) return;
  const checks: ReadChecks = { validation: new Map(), filters: new Map(), confirmed: options.knownActorCache };
  const knownActorCache = options.knownActorCache && new Set(options.knownActorCache);
  const lastPut = new Map<string, number>();
  const preview = new Map<string, IngestEvent>();
  for (const [index, chunk] of chunks.entries()) {
    const candidates = chunk.events.filter((event) => relevant.has(event.did));
    if (!candidates.length) continue;
    const result = await processRecords(db, candidates, config, { ...options, knownActorCache }, checks, preview);
    for (const did of result.discoveredDids) knownActorCache?.add(did);
    for (const event of result.accepted) {
      if (event.operation !== "delete" && event.collection !== MODERATION_ACTION_NSID) lastPut.set(event.did, index);
    }
  }
  for (const [index, chunk] of chunks.entries()) {
    for (const update of chunk.accountUpdates) {
      if (update.arriving && (lastPut.get(update.did) ?? -1) <= index) delete update.arriving;
    }
  }
  return checks;
}

/** The preview stops at admission. It never writes a record, identity,
 * lifecycle, diagnostics or checkpoint. Exclusion lookups share the normal
 * budget and host cache. The writer still checks winners against live state. */
export async function processRecords(
  db: Database,
  events: IngestEvent[],
  config: ContrailConfig,
  options: IngestRecordsOptions & { checkpoint?: ProjectionCheckpoint },
  checks?: ReadChecks,
  preview?: Map<string, IngestEvent>,
): Promise<IngestRecordsResult> {
  let accepted: IngestEvent[] = [];
  const policyExcluded = new Set<IngestEvent>();
  const dropped: IngestDropCounts = {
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
  const logger = config.logger ?? console;
  let candidates: Array<{
    event: IngestEvent;
    shortName: string;
    record: Record<string, unknown> | null;
  }> = [];

  for (const event of events) {
    const shortName = resolveCollectionKey(config, event.collection);
    if (!shortName) {
      dropped.unknownCollection++;
      emitIngestWarning(
        logger,
        options.warningSamples,
        `[ingest] drop unknown collection: ${event.operation} ${event.uri} collection=${event.collection}`,
      );
      continue;
    }
    if (!repositoryAllowed(config, event.collection, event.did)) {
      dropped.unknownActor++;
      continue;
    }
    // Isolated projections own their admission; `excludeRepos` is not theirs.
    if (!options.projection && repositoryExcludedByDid(config, event.did)) {
      dropped.excludedRepository++;
      continue;
    }
    // A record is only ever stored under its own repository's URI. Sources
    // that echo a URI back (PDS listRecords, exports) must not be able to
    // write rows for another DID, collection or record key. Isolated
    // projections use their own URI scheme but keep the same suffix.
    if (!ownRecordUri(event, nsidForShortName(config, shortName), options.projection !== undefined)) {
      dropped.invalidRecord++;
      emitIngestWarning(
        logger,
        options.warningSamples,
        `[ingest] drop record with foreign URI: ${event.uri} did=${event.did} collection=${event.collection} rkey=${event.rkey}`,
      );
      continue;
    }
    if (event.collection === MODERATION_ACTION_NSID && !config.moderation?.moderators.includes(event.did)) {
      dropped.unknownActor++;
      continue;
    }
    const record =
      event.operation === "delete" ? null : parseRecord(event.record);
    if (event.collection === MODERATION_ACTION_NSID && event.operation !== "delete" && !parseModerationAction(record)) {
      // An action edited into an invalid record no longer exists as an action:
      // retract it rather than leaving the previous version in force.
      dropped.invalidRecord++;
      candidates.push({
        event: { ...event, operation: "delete", cid: null, record: null },
        shortName,
        record: null,
      });
      continue;
    }
    if (event.operation !== "delete" && !record) {
      dropped.invalidRecord++;
      emitIngestWarning(
        logger,
        options.warningSamples,
        `[ingest] drop invalid record: ${event.uri}`,
      );
      continue;
    }
    candidates.push({ event, shortName, record });
  }

  // A backfill page contains one collection. With a caller-supplied
  // complete actor set, reject out-of-scope rows before Lexicon/CID work.
  // Live batches always take the same path, even in a narrowed preview.
  const hasDiscoverableMutation = options.knownDids && candidates.some(({ event, shortName }) => {
    const collection = config.collections[shortName];
    return event.operation !== "delete" && collection && collectionAcquisition(collection).mode === "discover";
  });
  const cache = options.knownDids ? undefined : options.knownActorCache;
  const knownDids = options.knownDids ?? cache;
  // Live admission confirms missing actors after the version read, when
  // the evidence behind a peer's winning version is visible. Only PDS
  // policy needs actor scope earlier to decide which hosts to resolve.
  const earlyLookup = excludesByPds(config);
  const confirmed = preview && checks?.confirmed;
  if (cache && earlyLookup) await cacheKnownActors(db, config, candidates, cache, confirmed);
  if (knownDids && !cache && !hasDiscoverableMutation) {
    candidates = candidates.filter(({ event, shortName, record }) => {
      if (event.operation === "delete" || event.collection === MODERATION_ACTION_NSID) return true;
      const collection = config.collections[shortName];
      if (!collection || collectionAcquisition(collection).mode !== "known") return true;
      if (!knownDids.has(event.did)) {
        dropped.unknownActor++;
        return false;
      }
      if (!collection.subjectField) return true;
      const subject = record
        ? getNestedValue(record, collection.subjectField)
        : undefined;
      if (typeof subject !== "string" || !isDid(subject)) {
        dropped.unknownSubject++;
        return false;
      }
      if (!knownDids.has(subject)) {
        dropped.unknownSubject++;
        return false;
      }
      return true;
    });
  }

  // CID hashing is asynchronous. Validate a bounded ingest batch in parallel,
  // while preserving source order when applying admission decisions below.
  const validationFailures = await Promise.all(
    candidates.map(({ event, record }) =>
      checks?.validation.has(event) ? checks.validation.get(event)! :
        record ? validateCanonicalRecord(config, event, record) : null,
    ),
  );

  const quietExclusions = new Set<IngestEvent>();
  for (let index = 0; index < candidates.length; index++) {
    const { event, shortName, record } = candidates[index];
    const failure = validationFailures[index];
    if (preview) checks!.validation.set(event, failure ?? null);
    if (failure) {
      incrementValidationDrop(dropped, failure);
      continue;
    }

    const collection = config.collections[shortName];
    const filter = collection?.recordFilter;
    if (record && filter) {
      let keep = checks?.filters.get(event);
      if (keep === undefined) {
        try {
          keep = filter(record);
        } catch (error) {
          emitIngestWarning(
            logger,
            options.warningSamples,
            `[ingest] recordFilter threw for ${event.uri}: ${error}`,
          );
          keep = false;
        }
        if (preview) checks!.filters.set(event, keep);
      }
      if (!keep) {
        dropped.recordFilter++;
        const exclusion = asProjectionDelete(event);
        accepted.push(exclusion);
        policyExcluded.add(exclusion);
        if (collection.recordFilterTombstones === false && !options.projection) {
          quietExclusions.add(exclusion);
        }
        continue;
      }
    }
    accepted.push(event);
  }

  // The PDS rule runs last, so only authors with something to store cost a
  // lookup. Records the filter already rejected without a row are left alone,
  // and deletes and dependent records from actors this index does not know
  // (network-wide profile or follow traffic) are decided from saved state only.
  if (excludesByPds(config) && !options.projection) {
    const authors = new Set<string>();
    const lookup = new Set<string>();
    for (const event of accepted) {
      // Moderators are trusted by DID; a PDS rule never drops their actions.
      if (quietExclusions.has(event) || event.collection === MODERATION_ACTION_NSID) continue;
      authors.add(event.did);
      if (lookup.has(event.did)) continue;
      if (!knownDids || knownDids.has(event.did)) {
        lookup.add(event.did);
        continue;
      }
      // A source delete from an actor this index does not know removes
      // nothing; it is decided from saved state, not looked up.
      if (event.operation === "delete" && !policyExcluded.has(event)) continue;
      const shortName = resolveCollectionKey(config, event.collection);
      const collection = shortName ? config.collections[shortName] : undefined;
      if (collection && collectionAcquisition(collection).mode !== "known") lookup.add(event.did);
    }
    // An author whose PDS cannot be resolved is admitted: live sources do not
    // redeliver, so dropping on a lookup outage would lose records for good.
    const { excluded, unresolved } = await findExcludedRepositories(db, config, authors, {
      ...options.exclusionLookup,
      lookup,
    });
    let undecided = 0;
    for (const did of unresolved) if (lookup.has(did)) undecided++;
    if (undecided > 0) {
      emitIngestWarning(
        logger,
        options.warningSamples,
        `[ingest] excludeRepos: admitted ${undecided} author(s) whose PDS could not be resolved`,
      );
    }
    if (excluded.size > 0) {
      accepted = accepted.filter((event) => {
        if (!excluded.has(event.did) || event.collection === MODERATION_ACTION_NSID) return true;
        if (!policyExcluded.has(event)) dropped.excludedRepository++;
        return false;
      });
    }
  }

  const validationDropTotal =
    dropped.lexiconValidation +
    dropped.cidMismatch +
    dropped.cidEncoding +
    dropped.missingCid;
  if (validationDropTotal > 0 && !options.aggregateDiagnostics) {
    emitIngestWarning(
      logger,
      options.warningSamples,
      `[ingest] dropped ${validationDropTotal} record(s) during validation ` +
        `(lexicon=${dropped.lexiconValidation}, cid_mismatch=${dropped.cidMismatch}, ` +
        `cid_encoding=${dropped.cidEncoding}, missing_cid=${dropped.missingCid})`,
    );
  }

  // Winner reads occur before db.batch on D1, so each projection carries the
  // exact predecessor tokens it observed. A concurrent projector changes a
  // token, the named transaction guard rolls everything back, and this loop
  // repeats selection plus derived-state reads from fresh durable state.
  const retryBase = {
    unknownActor: dropped.unknownActor,
    unknownSubject: dropped.unknownSubject,
    superseded: dropped.superseded,
  };
  const maximumAttempts = 5;
  for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
    const attemptDropped: IngestDropCounts = {
      ...dropped,
      unknownActor: retryBase.unknownActor,
      unknownSubject: retryBase.unknownSubject,
      superseded: retryBase.superseded,
    };
    const freshBulk = options.freshBulkLoad === true && !options.projection;
    const predecessors =
      options.projection || freshBulk
        ? new Map()
        : await lookupRecordVersions(
          db,
          (preview ? accepted.filter((event) => !preview.has(event.uri)) : accepted).map((event) => event.uri),
        );
    // A quiet policy rejection only retracts an existing version or a
    // competing mutation. Recheck if scope removes that competitor below.
    const withRetractions = (events: IngestEvent[]) => {
      if (!quietExclusions.size) return events;
      const ordinary = new Set(events.filter((event) => !policyExcluded.has(event)).map((event) => event.uri));
      return events.filter((event) => !quietExclusions.has(event) ||
        ordinary.has(event.uri) || preview?.has(event.uri) || predecessors.has(event.uri));
    };
    const projectable = withRetractions(accepted);
    const requestedAtUs =
      options.authoritativeSourceObservation && !freshBulk && !options.projection
        ? options.sourceRequestedAtUs
        : undefined;
    const current =
      requestedAtUs === undefined
        ? projectable
        : projectable.filter(
            (event) =>
              !liveCommitReceivedSince(
                predecessors.get(event.uri),
                requestedAtUs,
                config.orderedSource?.source ?? "jetstream",
              ),
          );
    attemptDropped.superseded += projectable.length - current.length;
    const select = (events: IngestEvent[]) => options.authoritativeSourceObservation || freshBulk
      ? selectAuthoritativeMutations(events)
      : selectMutationWinners(events, predecessors, preview);
    // Discoverable URIs never depend on subject/actor admission. Their
    // winners establish scope even when a dependent record came first.
    const initial = options.projection && !options.authoritativeSourceObservation
      ? await options.projection.selectCurrent(db, projectable)
      : select(current);

    // Confirm missing actors before dependent admission on *each* attempt,
    // including a successful superseded replay after a projection conflict.
    if (cache && (!earlyLookup || initial.superseded)) {
      await cacheKnownActors(db, config, candidates, cache, confirmed);
    }

    const effectiveKnownDids = knownDids ? new Set(knownDids) : undefined;
    const discoveredDids: string[] = [];
    if (effectiveKnownDids) {
      for (const event of initial.applied) {
        if (event.operation === "delete") continue;
        const shortName = resolveCollectionKey(config, event.collection);
        const collection = shortName ? config.collections[shortName] : undefined;
        if (!collection || collectionAcquisition(collection).mode !== "discover" || effectiveKnownDids.has(event.did)) {
          continue;
        }
        effectiveKnownDids.add(event.did);
        discoveredDids.push(event.did);
      }
    }

    // A dependent put outside scope cannot suppress a valid delete or
    // another eligible version of the same URI. Check all candidates in a
    // scoped batch, regardless of unrelated discoverable traffic.
    const scoped = effectiveKnownDids && !options.projection;
    const toCheck = scoped ? current : initial.applied;
    const actorFiltered: IngestEvent[] = [];
    for (const event of toCheck) {
      if (event.operation === "delete" || event.collection === MODERATION_ACTION_NSID || !effectiveKnownDids) {
        actorFiltered.push(event);
        continue;
      }
      const shortName = resolveCollectionKey(config, event.collection);
      const collection = shortName ? config.collections[shortName] : undefined;
      if (!collection || collectionAcquisition(collection).mode !== "known" || effectiveKnownDids.has(event.did)) {
        actorFiltered.push(event);
        continue;
      }
      attemptDropped.unknownActor++;
    }

    if (options.projection && projectionRequiresPublicSubjects(config)) {
      throw new TypeError("Isolated projections cannot use public subject admission");
    }
    const eligible = await filterUnknownSubjects(db, config, actorFiltered, effectiveKnownDids, attemptDropped);
    // Reuse the initial selection when scope removed nothing. Otherwise
    // run the same in-memory comparison against the same predecessors.
    const ordered = eligible.length === toCheck.length ? initial
      : scoped ? select(withRetractions(eligible)) : { applied: eligible, superseded: initial.superseded };
    attemptDropped.superseded += ordered.superseded;
    const projectionExclusions = ordered.applied.filter((event) => policyExcluded.has(event));
    const subjectFiltered = ordered.applied.filter((event) => !policyExcluded.has(event));
    const projectionEvents = [...subjectFiltered, ...projectionExclusions];
    if (preview) {
      // Carry exactly what this chunk would project, including policy
      // tombstones. The real writer always rereads and guards predecessors.
      for (const event of projectionEvents) preview.set(event.uri, event);
      return { accepted: subjectFiltered, dropped: attemptDropped, discoveredDids };
    }
    const diagnosticCounts: IngestDiagnosticCounts = {
      unknown_collection: attemptDropped.unknownCollection,
      invalid_json: attemptDropped.invalidRecord,
      lexicon_validation: attemptDropped.lexiconValidation,
      cid_mismatch: attemptDropped.cidMismatch,
      cid_encoding: attemptDropped.cidEncoding,
      missing_cid: attemptDropped.missingCid,
      record_filter: attemptDropped.recordFilter,
      excluded_repository: attemptDropped.excludedRepository,
      unknown_actor: attemptDropped.unknownActor,
      unknown_subject: attemptDropped.unknownSubject,
      superseded: attemptDropped.superseded,
    };
    const diagnostics =
      options.projection || options.skipDiagnostics || options.aggregateDiagnostics
        ? null
        : ingestDiagnosticsStatement(db, diagnosticCounts);
    const trailingStatements = [
      ...(diagnostics ? [diagnostics] : []),
      ...(options.admittedStatements?.(subjectFiltered, discoveredDids) ?? []),
      ...(options.trailingStatements ?? []),
    ];

    try {
      if (projectionEvents.length > 0) {
        const project = options.projection
          ? options.projection.project.bind(options.projection)
          : projectEvents;
        await project(db, projectionEvents, config, {
          ...options,
          // A pre-fetched visible-row map is not safe after a conflict; the
          // projector deliberately reloads it under this predecessor attempt.
          existing: undefined,
          trailingStatements,
          sourceOrderingChecked: true,
          predecessors,
        });
      } else {
        if (options.checkpoint) trailingStatements.push(...options.checkpoint());
        if (trailingStatements.length) await db.batch(trailingStatements);
      }
    } catch (error) {
      if (isProjectionConflictError(error) && attempt < maximumAttempts) {
        continue;
      }
      throw error;
    }

    Object.assign(dropped, attemptDropped);
    // Aggregate only after the canonical projection/checkpoint transaction
    // succeeds, so a rolled-back attempt cannot inflate private diagnostics.
    if (options.aggregateDiagnostics) {
      addIngestDiagnosticCounts(options.aggregateDiagnostics, diagnosticCounts);
    }
    return { accepted: subjectFiltered, dropped, discoveredDids };
  }

  throw new Error("Projection conflict retry limit exhausted");
}

/** Whether `version` is a commit the ordered live source delivered at or
 * after `requestedAtUs`. `indexed_at` is set when an event is received, before
 * it is buffered, so a version received before the request was sent describes
 * a commit made before the source read its answer. Both values are local
 * clocks and no source clock is compared; they are the same clock unless the
 * writers run on different hosts. A tie counts as received since: the clock
 * has millisecond resolution and keeping the commit is the recoverable
 * outcome. Other sources (another PDS read, a backlink) are not kept: they
 * carry no order relative to this response and nothing redelivers them. */
function liveCommitReceivedSince(
  version: RecordVersionInfo | undefined,
  requestedAtUs: number,
  liveSourceId: string,
): boolean {
  return (
    version !== undefined &&
    version.source_id === liveSourceId &&
    Number(version.indexed_at) >= requestedAtUs
  );
}

function incrementValidationDrop(
  dropped: IngestDropCounts,
  failure: RecordValidationFailure,
): void {
  if (failure === "lexicon_validation") dropped.lexiconValidation++;
  else if (failure === "cid_mismatch") dropped.cidMismatch++;
  else if (failure === "cid_encoding") dropped.cidEncoding++;
  else dropped.missingCid++;
}

function asProjectionDelete(event: IngestEvent): IngestEvent {
  return {
    ...event,
    operation: "delete",
    // Policy exclusions retain the authoritative source CID in the tombstone.
    // True source deletes still enter with a null CID.
    cid: event.cid,
    record: null,
  };
}

function projectionRequiresPublicSubjects(config: ContrailConfig): boolean {
  return Object.values(config.collections).some(
    (collection) => !!collection.subjectField,
  );
}

async function filterUnknownSubjects(
  db: Database,
  config: ContrailConfig,
  events: IngestEvent[],
  knownDids: ReadonlySet<string> | undefined,
  dropped: IngestDropCounts,
): Promise<IngestEvent[]> {
  const subjectsByEvent = new Map<IngestEvent, string>();
  const subjects = new Set<string>();

  for (const event of events) {
    if (event.operation === "delete") continue;
    const shortName = resolveCollectionKey(config, event.collection);
    const collection = shortName ? config.collections[shortName] : undefined;
    const subjectField =
      collection && collectionAcquisition(collection).mode === "known" ? collection.subjectField : undefined;
    if (!subjectField) continue;

    const record = parseRecord(event.record);
    const subject = record ? getNestedValue(record, subjectField) : undefined;
    if (typeof subject !== "string" || !isDid(subject)) {
      dropped.unknownSubject++;
      subjectsByEvent.set(event, "");
      continue;
    }
    subjectsByEvent.set(event, subject);
    subjects.add(subject);
  }

  if (subjectsByEvent.size === 0) return events;

  const known = knownDids ?? await loadKnownDids(db, subjects);
  const accepted: IngestEvent[] = [];
  for (const event of events) {
    const subject = subjectsByEvent.get(event);
    if (subject === undefined || (subject !== "" && known.has(subject))) {
      accepted.push(event);
      continue;
    }
    if (subject !== "") dropped.unknownSubject++;
  }
  return accepted;
}

/** Confirm the actors one batch depends on: authors of dependent records,
 * their subjects, and authors of discoverable records (so an actor already in
 * the index is not reported as newly discovered). */
async function cacheKnownActors(
  db: Database,
  config: ContrailConfig,
  candidates: Array<{
    event: IngestEvent;
    shortName: string;
    record: Record<string, unknown> | null;
  }>,
  cache: Set<string>,
  confirmed?: Set<string>,
): Promise<void> {
  const missing = new Set<string>();
  for (const { event, shortName, record } of candidates) {
    if (event.operation === "delete" || event.collection === MODERATION_ACTION_NSID) continue;
    const collection = config.collections[shortName];
    if (!collection) continue;
    const mode = collectionAcquisition(collection).mode;
    if (mode !== "known" && mode !== "discover") continue;
    if (!cache.has(event.did)) missing.add(event.did);
    if (mode !== "known" || !collection.subjectField || !record) continue;
    const subject = getNestedValue(record, collection.subjectField);
    if (typeof subject === "string" && isDid(subject) && !cache.has(subject)) {
      missing.add(subject);
    }
  }
  if (missing.size === 0) return;
  for (const did of await lookupKnownActorDids(db, config, missing)) {
    cache.add(did);
    confirmed?.add(did);
  }
}

async function loadKnownDids(
  db: Database,
  dids: Set<string>,
): Promise<Set<string>> {
  const known = new Set<string>();
  const list = [...dids];
  for (let index = 0; index < list.length; index += 100) {
    const chunk = list.slice(index, index + 100);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await db
      .prepare(`SELECT did FROM identities WHERE did IN (${placeholders})`)
      .bind(...chunk)
      .all<{ did: string }>();
    for (const row of rows.results ?? []) known.add(row.did);
  }
  return known;
}

function parseRecord(value: string | null): Record<string, unknown> | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
