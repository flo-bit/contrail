import {
  JETSTREAM_V2_SEQ_THRESHOLD,
  isJetstreamTimestampCursor,
} from "../jetstream-live";
import type {
  ContrailConfig,
  Database,
  OrderedSourceConfig,
  SourcePosition,
  Statement,
} from "../types";
import {
  collectionAcquisition,
  recordsTableName,
  resolveCollectionKey,
} from "../types";
import { getDialect, isPostgresDialect } from "../dialect";

export interface ServingSourcePosition {
  position: SourcePosition;
  updatedAt: number;
}

export async function getServingSourcePosition(
  db: Database,
): Promise<ServingSourcePosition | null> {
  const row = await db
    .prepare(
      "SELECT source, epoch, cursor, updated_at FROM source_position WHERE id = 1",
    )
    .first<{
      source: string;
      epoch: string;
      cursor: string;
      updated_at: number;
    }>();
  return row
    ? {
        position: {
          source: row.source,
          epoch: row.epoch,
          cursor: row.cursor,
        },
        updatedAt: Number(row.updated_at),
      }
    : null;
}

export function saveServingSourcePositionStatement(
  db: Database,
  position: SourcePosition,
  updatedAt = Date.now(),
): Statement {
  return db
    .prepare(
      `INSERT INTO source_position (id, source, epoch, cursor, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         source = excluded.source,
         epoch = excluded.epoch,
         cursor = excluded.cursor,
         updated_at = excluded.updated_at`,
    )
    .bind(position.source, position.epoch, position.cursor, updatedAt);
}

export const JETSTREAM_V2_SERVICE_META_KEY = "jetstream_v2_service";

/** The epoch positions are served and compared under. Taking over on another
 * service starts a new seq namespace, and cursors of different namespaces must
 * never be compared, so its token becomes part of the epoch. Without a takeover
 * this is the configured epoch. */
export function namespacedEpoch(
  epoch: string | null | undefined,
  namespace: string | null,
): string | null {
  if (!namespace) return epoch ?? null;
  const suffix = `~${namespace}`;
  return epoch?.endsWith(suffix) ? epoch : `${epoch ?? ""}${suffix}`;
}

/** The durable live position, read in one statement so that the seq always
 * comes with the service and namespace it belongs to. */
export interface LivePosition {
  service: string;
  cursor: number | null;
  witnessedSeq: number | null;
  witnessedUs: number | null;
  anchors: CommitAnchor[];
  savedAt: number | null;
  /** When the service was first seen failing since the last checkpoint. */
  failingSince: number | null;
  /** The service once said that it does not have `cursor`. */
  rejected: boolean;
  /** Progress of the search for another service from this position. */
  search: unknown;
  namespace: string | null;
}

/** A null marker on a pre-upgrade cursor is normal. Once a new binary has
 * written a checkpoint, another format must not move it under the old proof. */
function assertWriter(row: { time_us: number | null; written_cursor: number | null; namespace: string | null } | null) {
  if (row && (row.written_cursor !== null || row.namespace !== null) && row.written_cursor !== row.time_us) {
    throw new Error(
      `An older release changed the live cursor to ${row.time_us}. Stop all writers and serving; ` +
      "restore a backup from before the downgrade or rebuild from trusted data. See docs/advanced/jetstream-failover.md",
    );
  }
}

