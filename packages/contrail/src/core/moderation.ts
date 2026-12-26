import { isCid, isDid, parsePublicResourceUri } from "@atcute/lexicons/syntax";
import type {
  ContrailConfig,
  Database,
  IngestEvent,
  Statement,
} from "./types";
import { collectionAcquisition, recordsTableName, resolveCollectionKey } from "./types";
import { getDialect, isPostgresDialect } from "./dialect";
import type { SqlDialect } from "./dialect";
import { batchedInQuery } from "./router/helpers";
import { MODERATION_ACTION_NSID } from "../moderation-contract";

export { MODERATION_ACTION_NSID };
export const BLUESKY_MODERATION_DID = "did:plc:ar7c4by46qjdydhdevvrndac";

/** Identity rows themselves confer acquisition membership. Never widen a
 * publisher scope, turn a tombstone into discovery or follow a moderator
 * just because we applied their action. Dependent puts passed admission. */
export function indexedAuthors(config: ContrailConfig, admitted: IngestEvent[]): string[] {
  const authors = new Set<string>();
  for (const event of admitted) {
    if (event.operation === "delete" || event.collection === MODERATION_ACTION_NSID || !isDid(event.did)) continue;
    const key = resolveCollectionKey(config, event.collection);
    if (key && collectionAcquisition(config.collections[key]).mode !== "repos") authors.add(event.did);
  }
  return [...authors];
}

export interface ModerationConfig {
  moderators: string[];
  /** Expose service-authenticated report XRPC routes (requires serviceAuth.audience).
   * Defaults to true. Set false for session-backed createModerationReports calls. */
  reports?: boolean;
}

export interface ModerationAction {
  subject: string;
  subjectCid?: string;
  action: string;
  expiresAt?: string;
  createdAt: string;
}

export interface AccountUpdate {
  did: string;
  active: boolean;
  status?: string;
  /** Display time of the service, as every release stored it. */
  timeUs: number;
  /** Time the event carries from its origin, see `accountOriginUs`. */
  originUs?: number | null;
  cursor: number;
  /** The actor is not known yet, but a record of it follows in the same drain,
   * possibly in a later transaction. Stored without the check for a known
   * actor, so that the state is there when the record arrives. */
  arriving?: boolean;
}

/** Accept only canonical DID subjects and DID-authority record URIs. */
export function subjectDid(subject: string): string | null {
  if (isDid(subject)) return subject;
  try {
    const parsed = parsePublicResourceUri(subject);
    return isDid(parsed.repo) &&
      parsed.collection &&
      parsed.rkey &&
      subject === `at://${parsed.repo}/${parsed.collection}/${parsed.rkey}`
      ? parsed.repo
      : null;
  } catch {
    return null;
  }
}

export function parseModerationAction(value: unknown): ModerationAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (r.$type !== undefined && r.$type !== MODERATION_ACTION_NSID) return null;
  // Public action records must never accidentally publish private evidence.
  const allowed = new Set([
    "$type",
    "subject",
    "subjectCid",
    "action",
    "expiresAt",
    "createdAt",
  ]);
  if (Object.keys(r).some((key) => !allowed.has(key))) return null;
  if (
    typeof r.subject !== "string" ||
    !subjectDid(r.subject) ||
    typeof r.action !== "string" ||
    r.action === "override" ||
    !/^(?:![a-z-]+|[a-z][a-z0-9-]*)$/.test(r.action) ||
    r.action.length > 128 ||
    typeof r.createdAt !== "string" ||
    !Number.isFinite(Date.parse(r.createdAt))
  )
    return null;
  if (
    r.subjectCid !== undefined &&
    (typeof r.subjectCid !== "string" ||
      r.subjectCid.length > 256 ||
      !isCid(r.subjectCid) ||
      !r.subject.startsWith("at://"))
  )
    return null;
  if (
    r.expiresAt !== undefined &&
    (typeof r.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(r.expiresAt)))
  )
    return null;
  return r as unknown as ModerationAction;
}

