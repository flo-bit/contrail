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
  portableUs: number | null;
  savedAt: number | null;
  namespace: string | null;
}

export async function getLivePosition(
  db: Database,
  services: string[],
): Promise<LivePosition> {
  const row = await db
    .prepare(
      `SELECT time_us, witnessed_seq, witnessed_us, portable_us, saved_at, namespace,
         (SELECT value FROM _contrail_meta WHERE key = ?) AS service
       FROM cursor WHERE id = 1`,
    )
    .bind(JETSTREAM_V2_SERVICE_META_KEY)
    .first<{
      time_us: number;
      witnessed_seq: number | null;
      witnessed_us: number | null;
      portable_us: number | null;
      saved_at: number | null;
      namespace: string | null;
      service: string | null;
    }>();
  const service = row?.service ?? services[0]!;
  if (!services.includes(service)) throw serviceMismatch(services, service);
  return {
    service,
    cursor: row?.time_us ?? null,
    witnessedSeq: row?.witnessed_seq ?? null,
    witnessedUs: row?.witnessed_us ?? null,
    portableUs: row?.portable_us ?? null,
    savedAt: row?.saved_at ?? null,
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

async function getCursorNamespace(db: Database): Promise<string | null> {
  const row = await db
    .prepare("SELECT namespace FROM cursor WHERE id = 1")
    .first<{ namespace: string | null }>();
  return row?.namespace ?? null;
}

export async function assertServingSourceCompatibility(
  db: Database,
  orderedSource?: OrderedSourceConfig,
): Promise<void> {
  if (!orderedSource) return;
  let existing = await getServingSourcePosition(db);
  if (!existing) {
    await db
      .prepare(
        `INSERT INTO source_position (id, source, epoch, cursor, updated_at)
         SELECT 1, ?, ?, CAST(time_us AS TEXT), ? FROM cursor WHERE id = 1
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        orderedSource.source,
        namespacedEpoch(orderedSource.epoch, await getCursorNamespace(db))!,
        Date.now(),
      )
      .run();
    existing = await getServingSourcePosition(db);
    if (!existing) return;
  }
  if (
    existing.position.source !== orderedSource.source ||
    existing.position.epoch !== orderedSource.epoch
  ) {
    // After a takeover the durable epoch is the configured one plus the token
    // of the current namespace.
    if (
      existing.position.source === orderedSource.source &&
      existing.position.epoch.startsWith(`${orderedSource.epoch}~`) &&
      existing.position.epoch ===
        namespacedEpoch(orderedSource.epoch, await getCursorNamespace(db))
    ) {
      return;
    }
    const sourcePositionCursor = Number(existing.position.cursor);
    const liveCursor = await getLastCursor(db);
    const pendingV2Transition =
      existing.position.source === orderedSource.source &&
      Number.isSafeInteger(sourcePositionCursor) &&
      isJetstreamTimestampCursor(sourcePositionCursor) &&
      liveCursor !== null &&
      isJetstreamTimestampCursor(liveCursor);
    if (pendingV2Transition) return;
    throw new Error(
      `configured ordered source ${orderedSource.source}/${orderedSource.epoch} ` +
        `does not match durable source position ` +
        `${existing.position.source}/${existing.position.epoch}`,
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
       SELECT 1, ?, ?, ?, ?
       WHERE (SELECT time_us FROM cursor WHERE id = 1) = ?
       ON CONFLICT(id) DO UPDATE SET
         source = excluded.source,
         epoch = excluded.epoch,
         cursor = excluded.cursor,
         updated_at = excluded.updated_at`,
    )
    .bind(
      position.source,
      position.epoch,
      position.cursor,
      updatedAt,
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
  /** Where another instance could take over, before any overlap. Null when it
   * could not be derived; the previous value is then kept. */
  portableUs: number | null;
}

/** The seq namespace a checkpoint belongs to. */
export interface CursorFence {
  namespace: string | null;
  /** Set until the first checkpoint of a takeover is durable: the exact
   * position it was decided from, and the service it moves to. */
  replaces?: { namespace: string | null; cursor: number; service: string };
}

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
  const from = fence?.replaces;
  const replaces = from ? "(COALESCE(cursor.namespace, '') = ? AND cursor.time_us = ?)" : null;
  const allowed = replaces ? `(${own} OR ${replaces})` : own;
  const replaceValues = from ? [from.namespace ?? "", from.cursor] : [];
  // The row changes only when the cursor advances, so an overlapping slower
  // writer can never pair a newer seq with an older witnessed position.
  return db
    .prepare(
      `INSERT INTO cursor (id, time_us, witnessed_seq, witnessed_us, portable_us, saved_at, namespace)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         time_us = ${fence ? `CASE WHEN ${allowed} THEN excluded.time_us END` : "excluded.time_us"},
         witnessed_seq = COALESCE(excluded.witnessed_seq, cursor.witnessed_seq),
         witnessed_us = COALESCE(excluded.witnessed_us, cursor.witnessed_us),
         portable_us = COALESCE(excluded.portable_us, cursor.portable_us),
         saved_at = excluded.saved_at${fence ? ",\n         namespace = excluded.namespace" : ""}
       WHERE ${fence ? `NOT (${own}) OR ` : ""}${advances}`,
    )
    .bind(
      cursor,
      position?.witnessedSeq ?? null,
      position?.witnessedUs ?? null,
      position?.portableUs ?? null,
      Date.now(),
      fence?.namespace ?? null,
      ...(fence ? replaceValues : []),
    );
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