export async function getLivePosition(
  db: Database,
  services: string[],
): Promise<LivePosition> {
  const row = await db
    .prepare(
      // The binding exists before the first cursor does, so it must not depend
      // on that row.
      `SELECT c.time_us, c.witnessed_seq, c.witnessed_us, c.anchors, c.saved_at,
         c.failing_since, c.rejected_cursor, c.search, c.namespace, c.written_cursor,
         (SELECT value FROM _contrail_meta WHERE key = ?) AS service
       FROM (SELECT 1 AS id) one LEFT JOIN cursor c ON c.id = one.id`,
    )
    .bind(JETSTREAM_V2_SERVICE_META_KEY)
    .first<{
      time_us: number | null;
      witnessed_seq: number | null;
      witnessed_us: number | null;
      anchors: string | null;
      saved_at: number | null;
      failing_since: number | null;
      rejected_cursor: number | null;
      search: string | null;
      namespace: string | null;
      written_cursor: number | null;
      service: string | null;
    }>();
  assertWriter(row);
  const service = row?.service ?? services[0]!;
  if (!services.includes(service)) throw serviceMismatch(services, service);
  return {
    service,
    cursor: row?.time_us ?? null,
    witnessedSeq: row?.witnessed_seq ?? null,
    witnessedUs: row?.witnessed_us ?? null,
    anchors: row?.anchors ? (JSON.parse(row.anchors) as CommitAnchor[]) : [],
    savedAt: row?.saved_at ?? null,
    failingSince: row?.failing_since ?? null,
    rejected: row?.time_us != null && row.rejected_cursor === row.time_us,
    search: row?.search ? JSON.parse(row.search) : null,
    namespace: row?.namespace ?? null,
  };
}

function serviceMismatch(services: string[], durable: string | undefined): Error {
  return new Error(
    `configured Jetstream v2 service ${services.join(", ")} does not match durable service ` +
      `${durable ?? "<missing>"}; seq cursors are instance-local`,
  );
}

/** Bind instance-local v2 seqs to one normalized service origin, the first
 * configured one on a new database. A legacy timestamp bridge may acquire its
 * binding before transition; an unbound seq cursor is rejected because its
 * originating instance cannot be recovered. */
export async function assertJetstreamServiceCompatibility(
  db: Database,
  services: string | string[],
): Promise<void> {
  const allowed = Array.isArray(services) ? services : [services];
  let existing = await db
    .prepare("SELECT value FROM _contrail_meta WHERE key = ?")
    .bind(JETSTREAM_V2_SERVICE_META_KEY)
    .first<{ value: string }>();

  if (!existing) {
    const cursor = await getLastCursor(db);
    if (cursor !== null && !isJetstreamTimestampCursor(cursor)) {
      throw new Error(
        `durable Jetstream v2 seq cursor ${cursor} has no pinned service identity; ` +
          "rebuild or explicitly migrate the generation",
      );
    }
    await db
      .prepare(
        "INSERT INTO _contrail_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
      )
      .bind(JETSTREAM_V2_SERVICE_META_KEY, allowed[0]!)
      .run();
    existing = await db
      .prepare("SELECT value FROM _contrail_meta WHERE key = ?")
      .bind(JETSTREAM_V2_SERVICE_META_KEY)
      .first<{ value: string }>();
  }

  if (!existing || !allowed.includes(existing.value)) {
    throw serviceMismatch(allowed, existing?.value);
  }
}

function initialSourcePositionStatement(db: Database, orderedSource: OrderedSourceConfig): Statement {
  return db.prepare(
    `INSERT INTO source_position (id, source, epoch, cursor, updated_at)
     SELECT 1, ?, CASE WHEN namespace IS NULL OR substr(base, length(base) - length(namespace)) = '~' || namespace
       THEN base ELSE base || '~' || namespace END, CAST(time_us AS TEXT), ?
     FROM cursor CROSS JOIN (SELECT CAST(? AS TEXT) AS base) configured WHERE id = 1
     ON CONFLICT(id) DO NOTHING`,
  ).bind(orderedSource.source, Date.now(), orderedSource.epoch);
}

