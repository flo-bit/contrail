import { parse as parseTid } from "@atcute/tid";
import {
  jetstreamDatetimeToMicroseconds,
  type JetstreamLiveEvent,
} from "./jetstream-live";
import type {
  ContrailConfig,
  Database,
  IngestEvent,
  Statement,
} from "./types";
import {
  assertJetstreamServiceCompatibility,
  assertServingSourceCompatibility,
  initSchema,
  saveJetstreamCursorStatement,
  namespacedEpoch,
  saveJetstreamServiceStatement,
  saveOrderedSourcePositionStatement,
  type CursorFence,
  type WitnessedPosition,
} from "./db";
import { createIngestEvent, recordTimeUs } from "./ingest";
import { applyIdentityEventStatement } from "./identity";
import type { AccountUpdate } from "./moderation";

type JetstreamCommitEvent = Extract<JetstreamLiveEvent, { kind: "commit" }>;

/** Ensure schema and source compatibility before live Jetstream ingestion. */
export async function prepareLiveIngestSession(
  db: Database,
  config: ContrailConfig,
  services: string[],
  state: { schemaInitialized: boolean },
): Promise<void> {
  if (!state.schemaInitialized) {
    await initSchema(db, config);
    state.schemaInitialized = true;
  }
  await assertServingSourceCompatibility(db, config.orderedSource);
  await assertJetstreamServiceCompatibility(db, services);
}

/** Keep only the newest account lifecycle update per actor by cursor.
 * Returns true if the map was updated. */
export function upsertAccountUpdate(
  map: Map<string, AccountUpdate>,
  update: AccountUpdate,
): boolean {
  const prior = map.get(update.did);
  if (prior && prior.cursor >= update.cursor) return false;
  map.delete(update.did);
  map.set(update.did, update);
  return true;
}

/** Normalize one live Jetstream v2 commit event into Contrail's canonical
 * `IngestEvent` shape. Shared by scheduled (`jetstream.ts`) and long-lived
 * (`persistent.ts`) ingestion loops. */
export function commitToIngestEvent(
  event: JetstreamCommitEvent,
  config: ContrailConfig,
  sourceId: string,
  sourceEpoch: string | null,
): IngestEvent {
  const { commit } = event;
  return createIngestEvent({
    did: event.did,
    timeUs:
      commit.operation === "delete"
        ? event.time_us
        : recordTimeUs(commit.record, commit.collection, config, event.time_us),
    collection: commit.collection,
    operation: commit.operation,
    rkey: commit.rkey,
    cid: commit.operation === "delete" ? null : commit.cid,
    value: commit.operation === "delete" ? undefined : commit.record,
    source: {
      id: sourceId,
      ...(sourceEpoch === null ? {} : { epoch: sourceEpoch }),
      time_us: event.time_us,
      revision: commit.rev,
      cursor: String(event.seq),
    },
  });
}

/** Recent upstream times the portable position is taken from. */
const UPSTREAM_SAMPLES = 15;
/** Services keep about 36 hours, so an older time is an old commit sent again,
 * not lag anyone could recover from. */
const MAX_UPSTREAM_AGE_US = 36 * 60 * 60 * 1_000_000;

/** When the event happened according to its origin: the commit's revision, or
 * the time the relay sent with an identity or account event. */
export function upstreamTimeUs(event: JetstreamLiveEvent): number | null {
  try {
    if (event.kind === "commit") return parseTid(event.commit.rev).timestamp;
    const time =
      event.kind === "identity"
        ? event.identity.time
        : event.kind === "account"
          ? event.account.time
          : event.sync.time;
    return time === undefined ? null : jetstreamDatetimeToMicroseconds(time);
  } catch {
    return null;
  }
}

const MAX_ORIGIN_AHEAD_US = 5 * 60 * 1_000_000;

/** Account events have no revision, so across epochs only time orders them.
 * Two services stamp the same event by different clocks; the time it carries
 * from its origin is the same on both. An origin far ahead of the service is
 * not believed, or it would block later events. */
export function accountTimeUs(event: JetstreamLiveEvent): number {
  const originUs = upstreamTimeUs(event);
  return originUs !== null && originUs <= event.time_us + MAX_ORIGIN_AHEAD_US
    ? originUs
    : event.time_us;
}

/** Follows the witnessed position of accounted events within one connection.
 *
 * A service that has fallen behind witnesses events late. Its `witnessedAt`
 * then names a moment by which a healthy service had long moved on, and
 * resuming there would skip everything in between. The portable position is
 * therefore the median upstream time of the last few events, never later than
 * the witnessed time. The median is a few events old on purpose: that costs a
 * little replay, and one wrong clock cannot move it. */
export class WitnessedPositionTracker {
  #last: { seq: number; us: number } | null = null;
  readonly #upstream: number[] = [];

  /** Call once an event is fully accounted for, filtered events included. */
  account(event: JetstreamLiveEvent): void {
    const us = event.witnessed_us;
    if (us === undefined || (this.#last && event.seq <= this.#last.seq)) return;
    this.#last = { seq: event.seq, us };
    const upstreamUs = upstreamTimeUs(event);
    if (upstreamUs === null || us - upstreamUs > MAX_UPSTREAM_AGE_US) return;
    this.#upstream.push(upstreamUs);
    if (this.#upstream.length > UPSTREAM_SAMPLES) this.#upstream.shift();
  }

  position(): WitnessedPosition | null {
    if (!this.#last) return null;
    const times = [...this.#upstream].sort((a, b) => a - b);
    return {
      witnessedSeq: this.#last.seq,
      witnessedUs: this.#last.us,
      portableUs: times.length
        ? Math.min(this.#last.us, times[(times.length - 1) >> 1]!)
        : null,
    };
  }
}

/** Statements that atomically advance the Jetstream v2 cursor and optional
 * `orderedSource` position in a single batch. */
export function jetstreamCheckpointStatements(
  db: Database,
  config: ContrailConfig,
  cursor: number,
  position?: WitnessedPosition | null,
  fence?: CursorFence,
): Statement[] {
  const epoch = namespacedEpoch(config.orderedSource?.epoch, fence?.namespace ?? null);
  return [
    saveJetstreamCursorStatement(db, cursor, position, fence),
    ...(fence?.replaces ? [saveJetstreamServiceStatement(db, fence.replaces.service)] : []),
    ...(config.orderedSource
      ? [saveOrderedSourcePositionStatement(db, { ...config.orderedSource, epoch: epoch! }, cursor)]
      : []),
  ];
}

/** Flush buffered handle updates in bounded `db.batch()` chunks. Returns how
 * many chunks committed cleanly; per-chunk errors are forwarded to `onError`
 * rather than aborting forward progress. */
export async function flushIdentityUpdates(
  db: Database,
  entries: ReadonlyArray<[string, string]>,
  batchSize: number,
  onError: (chunk: ReadonlyArray<[string, string]>, error: unknown) => void,
): Promise<number> {
  let committed = 0;
  for (let index = 0; index < entries.length; index += batchSize) {
    const chunk = entries.slice(index, index + batchSize);
    try {
      const updatedAt = Date.now();
      await db.batch(
        chunk.map(([did, handle]) =>
          applyIdentityEventStatement(db, did, handle, updatedAt),
        ),
      );
      committed++;
    } catch (error) {
      onError(chunk, error);
    }
  }
  return committed;
}