export const HIDE_LABEL_VALUES = ["!hide", "!takedown"] as const;
const HIDDEN_ACCOUNT_STATUSES = ["deleted", "deactivated", "takendown", "suspended"];
export const HIDE_VALUES_SQL = HIDE_LABEL_VALUES.map((v) => `'${v}'`).join(", ");
const HIDDEN_ACCOUNT_SQL = `(active = 0 OR status IN (${HIDDEN_ACCOUNT_STATUSES.map((v) => `'${v}'`).join(", ")}))`;
/** Serializes PostgreSQL hidden-state recomputation (SQLite/D1 batches are
 * already serialized). */
const PG_MODERATION_LOCK = 0x6d6f64;

/** Acquire before queue-row locks as well as hidden-state writes, matching
 * action projection's moderation-lock -> enqueue order on PostgreSQL. */
export function moderationLockStatements(db: Database): Statement[] {
  return isPostgresDialect(getDialect(db))
    ? [db.prepare(`SELECT pg_advisory_xact_lock(${PG_MODERATION_LOCK})`)]
    : [];
}

export const MODERATION_SOURCES_KEY = "moderation_policy_applied";

/** Normalized fingerprint of configured moderators and external label sources. */
export function moderationSourcesFingerprint(config: ContrailConfig): string {
  return JSON.stringify({
    v: 1,
    moderators: [...(config.moderation?.moderators ?? [])].sort(),
    sources: (config.labels?.sources ?? [])
      .filter((s) => !s.records)
      .map((s) => ({
        did: s.did,
        enforce: !!s.enforce,
        values: s.values ? [...s.values].sort() : null,
        known: s.subjects === "known",
      }))
      .sort((a, b) => (a.did < b.did ? -1 : a.did > b.did ? 1 : 0)),
  });
}

/** Sync `moderation_sources` from config when moderators or label sources
 * change. Tracked outside `schema_fingerprint` so config edits never rerun DDL
 * or rebuild FTS; changing moderators or labeler trust on an existing populated
 * database requires a fresh DB and backfill. */