export async function assertServingSourceCompatibility(
  db: Database,
  orderedSource?: OrderedSourceConfig,
): Promise<void> {
  // Check before serving as well as before ingestion, even without orderedSource.
  const snapshot = async () => {
    const row = await db.prepare(`SELECT s.source, s.epoch, s.cursor, c.namespace, c.time_us, c.written_cursor
      FROM (SELECT 1 AS id) one LEFT JOIN cursor c ON c.id = one.id
      LEFT JOIN source_position s ON s.id = one.id`)
      .first<{ source: string | null; epoch: string | null; cursor: string | null; namespace: string | null;
        time_us: number | null; written_cursor: number | null }>();
    assertWriter(row);
    return row?.source == null ? null : row;
  };
  let existing = await snapshot();
  if (!orderedSource) return;
  if (!existing) {
    await initialSourcePositionStatement(db, orderedSource).run();
    existing = await snapshot();
    if (!existing) return;
  }
  if (
    existing.source !== orderedSource.source ||
    existing.epoch !== orderedSource.epoch
  ) {
    // After a takeover the durable epoch is the configured one plus the token
    // of the current namespace.
    if (
      existing.source === orderedSource.source &&
      existing.epoch === namespacedEpoch(orderedSource.epoch, existing.namespace)
    ) {
      return;
    }
    const sourcePositionCursor = Number(existing.cursor);
    const liveCursor = existing.time_us;
    const pendingV2Transition =
      existing.source === orderedSource.source &&
      Number.isSafeInteger(sourcePositionCursor) &&
      isJetstreamTimestampCursor(sourcePositionCursor) &&
      liveCursor !== null &&
      isJetstreamTimestampCursor(liveCursor);
    if (pendingV2Transition) return;
    throw new Error(
      `configured ordered source ${orderedSource.source}/${orderedSource.epoch} ` +
        `does not match durable source position ` +
        `${existing.source}/${existing.epoch}`,
    );
  }
}

export function orderedSourcePosition(
  orderedSource: OrderedSourceConfig,
  cursor: number | string,
): SourcePosition {
  return {
    source: orderedSource.source,
    epoch: orderedSource.epoch,
    cursor: String(cursor),
  };
}

export function saveOrderedSourcePositionStatement(
  db: Database,
  orderedSource: OrderedSourceConfig,
  timeUs: number,
  updatedAt = Date.now(),
): Statement {
  const position = orderedSourcePosition(orderedSource, timeUs);
  return db
    .prepare(
      `INSERT INTO source_position (id, source, epoch, cursor, updated_at)
       SELECT 1, ?, CASE WHEN namespace IS NULL OR substr(base, length(base) - length(namespace)) = '~' || namespace
         THEN base ELSE base || '~' || namespace END, ?, ?
       FROM cursor CROSS JOIN (SELECT CAST(? AS TEXT) AS base) configured WHERE id = 1 AND time_us = ?
       ON CONFLICT(id) DO UPDATE SET
         source = excluded.source,
         epoch = excluded.epoch,
         cursor = excluded.cursor,
         updated_at = excluded.updated_at`,
    )
    .bind(
      position.source,
      position.cursor,
      updatedAt,
      position.epoch,
      timeUs,
    );
}

export async function getLastCursor(db: Database): Promise<number | null> {
  const row = await db
    .prepare("SELECT time_us FROM cursor WHERE id = 1")
    .first<{ time_us: number }>();
  return row ? row.time_us : null;
}

/** Load durable actor-acquisition scope. Identity resolution is best-effort, so
 * visible discoverable records and relay backfill rows are also authoritative
 * evidence that an actor is known. This keeps dependent collection filtering
 * stable across process restarts even when profile resolution failed. */
export async function loadKnownActorDids(
  db: Database,
  config: ContrailConfig,
): Promise<Set<string>> {
  const known = new Set<string>();
  const durableRows = await db
    .prepare(
      "SELECT did, NULL AS collection FROM identities UNION SELECT did, collection FROM backfills",
    )
    .all<{ did: string; collection: string | null }>();
  for (const row of durableRows.results ?? []) {
    const key = row.collection
      ? resolveCollectionKey(config, row.collection)
      : null;
    // Merely configuring an exact pair must not discover its publisher for
    // unrelated dependent collections. Ordinary identity evidence still counts.
    if (key && collectionAcquisition(config.collections[key]).mode === "repos")
      continue;
    known.add(row.did);
  }

  for (const [shortName, collection] of Object.entries(config.collections)) {
    if (collectionAcquisition(collection).mode !== "discover") continue;
    const rows = await db
      .prepare(`SELECT DISTINCT did FROM ${recordsTableName(shortName)}`)
      .all<{ did: string }>();
    for (const row of rows.results ?? []) known.add(row.did);
  }
  return known;
}

const KNOWN_ACTOR_LOOKUP_CHUNK = 500;

