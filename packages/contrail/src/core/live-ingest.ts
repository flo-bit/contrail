import { parse as parseTid } from "@atcute/tid";
import {
  strictDatetimeToMicroseconds,
  type JetstreamLiveEvent,
} from "./jetstream-live";
import type {
  ContrailConfig,
  Database,
  IngestEvent,
  Logger,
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
  isNamespaceReplacedError,
  namespaceGuardStatements,
  type CommitAnchor,
  type CursorFence,
  type LivePosition,
  type WitnessedPosition,
} from "./db";
import { createIngestEvent, recordTimeUs } from "./ingest";
import { applyIdentityEventStatement } from "./identity";
import { moderationLockStatements, type AccountUpdate } from "./moderation";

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

/** v0.42 overwrites account state without updating origin/hold metadata. A
 * rollback can therefore leave a believable but unrelated origin. Quarantine
 * affected takedowns before any replay, even a same-epoch replay. This write
 * only tightens holds; it must survive a failed dial or a later checkpoint
 * that removes the rollback marker. Never infer an origin from display time. */
export async function quarantineRollbackTakedowns(db: Database, position: LivePosition, log: Logger) {
  if (!position.rollback) return;
  // Do not filter by epoch. The legacy row can have a null epoch, or an
  // epoch different from the one left in source_position. This can also
  // quarantine an older namespace's unrelated high sequence. Err hidden.
  await db.batch([
    ...moderationLockStatements(db),
    db.prepare(`UPDATE account_state SET held = 2, origin_us = NULL, inactive_us = NULL
      WHERE active = 0 AND held <> 2 AND cursor > ?
        AND EXISTS (SELECT 1 FROM cursor WHERE id = 1 AND time_us = ?
          AND COALESCE(namespace, '') = ? AND written_cursor <> time_us)`)
      .bind(position.witnessedSeq ?? -1, position.cursor, position.namespace ?? ""),
  ]);
  if (await db.prepare("SELECT 1 FROM account_state WHERE held = 2 LIMIT 1").first()) {
    log.error("[ingest] automatic reactivation stopped for rollback takedowns with no reliable origin (held = 2); see docs/advanced/jetstream-failover.md");
  }
}

const inactiveOf = (update: AccountUpdate | undefined) =>
  update && (update.active ? update.after : update);

/** Two updates of one actor as one. The newest by cursor wins, but it must not
 * hide a deactivation it followed, or how late the latest of those was. */
function mergeAccountUpdates(older: AccountUpdate, newer: AccountUpdate): AccountUpdate {
  const known = inactiveOf(older);
  if (!known) return newer;
  const own = inactiveOf(newer);
  const markOf = (update: AccountUpdate) => update.originUs ?? update.timeUs;
  const after = own ? { ...own, originUs: Math.max(markOf(known), markOf(own)) } : known;
  return newer.active ? { ...newer, after } : after;
}

/** Keep one account lifecycle update per actor, in either order of arrival. */
export function upsertAccountUpdate(
  map: Map<string, AccountUpdate>,
  update: AccountUpdate,
): void {
  const prior = map.get(update.did);
  map.delete(update.did);
  map.set(
    update.did,
    !prior || prior.cursor === update.cursor
      ? (prior ?? update)
      : prior.cursor < update.cursor
        ? mergeAccountUpdates(prior, update)
        : mergeAccountUpdates(update, prior),
  );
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
    return time === undefined ? null : strictDatetimeToMicroseconds(time);
  } catch {
    return null;
  }
}

const MAX_ORIGIN_AHEAD_US = 5 * 60 * 1_000_000;

/** Origin time of an account event, or null when it is missing or in the future.
 * Judged by the local clock: that of the service may be far behind. */
export function accountOriginUs(event: JetstreamLiveEvent): number | null {
  const originUs = upstreamTimeUs(event);
  return originUs !== null && originUs <= Date.now() * 1_000 + MAX_ORIGIN_AHEAD_US ? originUs : null;
}

/** A missing origin must still hold a takedown. Use the validated witness or,
 * without one, receipt time. Display time can be arbitrarily far in the future. */