export async function syncModerationSources(
  db: Database,
  config: ContrailConfig,
  storedFingerprint?: string,
): Promise<void> {
  const fp = moderationSourcesFingerprint(config);
  if (storedFingerprint === fp) return;
  if (storedFingerprint !== undefined) {
    (config.logger ?? console).warn(
      "[moderation] moderation/label source configuration changed on an existing database; " +
        "existing moderation_hidden state, historical moderator actions, and known-subject " +
        "label backfills are not retroactively rebuilt. Use a fresh database and backfill " +
        "to apply trust changes across existing records.",
    );
  }
  const sources = new Map<string, { moderator: number; enforced: number }>();
  for (const s of config.labels?.sources ?? []) {
    if (!s.records) {
      sources.set(s.did, { moderator: 0, enforced: s.enforce ? 1 : 0 });
    }
  }
  for (const did of config.moderation?.moderators ?? []) {
    sources.set(did, { moderator: 1, enforced: 1 });
  }
  await db.batch([
    ...moderationLockStatements(db),
    db.prepare("DELETE FROM moderation_sources"),
    ...[...sources].map(([did, s]) =>
      db
        .prepare(
          "INSERT INTO moderation_sources (did, moderator, enforced) VALUES (?, ?, ?)",
        )
        .bind(did, s.moderator, s.enforced),
    ),
    db.prepare(
      "DELETE FROM _contrail_meta WHERE key IN ('moderation_policy_job', 'moderation_policy_generation')",
    ),
    db
      .prepare(
        "INSERT INTO _contrail_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .bind(MODERATION_SOURCES_KEY, fp),
  ]);
}

export function buildModerationSchema(d: SqlDialect): string[] {
  const pg = isPostgresDialect(d);
  const effectiveLabels = `moderation_effective_labels AS
      SELECT l.* FROM labels l
      WHERE NOT EXISTS (SELECT 1 FROM moderation_sources s WHERE s.did = l.src AND s.moderator = 1)
      AND l.neg = 0 AND (l.exp IS NULL OR l.exp > ${nowSql(d)})
      AND NOT EXISTS (SELECT 1 FROM labels newer
        WHERE newer.src = l.src AND newer.uri = l.uri AND newer.val = l.val AND newer.cts > l.cts)
      UNION ALL
      SELECT a.src, a.subject, a.action, a.cid, 0, a.exp, a.cts, NULL
      FROM moderation_actions a
      JOIN moderation_sources s ON s.did = a.src AND s.moderator = 1
      WHERE a.exp IS NULL OR a.exp > ${nowSql(d)}`;
  return [
    `CREATE TABLE IF NOT EXISTS account_state (
      did TEXT PRIMARY KEY, active INTEGER NOT NULL, status TEXT,
      source TEXT NOT NULL, epoch TEXT, cursor ${d.bigintType} NOT NULL,
      time_us ${d.bigintType} NOT NULL, origin_us ${d.bigintType},
      held INTEGER NOT NULL DEFAULT 0, inactive_us ${d.bigintType}
    )`,
    `CREATE TABLE IF NOT EXISTS moderation_sources (
      did TEXT PRIMARY KEY, moderator INTEGER NOT NULL, enforced INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS moderation_actions (
      uri TEXT PRIMARY KEY, src TEXT NOT NULL, subject TEXT NOT NULL,
      action TEXT NOT NULL, cid TEXT, exp ${d.bigintType}, cts ${d.bigintType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_moderation_actions_subject ON moderation_actions(subject)`,
    // Materialized enforcement state. Rows are recomputed per subject in the
    // same transaction as the label/action/account change. Expiry is checked
    // on read rather than swept.
    `CREATE TABLE IF NOT EXISTS moderation_hidden (
      subject TEXT NOT NULL, kind TEXT NOT NULL, cid TEXT NOT NULL DEFAULT '',
      exp ${d.bigintType}
    )`,
    `CREATE INDEX IF NOT EXISTS idx_moderation_hidden_subject ON moderation_hidden(subject)`,
    `CREATE TABLE IF NOT EXISTS moderation_dirty (
      token TEXT NOT NULL, subject TEXT NOT NULL, PRIMARY KEY (token, subject)
    )`,
    // Pre-recompute hidden rows of dirty subjects, cleared in the same batch.
    // Only subjects whose visibility actually changed are recounted.
    `CREATE TABLE IF NOT EXISTS moderation_hidden_snapshot (
      token TEXT NOT NULL, subject TEXT NOT NULL, cid TEXT NOT NULL,
      exp ${d.bigintType}
    )`,
    `CREATE INDEX IF NOT EXISTS idx_moderation_hidden_snapshot_token ON moderation_hidden_snapshot(token)`,
    // Stored relation counts exclude hidden children; visibility changes
    // (including future expiry boundaries) recount affected parents here.
    `CREATE TABLE IF NOT EXISTS moderation_recount_queue (
      subject TEXT NOT NULL, due_at ${d.bigintType} NOT NULL, cursor TEXT,
      PRIMARY KEY (subject, due_at)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_moderation_recount_due ON moderation_recount_queue(due_at)`,
    ...(pg
      ? [`CREATE OR REPLACE VIEW ${effectiveLabels}`]
      : [
          // IF NOT EXISTS keeps concurrent initializers idempotent.
          "DROP VIEW IF EXISTS moderation_effective_labels",
          `CREATE VIEW IF NOT EXISTS ${effectiveLabels}`,
        ]),
    `CREATE TABLE IF NOT EXISTS label_backfill_queue (
      src TEXT NOT NULL, did TEXT NOT NULL, cursor TEXT, completed INTEGER NOT NULL DEFAULT 0,
      retries INTEGER NOT NULL DEFAULT 0, next_attempt_at ${d.bigintType} NOT NULL DEFAULT 0,
      generation INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (src, did)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_label_backfill_pending ON label_backfill_queue(completed, next_attempt_at)`,
    ...buildModerationReportsSchema(d),
  ];
}

/** Instance-owned private state, bind separately from projection generations. */
export function buildModerationReportsSchema(d: SqlDialect): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS moderation_report_limits (
      reporter TEXT PRIMARY KEY, window_start ${d.bigintType} NOT NULL,
      used INTEGER NOT NULL, last_id TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS moderation_reports (
      id TEXT PRIMARY KEY, reporter TEXT NOT NULL, subject_uri TEXT NOT NULL,
      subject_did TEXT NOT NULL, subject_cid TEXT, reason_type TEXT NOT NULL,
      reason TEXT, status TEXT NOT NULL DEFAULT 'open', resolution TEXT,
      action_uri TEXT, created_at ${d.bigintType} NOT NULL, resolved_at ${d.bigintType}
    )`,
    `CREATE INDEX IF NOT EXISTS idx_moderation_reports_status ON moderation_reports(status, created_at, id)`,
    `CREATE INDEX IF NOT EXISTS idx_moderation_reports_reporter ON moderation_reports(reporter, created_at)`,
  ];
}

export async function initModerationReports(db: Database): Promise<void> {
  await db.batch(
    buildModerationReportsSchema(getDialect(db)).map((sql) => db.prepare(sql)),
  );
}

function nowSql(d: SqlDialect): string {
  return isPostgresDialect(d)
    ? "EXTRACT(EPOCH FROM CURRENT_TIMESTAMP)"
    : "CAST(strftime('%s', 'now') AS INTEGER)";
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Active-row predicate for `moderation_hidden`. The current time is inlined
 * when the SQL is built, so build query text per request. */
export function activeHiddenSql(alias = "moderation_hidden"): string {
  const now = nowSeconds();
  return `(${alias}.exp IS NULL OR ${alias}.exp > ${now})`;
}

/** Public visibility predicate for a records-table alias. Indexed point
 * lookups on the materialized `moderation_hidden` table, never a scan.
 * Custom SQL over Contrail record tables should include this predicate. */
export function visibleRecordSql(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM moderation_hidden mh
    WHERE mh.subject IN (${alias}.did, ${alias}.uri)
    AND (mh.cid = '' OR mh.cid = ${alias}.cid) AND ${activeHiddenSql("mh")})`;
}

/** Subjects (DIDs or URIs, any version) currently hidden. */
export async function hiddenSubjects(
  db: Database,
  subjects: string[],
): Promise<Set<string>> {
  if (!subjects.length) return new Set();
  const rows = await batchedInQuery<{ subject: string }>(
    db,
    `SELECT DISTINCT subject FROM moderation_hidden
      WHERE subject IN (__IN__) AND cid = '' AND ${activeHiddenSql()}`,
    [],
    [...new Set(subjects)],
  );
  return new Set(rows.map((r) => r.subject));
}

export async function isAccountHidden(
  db: Database,
  did: string,
): Promise<boolean> {
  return (await hiddenSubjects(db, [did])).has(did);
}

export function hasCountedRelations(config: ContrailConfig): boolean {
  return Object.values(config.collections).some((c) =>
    Object.values(c.relations ?? {}).some((r) => r.count !== false),
  );
}

/** Opaque per-batch token so concurrent transactions never share dirty rows. */
export function moderationDirtyToken(): string {
  return crypto.randomUUID();
}

export function markModerationDirtyStatements(
  db: Database,
  token: string,
  subjects: Iterable<string>,
): Statement[] {
  const unique = [...new Set(subjects)];
  const out: Statement[] = [];
  for (let i = 0; i < unique.length; i += 40) {
    const chunk = unique.slice(i, i + 40);
    out.push(
      db
        .prepare(
          `INSERT INTO moderation_dirty (token, subject)
          VALUES ${chunk.map(() => "(?, ?)").join(", ")}
          ON CONFLICT(token, subject) DO NOTHING`,
        )
        .bind(...chunk.flatMap((subject) => [token, subject])),
    );
  }
  return out;
}

/** Recompute `moderation_hidden` for every subject marked under `token`, queue
 * relation recounts for now and for each future visibility boundary, then
 * clear the marks. Runs inside the caller's batch, after its writes. */
export function flushModerationDirtyStatements(
  db: Database,
  /** Omit only when relation counts are known not to be configured. */
  config: ContrailConfig | undefined,
  token: string,
): Statement[] {
  const now = nowSeconds();
  const dirty = (column: string) =>
    `${column} IN (SELECT subject FROM moderation_dirty WHERE token = ?)`;
  const statements = moderationLockStatements(db);
  const recount = !!config && hasCountedRelations(config);
  if (recount)
    statements.push(
      db
        .prepare(
          `INSERT INTO moderation_hidden_snapshot (token, subject, cid, exp)
          SELECT CAST(? AS TEXT), subject, cid, exp FROM moderation_hidden
          WHERE ${dirty("subject")}`,
        )
        .bind(token, token),
    );
  statements.push(
    db.prepare(`DELETE FROM moderation_hidden WHERE ${dirty("subject")}`).bind(token),
    db
      .prepare(
        `INSERT INTO moderation_hidden (subject, kind, cid, exp)
        SELECT l.uri, 'label', COALESCE(l.cid, ''), l.exp
        FROM labels l JOIN moderation_sources s ON s.did = l.src AND s.enforced = 1
        WHERE ${dirty("l.uri")} AND s.moderator = 0
          AND l.val IN (${HIDE_VALUES_SQL}) AND l.neg = 0
          AND (l.exp IS NULL OR l.exp > ?)
          AND NOT EXISTS (SELECT 1 FROM labels newer
            WHERE newer.src = l.src AND newer.uri = l.uri AND newer.val = l.val AND newer.cts > l.cts)`,
      )
      .bind(token, now),
    // Repository actions are independent assertions, not successive versions
    // of a label tuple. Preserve every applicable CID and expiry boundary.
    db
      .prepare(
        `INSERT INTO moderation_hidden (subject, kind, cid, exp)
        SELECT a.subject, 'action', COALESCE(a.cid, ''), a.exp
        FROM moderation_actions a
        JOIN moderation_sources s ON s.did = a.src AND s.moderator = 1
        WHERE ${dirty("a.subject")} AND a.action IN (${HIDE_VALUES_SQL})
          AND (a.exp IS NULL OR a.exp > ?)`,
      )
      .bind(token, now),
    db
      .prepare(
        `INSERT INTO moderation_hidden (subject, kind, cid, exp)
        SELECT did, 'account', '', NULL FROM account_state
        WHERE ${dirty("did")} AND ${HIDDEN_ACCOUNT_SQL}`,
      )
      .bind(token),
  );
  if (recount) {
    // Kinds collapse: only the set of (cid, expiry) affects visibility.
    // Unchanged subjects (routine account events) would otherwise page through
    // every child record for nothing.
    const changed = `${token}:changed`;
    const rows = (from: string, where: string) =>
      `SELECT subject, cid, exp FROM ${from} WHERE ${where}`;
    statements.push(
      db
        .prepare(
          `INSERT INTO moderation_dirty (token, subject)
          SELECT CAST(? AS TEXT), subject FROM (
            ${rows("moderation_hidden", dirty("subject"))}
            EXCEPT ${rows("moderation_hidden_snapshot", "token = ?")}
          ) AS added WHERE true
          UNION
          SELECT CAST(? AS TEXT), subject FROM (
            ${rows("moderation_hidden_snapshot", "token = ?")}
            EXCEPT ${rows("moderation_hidden", dirty("subject"))}
          ) AS removed WHERE true
          ON CONFLICT(token, subject) DO NOTHING`,
        )
        .bind(changed, token, token, changed, token, token),
      db
        .prepare(
          `INSERT INTO moderation_recount_queue (subject, due_at, cursor)
          SELECT subject, 0, NULL FROM moderation_dirty WHERE token = ?
          ON CONFLICT(subject, due_at) DO UPDATE SET cursor = NULL`,
        )
        .bind(changed),
      db
        .prepare(
          `INSERT INTO moderation_recount_queue (subject, due_at, cursor)
          SELECT DISTINCT subject, exp, NULL FROM moderation_hidden
          WHERE exp > ? AND ${dirty("subject")}
          ON CONFLICT(subject, due_at) DO NOTHING`,
        )
        .bind(now, changed),
      db.prepare("DELETE FROM moderation_hidden_snapshot WHERE token = ?").bind(token),
      db.prepare("DELETE FROM moderation_dirty WHERE token = ?").bind(changed),
    );
  }
  statements.push(
    db.prepare("DELETE FROM moderation_dirty WHERE token = ?").bind(token),
  );
  return statements;
}

/** Mark `subjects` and recompute their enforcement state in one step. */
export function recomputeModerationStatements(
  db: Database,
  config: ContrailConfig | undefined,
  subjects: Iterable<string>,
): Statement[] {
  const marks = [...new Set(subjects)];
  if (!marks.length) return [];
  const token = moderationDirtyToken();
  return [
    ...markModerationDirtyStatements(db, token, marks),
    ...flushModerationDirtyStatements(db, config, token),
  ];
}

export function labelBackfillEnqueueStatements(
  db: Database,
  dids: Iterable<string>,
  config?: ContrailConfig,
  /** Run before the identity insert: recheck labels admitted before resolution. */
  identityDiscovery = false,
): Statement[] {
  const sources = (config?.labels?.sources ?? []).filter(
    (s) => s.subjects === "known" && !s.records,
  );
  return [...new Set(dids)].flatMap((did) =>
    sources.map((s) =>
      db
        .prepare(
          `INSERT INTO label_backfill_queue (src, did) VALUES (?, ?) ON CONFLICT(src, did)
            ${
              identityDiscovery
                ? `DO UPDATE SET completed = 0, cursor = NULL, retries = 0, next_attempt_at = 0,
                  generation = label_backfill_queue.generation + 1
              WHERE NOT EXISTS (SELECT 1 FROM identities WHERE did = excluded.did)`
                : "DO NOTHING"
            }`,
        )
        .bind(s.did, did),
    ),
  );
}

/** Lifecycle evidence before projection. Unlike acquisition membership this
 * includes scoped records but not backfill jobs. A batch that deletes the
 * last such row must still apply the actor's account events. */
export async function knownAccountDids(
  db: Database,
  config: ContrailConfig,
  dids: Iterable<string>,
): Promise<Set<string>> {
  const known = new Set<string>();
  let pending = [...new Set(dids)];
  const tables = [
    "account_state",
    "identities",
    ...Object.keys(config.collections).map(recordsTableName),
  ];
  for (const table of tables) {
    if (!pending.length) break;
    const rows = await batchedInQuery<{ did: string }>(
      db,
      `SELECT DISTINCT did FROM ${table} WHERE did IN (__IN__)`,
      [],
      pending,
    );
    for (const row of rows) known.add(row.did);
    pending = pending.filter((did) => !known.has(did));
  }
  return known;
}

/** A peer starting inside a read can publish an account checkpoint without
 * the carried takedown. After a move the inactivity mark only increases. We
 * can supply a missing stronger mark at an exact checkpoint in this history,
 * never at a different or later one. Only the matching prefix matters: once
 * released, an unproven activation stays active until the next deactivation. */
function reconcileCoveredHold(
  db: Database,
  history: AccountUpdate[],
  source: string,
  epoch: string | null,
  mark: string,
): Statement[] {
  if (history.length < 2 || history.some((u, i) => i > 0 && u.cursor <= history[i - 1]!.cursor)) return [];
  let hold = history[0]!;
  let strongest = hold.originUs ?? hold.timeUs;
  let released = false;
  const statements: Statement[] = [];
  for (const u of history.slice(1)) {
    if (!u.active) {
      hold = u;
      strongest = Math.max(strongest, u.originUs ?? u.timeUs);
      released = false;
    } else if (u.originUs != null && u.originUs > strongest) {
      released = true;
    }
    // Leave a valid release in place. Otherwise restore the last real hold
    // and its own cursor. No insert, synthetic cursor or stale-event bypass.
    const restore = u.active && !released;
    statements.push(db.prepare(`UPDATE account_state SET inactive_us = ?${restore ? `,
        active = 0, held = 1, status = ?, cursor = ?, time_us = ?, origin_us = ?` : ""}
      WHERE did = ? AND source = ? AND epoch IS NOT DISTINCT FROM CAST(? AS TEXT)
        AND cursor = ? AND active = ? AND origin_us IS NOT DISTINCT FROM CAST(? AS BIGINT)
        AND held <> 2 AND (${mark} IS NULL OR ${mark} < ?)`)
      .bind(strongest, ...(restore ? [hold.status ?? "inactive", hold.cursor, hold.timeUs, hold.originUs ?? null] : []),
        u.did, source, epoch, u.cursor, u.active ? 1 : 0, u.originUs ?? null, strongest));
  }
  return statements;
}

/** Account state and the source checkpoint are committed in the same batch.
 * Duplicate/stale lifecycle events cannot reverse newer actor state. Unknown
 * inactive statuses fail closed through active=0. Deleted data remains retained
 * but invisible until an explicit newer reactivation; no guessed repo purge.
 *
 * Only actors this instance holds data for are stored. Both active and inactive
 * events for known DIDs retain ordering checkpoints, so a delayed inactive
 * event cannot reverse a newer initial active event. Existing rows continue
 * updating; network-wide account traffic for unknown DIDs is a no-op.
 *
 * Within an epoch the cursor orders events. After a move to another service it
 * cannot, and the new stream repeats a part of the past, in its own order. A
 * deactivation known from before is therefore held: only an activation that
 * happened later by its origin time ends it, however many chunks, restarts or
 * further moves lie in between. An activation without an origin time does not.
 * `inactive_us` is the latest origin time of any deactivation, and is kept while
 * the actor is active. It is only lowered by an activation that follows in the
 * sequence of a service that was never left. A deactivation without an origin
 * time counts from the validated witness or local receipt. Deactivations always
 * apply, and those that arrive after a move are held
 * as well, as the replay may still bring an older activation. */
export function accountUpdateStatements(
  db: Database,
  updates: AccountUpdate[],
  config: ContrailConfig,
  epoch: string | null = config.orderedSource?.epoch ?? null,
  afterMove = epoch !== (config.orderedSource?.epoch ?? null),
  knownBefore?: ReadonlySet<string>,
  removedAuthors?: ReadonlySet<string>,
  histories?: ReadonlyMap<string, AccountUpdate[]>,
): Statement[] {
  if (!updates.length) return [];
  const knownChecks = [
    "EXISTS (SELECT 1 FROM identities WHERE did = ?)",
    ...Object.keys(config.collections).map(
      (short) =>
        `EXISTS (SELECT 1 FROM ${recordsTableName(short)} WHERE did = ?)`,
    ),
  ];
  // Mixed action/lifecycle batches already hold this lock before reaching
  // their account writes. Account-only batches must take it before locking
  // account_state too, not just during the later hidden-state recompute.
  const stmts = moderationLockStatements(db);
  const mark =
    "COALESCE(account_state.inactive_us, CASE WHEN account_state.active = 0 THEN COALESCE(account_state.origin_us, account_state.time_us) END)";
  const crossing =
    "(account_state.source <> excluded.source OR COALESCE(account_state.epoch, '') <> COALESCE(excluded.epoch, ''))";
  // Even within the new epoch, replay can bring older activations.
  const moved = afterMove ? 1 : 0;
  const held = `(account_state.active = 0 AND (account_state.held = 1 OR ${crossing}))`;
  // Apply the original transitions in order. The transaction may already
  // have deleted an actor's last row. Evidence observed before projection
  // still counts for lifecycle, never for dependent collection discovery.
  const eligible = (u: AccountUpdate) => u.arriving || knownBefore?.has(u.did) || removedAuthors?.has(u.did);
  if (afterMove && histories) for (const history of histories.values()) {
    stmts.push(...reconcileCoveredHold(db, history, config.orderedSource?.source ?? "jetstream", epoch, mark));
  }
  stmts.push(...updates.map((u) =>
    db
      .prepare(
        `INSERT INTO account_state (did, active, status, source, epoch, cursor, time_us, origin_us, held, inactive_us)
    SELECT ?, CAST(? AS INTEGER), ?, ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT), ${u.active ? 0 : moved}, CAST(? AS BIGINT)
    WHERE ${eligible(u) ? "1 = 1" : `EXISTS (SELECT 1 FROM account_state WHERE did = ?) OR ${knownChecks.join(" OR ")}`}
    ON CONFLICT(did) DO UPDATE SET active = excluded.active, status = excluded.status,
      source = excluded.source, epoch = excluded.epoch, cursor = excluded.cursor, time_us = excluded.time_us,
      origin_us = excluded.origin_us,
      inactive_us = CASE
        WHEN excluded.active = 0 THEN CASE WHEN ${mark} > excluded.inactive_us THEN ${mark} ELSE excluded.inactive_us END
        WHEN account_state.active = 0 AND NOT ${held} AND excluded.origin_us <= ${mark} THEN excluded.origin_us - 1
        ELSE ${mark} END,
      held = CASE WHEN account_state.held = 2 THEN 2
        WHEN excluded.active = 0 AND (${moved} = 1 OR ${held}) THEN 1 ELSE 0 END
    WHERE (${crossing} OR excluded.cursor > account_state.cursor)
      AND NOT (excluded.active = 1 AND account_state.held = 2)
      AND NOT (excluded.active = 1 AND ${held}
        AND (excluded.origin_us IS NULL OR excluded.origin_us <= ${mark}))`,
      )
      .bind(
        u.did,
        u.active ? 1 : 0,
        u.active ? null : (u.status ?? "inactive"),
        config.orderedSource?.source ?? "jetstream",
        epoch,
        u.cursor,
        u.timeUs,
        u.originUs ?? null,
        u.active ? null : (u.originUs ?? u.timeUs),
        ...(eligible(u) ? [] : [u.did, ...knownChecks.map(() => u.did)]),
      ),
  ));
  const token = moderationDirtyToken();
  const dids = [...new Set(updates.map((u) => u.did))];
  for (let i = 0; i < dids.length; i += 50) {
    const chunk = dids.slice(i, i + 50);
    stmts.push(
      db
        .prepare(
          `INSERT INTO moderation_dirty (token, subject)
          SELECT CAST(? AS TEXT), did FROM account_state WHERE did IN (${chunk.map(() => "?").join(",")})
          ON CONFLICT(token, subject) DO NOTHING`,
        )
        .bind(token, ...chunk),
    );
  }
  stmts.push(...flushModerationDirtyStatements(db, config, token));
  return stmts;
}

/** Derived action state is rebuilt inside canonical record projection. Keeping
 * each record separately means deleting one of two equal actions does not undo
 * the other. Updates retract the OLD subject/value as well as applying the new.
 * Only subjects touched by this batch are rebuilt. */
export function actionProjectionStatements(
  db: Database,
  events: IngestEvent[],
  config: ContrailConfig,
): Statement[] {
  const actions = events.filter(
    (e) =>
      e.collection === MODERATION_ACTION_NSID &&
      config.moderation?.moderators.includes(e.did),
  );
  if (!actions.length) return [];
  const token = moderationDirtyToken();
  const stmts: Statement[] = [];
  for (const e of actions) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO moderation_dirty (token, subject)
          SELECT DISTINCT CAST(? AS TEXT), subject FROM moderation_actions WHERE uri = ? AND src = ?
          ON CONFLICT(token, subject) DO NOTHING`,
        )
        .bind(token, e.uri, e.did),
      db.prepare("DELETE FROM moderation_actions WHERE uri = ?").bind(e.uri),
    );
    const a = e.record ? parseModerationAction(JSON.parse(e.record)) : null;
    if (!a || e.operation === "delete") continue;
    stmts.push(...markModerationDirtyStatements(db, token, [a.subject]));
    // Clamp to the source's observation time rather than projection time so
    // re-projecting the same event keeps its cts stable.
    const observedMs = e.source?.time_us ? Math.floor(e.source.time_us / 1000) : Date.now();
    const cts = Math.min(Date.parse(a.createdAt), observedMs, Date.now());
    const exp = a.expiresAt ? Math.floor(Date.parse(a.expiresAt) / 1000) : null;
    stmts.push(
      db
        .prepare(
          `INSERT INTO moderation_actions (uri, src, subject, action, cid, exp, cts)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          e.uri,
          e.did,
          a.subject,
          a.action,
          a.subjectCid ?? null,
          exp,
          cts,
        ),
    );
  }
  stmts.push(...flushModerationDirtyStatements(db, config, token));
  return stmts;
}