/** The subset of `dids` that `loadKnownActorDids` would contain, found with
 * one index probe per actor and source. Scheduled ingestion uses this so its
 * read cost follows the actors in a batch, not the size of the index: a
 * recycled isolate would otherwise scan every record table on each run. */
export async function lookupKnownActorDids(
  db: Database,
  config: ContrailConfig,
  dids: Iterable<string>,
): Promise<Set<string>> {
  const known = new Set<string>();
  const pending = [...new Set(dids)];
  if (pending.length === 0) return known;

  // Same exclusion as loadKnownActorDids: configuring an exact pair must not
  // make its publisher known to unrelated dependent collections.
  const scoped: string[] = [];
  const sources = ["EXISTS (SELECT 1 FROM identities WHERE did = v.value)"];
  for (const [shortName, collection] of Object.entries(config.collections)) {
    const mode = collectionAcquisition(collection).mode;
    if (mode === "repos") scoped.push(collection.collection ?? shortName);
    if (mode === "discover") {
      sources.push(
        `EXISTS (SELECT 1 FROM ${recordsTableName(shortName)} WHERE did = v.value)`,
      );
    }
  }
  sources.push(
    `EXISTS (SELECT 1 FROM backfills WHERE did = v.value${
      scoped.length
        ? ` AND collection NOT IN (${scoped.map(() => "?").join(",")})`
        : ""
    })`,
  );
  // One JSON parameter carries the whole chunk, whatever the bind limit.
  const values = isPostgresDialect(getDialect(db))
    ? "json_array_elements_text(CAST(? AS json)) AS v(value)"
    : "json_each(?) AS v";
  const sql = `SELECT v.value AS did FROM ${values} WHERE ${sources.join(" OR ")}`;

  for (
    let index = 0;
    index < pending.length;
    index += KNOWN_ACTOR_LOOKUP_CHUNK
  ) {
    const chunk = pending.slice(index, index + KNOWN_ACTOR_LOOKUP_CHUNK);
    const rows = await db
      .prepare(sql)
      .bind(JSON.stringify(chunk), ...scoped)
      .all<{ did: string }>();
    for (const row of rows.results ?? []) known.add(row.did);
  }
  return known;
}

/** What a checkpoint knows about the last event it accounted for. */
export interface WitnessedPosition {
  /** Seq and wire `witnessedAt` of the newest accounted event that carried
   * one. The pair identifies the row on the instance that assigned the seq. */
  witnessedSeq: number;
  witnessedUs: number;
  /** The newest accounted commits, newest first. Empty keeps the saved ones. */
  anchors: CommitAnchor[];
}

/** A commit every instance shows under the same repository revision, whatever
 * its own seq and clock are. */
export interface CommitAnchor {
  did: string;
  collection: string;
  rkey: string;
  rev: string;
  /** Witnessed time on the service that delivered it, to know where to look. */
  witnessedUs: number;
}

/** The seq namespace a checkpoint belongs to. */
export interface CursorFence {
  namespace: string | null;
  /** Set until the first checkpoint of a takeover is durable: the exact
   * position it was decided from, and the service it moves to. */
  replaces?: { namespace: string | null; cursor: number; service: string };
}

const WRITER_OK = "((cursor.written_cursor IS NULL AND cursor.namespace IS NULL) OR COALESCE(cursor.written_cursor = cursor.time_us, FALSE))";
const PREDECESSOR_SQL = "(COALESCE(cursor.namespace, '') = ? AND cursor.time_us = ?)";