export function accountUpdate(event: Extract<JetstreamLiveEvent, { kind: "account" }>): AccountUpdate {
  const originUs = accountOriginUs(event);
  let timeUs = event.time_us;
  if (!event.account.active && originUs === null) {
    const now = Date.now() * 1_000;
    const seen = event.witnessed_us ?? now;
    // Never lower an otherwise plausible hold because a witness clock is slow.
    timeUs = timeUs <= now + MAX_ORIGIN_AHEAD_US ? Math.max(timeUs, seen) : seen;
  }
  return {
    did: event.did, active: event.account.active, status: event.account.status,
    timeUs, originUs, cursor: event.seq,
  };
}

/** A few recent commits plus samples across separate ten-second buckets.
 * A single applyWrites or repeated updates of one record cannot fill them. */
const ANCHORS = 10;
const BUCKET_US = 10_000_000;

/** A sparse filter may see no commits for longer than retention. In a pool
 * use profiles for proof only when they are not already projected. */
export const PROOF_COLLECTION = "app.bsky.actor.profile";
export function proofCollections(collections: string[], pooled: boolean, verify?: string) {
  // The actual proof takes precedence if only one filter slot is left.
  const limit = verify && !collections.includes(verify) && verify !== PROOF_COLLECTION ? 99 : 100;
  return pooled && collections.length > 0 && collections.length < limit && !collections.includes(PROOF_COLLECTION)
    ? [...collections, PROOF_COLLECTION] : collections;
}

export const anchorKey = (anchor: Omit<CommitAnchor, "witnessedUs">) =>
  [anchor.did, anchor.collection, anchor.rkey, anchor.rev].join(" ");

/** Follows the witnessed position of accounted events within one connection,
 * continuing from what was saved in the same namespace. */
export class WitnessedPositionTracker {
  #last: { seq: number; witnessedUs: number } | null;
  #anchors: CommitAnchor[];

  constructor(session?: {
    start?: { seq: number; witnessedUs: number };
    anchors?: CommitAnchor[];
  }) {
    this.#last = session?.start ?? null;
    this.#anchors = session?.anchors ?? [];
  }

  /** Call once an event is fully accounted for, filtered events included. */
  account(event: JetstreamLiveEvent): void {
    const witnessedUs = event.witnessed_us;
    if (witnessedUs === undefined || (this.#last && event.seq <= this.#last.seq)) return;
    this.#last = { seq: event.seq, witnessedUs };
    if (event.kind !== "commit") return;
    const { collection, rkey, rev } = event.commit;
    const anchor = { did: event.did, collection, rkey, rev, witnessedUs };
    const next = [anchor];
    const buckets = new Set([Math.floor(witnessedUs / BUCKET_US)]);
    for (const known of this.#anchors) {
      if (known.did === anchor.did && known.rev === rev) continue;
      const bucket = Math.floor(known.witnessedUs / BUCKET_US);
      const repeated = known.did === anchor.did && known.collection === collection && known.rkey === rkey;
      if ((repeated || next.length >= 5) && buckets.has(bucket)) continue;
      buckets.add(bucket);
      next.push(known);
      if (next.length === ANCHORS) break;
    }
    this.#anchors = next;
  }

  position(): WitnessedPosition | null {
    return this.#last
      ? {
          witnessedSeq: this.#last.seq,
          witnessedUs: this.#last.witnessedUs,
          anchors: this.#anchors,
        }
      : null;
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
 * rather than aborting forward progress, except that a writer whose namespace
 * was replaced has to stop. */
export async function flushIdentityUpdates(
  db: Database,
  entries: ReadonlyArray<[string, string]>,
  batchSize: number,
  fence: CursorFence,
  onError: (chunk: ReadonlyArray<[string, string]>, error: unknown) => void,
): Promise<number> {
  let committed = 0;
  for (let index = 0; index < entries.length; index += batchSize) {
    const chunk = entries.slice(index, index + batchSize);
    try {
      const updatedAt = Date.now();
      await db.batch([
        ...chunk.map(([did, handle]) =>
          applyIdentityEventStatement(db, did, handle, updatedAt),
        ),
        ...namespaceGuardStatements(db, fence),
      ]);
      committed++;
    } catch (error) {
      if (isNamespaceReplacedError(error)) throw error;
      onError(chunk, error);
    }
  }
  return committed;
}