function buildCursorUpsertStatement(
  db: Database,
  cursor: number,
  allowDomainTransition: boolean,
  position?: WitnessedPosition | null,
  fence?: CursorFence,
): Statement {
  const seq = (column: string) => `${column} < ${JETSTREAM_V2_SEQ_THRESHOLD}`;
  const advances =
    `(excluded.time_us > cursor.time_us AND (${seq("cursor.time_us")}) = (${seq("excluded.time_us")}))` +
    (allowDomainTransition
      ? ` OR (NOT (${seq("cursor.time_us")}) AND ${seq("excluded.time_us")})`
      : "");
  // Seqs of different namespaces cannot be compared. A writer whose namespace
  // was replaced meanwhile must not save its seq, and must not go on reading
  // either: storing NULL violates the column constraint, which rolls back its
  // whole transaction.
  const own = "COALESCE(cursor.namespace, '') = COALESCE(excluded.namespace, '')";
  // A mixed batch advances storage through its tail but resets failure and
  // search only if its witness advances in the durable namespace. A racing
  // writer may already have saved a stronger witness inside that tail.
  const same = fence ? own : "TRUE";
  const noProof = position && position.witnessedSeq < cursor
    ? `(${same} AND cursor.witnessed_seq IS NOT NULL AND excluded.witnessed_seq <= cursor.witnessed_seq)`
    : null;
  const reset = (column: string, value: string) => noProof
    ? `CASE WHEN ${noProof} THEN cursor.${column} ELSE ${value} END` : value;
  const keep = (column: string) => reset(column, fence
    ? `CASE WHEN ${own} THEN COALESCE(excluded.${column}, cursor.${column}) ELSE excluded.${column} END`
    : `COALESCE(excluded.${column}, cursor.${column})`);
  const from = fence?.replaces;
  const replaces = from ? PREDECESSOR_SQL : null;
  const allowed = replaces ? `(${own} OR ${replaces})` : own;
  const replaceValues = from ? [from.namespace ?? "", from.cursor] : [];
  // The row changes only when the cursor advances, so an overlapping slower
  // writer can never pair a newer seq with an older witnessed position.
  return db
    .prepare(
      `INSERT INTO cursor (id, time_us, witnessed_seq, witnessed_us, anchors, saved_at, namespace, written_cursor)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         time_us = CASE WHEN ${WRITER_OK}${fence ? ` AND (${allowed})` : ""} THEN excluded.time_us END,
         witnessed_seq = ${keep("witnessed_seq")},
         witnessed_us = ${keep("witnessed_us")},
         anchors = ${keep("anchors")},
         failing_since = ${reset("failing_since", "NULL")}, search = ${reset("search", "NULL")},
         rejected_cursor = NULL,
         written_cursor = excluded.time_us,
         saved_at = ${reset("saved_at", "excluded.saved_at")}${fence ? ",\n         namespace = excluded.namespace" : ""}
       WHERE NOT ${WRITER_OK} OR ${fence ? `NOT (${own}) OR ` : ""}${advances}`,
    )
    .bind(
      cursor,
      position?.witnessedSeq ?? null,
      position?.witnessedUs ?? null,
      position?.anchors.length ? JSON.stringify(position.anchors) : null,
      Date.now(),
      fence?.namespace ?? null,
      cursor,
      ...(fence ? replaceValues : []),
    );
}

/** Put last in every transaction that writes stream data without moving the
 * cursor. Rolls it back when another writer replaced the namespace, by the same
 * constraint as the checkpoint. Writes nothing otherwise. */
export function namespaceGuardStatements(db: Database, fence: CursorFence): Statement[] {
  const from = fence.replaces;
  const lost =
    `NOT ${WRITER_OK} OR NOT (COALESCE(cursor.namespace, '') = ?${from ? ` OR ${PREDECESSOR_SQL}` : ""})`;
  return [
    // SQLite and D1 serialize write batches. PostgreSQL needs the row held
    // until commit; checkpoints also reach it after the projection lock.
    ...(isPostgresDialect(getDialect(db))
      ? [db.prepare("SELECT 1 FROM cursor WHERE id = 1 FOR SHARE")]
      : []),
    db
      .prepare(`UPDATE cursor SET time_us = NULL WHERE id = 1 AND (${lost})`)
      .bind(
        fence.namespace ?? "",
        ...(from ? [from.namespace ?? "", from.cursor] : []),
      ),
  ];
}

/** Remember since when the service of this exact position has been failing, or
 * forget it. The next checkpoint also forgets it. */
export async function saveFailingSince(
  db: Database,
  position: LivePosition,
  failingSince: number | null,
): Promise<void> {
  await db
    .prepare(`UPDATE cursor SET failing_since = ?${failingSince === null ? ", search = NULL" : ""} ${AT_POSITION}`)
    .bind(failingSince, position.cursor, position.namespace ?? "")
    .run();
}

const AT_POSITION = "WHERE id = 1 AND time_us = ? AND COALESCE(namespace, '') = ?";

/** Remember that the service does not have this position. The seq may exist
 * there later, at another event, so it must not be used again unchecked. */
export async function saveRejected(db: Database, position: LivePosition): Promise<void> {
  if (position.rejected || position.cursor === null) return;
  await db
    .prepare(`UPDATE cursor SET rejected_cursor = time_us ${AT_POSITION}`)
    .bind(position.cursor, position.namespace ?? "")
    .run();
}

export async function saveSearch(
  db: Database,
  position: LivePosition,
  search: unknown,
): Promise<void> {
  await db
    .prepare(`UPDATE cursor SET search = ? ${AT_POSITION}`)
    .bind(JSON.stringify(search), position.cursor, position.namespace ?? "")
    .run();
}

/** Fix where a new database starts before the first connection, so that failed
 * attempts cannot move the start later. The first writer wins. */
export async function saveInitialCursor(db: Database, timeUs: number, orderedSource?: OrderedSourceConfig): Promise<void> {
  const pin = db.prepare(
    "INSERT INTO cursor (id, time_us, written_cursor, saved_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
  ).bind(timeUs, timeUs, Date.now());
  // Publish only the durable winner, never the losing starter's timestamp.
  if (orderedSource) await db.batch([pin, initialSourcePositionStatement(db, orderedSource)]);
  else await pin.run();
}

/** Raised by the database when another writer changed the namespace. */
export function isNamespaceReplacedError(error: unknown): boolean {
  const { code, table, column, message } = (error ?? {}) as Record<string, unknown>;
  return (
    (code === "23502" && table === "cursor" && column === "time_us") ||
    /NOT NULL constraint failed: cursor\.time_us/.test(String(message ?? ""))
  );
}

/** Save a legacy timestamp cursor monotonically without allowing an old
 * writer to move a database that has transitioned to the v2 seq domain back
 * into the timestamp domain. */
export function saveCursorStatement(db: Database, timeUs: number): Statement {
  return buildCursorUpsertStatement(db, timeUs, false);
}

/** Save a Jetstream v2 cursor monotonically while permitting the one-way
 * legacy timestamp -> v2 seq transition. A stale timestamp-domain writer can
 * never move an already-transitioned seq cursor back into the old domain. */
export function saveJetstreamCursorStatement(
  db: Database,
  cursor: number,
  position?: WitnessedPosition | null,
  fence?: CursorFence,
): Statement {
  return buildCursorUpsertStatement(db, cursor, true, position, fence);
}

/** Moves the service binding. Only valid in the same batch after the fenced
 * cursor statement, which fails the batch when the takeover lost a race. */
export function saveJetstreamServiceStatement(db: Database, service: string): Statement {
  return db
    .prepare("UPDATE _contrail_meta SET value = ? WHERE key = ?")
    .bind(service, JETSTREAM_V2_SERVICE_META_KEY);
}

async function commitCursorBatch(
  db: Database,
  cursorStatement: Statement,
  cursor: number,
  orderedSource?: OrderedSourceConfig,
): Promise<void> {
  const statements = [cursorStatement];
  if (orderedSource) {
    statements.push(
      saveOrderedSourcePositionStatement(db, orderedSource, cursor),
    );
  }
  await db.batch(statements);
}

export async function saveCursor(
  db: Database,
  timeUs: number,
  orderedSource?: OrderedSourceConfig,
): Promise<void> {
  await commitCursorBatch(
    db,
    saveCursorStatement(db, timeUs),
    timeUs,
    orderedSource,
  );
}

export async function saveJetstreamCursor(
  db: Database,
  cursor: number,
  orderedSource?: OrderedSourceConfig,
): Promise<void> {
  await commitCursorBatch(
    db,
    saveJetstreamCursorStatement(db, cursor),
    cursor,
    orderedSource,
  );
}
