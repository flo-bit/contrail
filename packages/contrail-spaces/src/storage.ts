import type { ContrailConfig, Database, Statement } from "@atmo-dev/contrail";
import { getDialect } from "@atmo-dev/contrail";
import {
  createTogether,
  deleteIsolatedScope,
  initIsolatedProjection,
} from "./isolated-projection";
import {
  constantTimeEqual,
  decryptJson,
  deriveNotifyToken,
  encryptJson,
  type EncryptedValue,
} from "./crypto";
import type { StoredSpaceCredential } from "./protocol";
import { anonymousGuard, checkpointPolicy, denialStatements, writerClock, type AnonymousFence } from "./anonymous";
import { parseSpaceUri, spaceProjectionKey } from "./uri";
import { isSpacePolicyKind, type SpacePolicyKind } from "./policy";

/** `active` syncs. `idle` has no credential because nobody could renew it:
 * not a refusal, so its data stays readable to people with a live grant and
 * the next authorization or renewal makes it active again. `paused` was
 * refused by its authority (or its policy failed); it is retried with
 * backoff. `hidden` was deleted. */
export type WatchStatus = "active" | "idle" | "paused" | "hidden";

export interface SpaceWatch {
  spaceUri: string;
  authorityDid: string;
  spaceType: string;
  generation: number;
  status: WatchStatus;
  registrationExpiresAt: string | null;
  registrationPdsUrl: string | null;
  nextReconcileAt: number;
  lastReconciledAt: number | null;
  lastError: string | null;
  /** Last authority space revision whose writer updates were all processed. */
  spaceRev: string | null;
  /** Consecutive failed reconciliations, for Space-level backoff. */
  consecutiveFailures: number;
  lastFullReconcileAt: number | null;
  /** How this Space's access is decided, chosen when it was first connected. */
  policy: SpacePolicyKind | null;
  /** The verified published policy lets anyone read. */
  publicRead: boolean;
  /** A writer's copy is being rewritten over several transactions and is not
   * yet whole. Nothing in this Space may be served until it is. */
  rebuilding: boolean;
  /** How many such rewrites have started. A read that began under one number
   * and ends under another may have seen half of one. */
  rebuilds: number;
}

const WATCH_COLUMNS = watchColumns();
function watchColumns(alias = "spaces_watches"): string {
  const prefix = `${alias}.`;
  return [
    "space_uri",
    "authority_did",
    "space_type",
    "generation",
    "status",
    "registration_expires_at",
    "registration_pds_url",
    "next_reconcile_at",
    "last_reconciled_at",
    "last_error",
    "space_rev",
    "consecutive_failures",
    "last_full_reconcile_at",
    "policy",
    "public_read",
    "rebuilds",
  ]
    .map((column) => prefix + column)
    .concat(
      // One seek of the partial index; no row unless a rewrite is under way.
      `EXISTS (SELECT 1 FROM spaces_repo_state rebuilding
        WHERE rebuilding.space_uri = ${prefix}space_uri
          AND rebuilding.space_generation = ${prefix}generation
          AND rebuilding.incomplete = 1) AS rebuilding`,
    )
    .join(", ");
}

export interface SpaceRepoState {
  spaceUri: string;
  spaceGeneration: number;
  repoDid: string;
  pdsUrl: string;
  rev: string;
  ltHash: Uint8Array;
  commitHash: Uint8Array;
  /** The stored copy is part-way through a rewrite: it is not the repo at any
   * revision. `rev` and the hashes are empty and match nothing. Only a full
   * recovery may follow, never an incremental read. */
  incomplete: boolean;
}

/** A writer whose repo host could not be synchronized. This also serves as the
 * retry list for incremental reconciliation, which no longer lists every
 * writer on every pass. */
export interface SpaceRepoFailure {
  repoDid: string;
  failures: number;
  retryAfter: number;
  lastError: string;
}

/** One snapshot for this initialization only. SQLite stores CREATE statements
 * without IF NOT EXISTS. Require an exact match otherwise: missing objects,
 * older definitions and even formatting differences take the usual idempotent
 * DDL path. Never infer anything about grants or data from this snapshot. */
async function existingCreates(db: Database, format: string) {
  if (getDialect(db).engine !== "sqlite")
    return Object.assign(() => false, { staged: await incompatibleLayout(db, format) });
  const { results } = await db
    .prepare(
      `SELECT name, sql FROM sqlite_master
       WHERE type IN ('table', 'index') AND sql IS NOT NULL
         AND (tbl_name GLOB 'spaces_*' OR tbl_name GLOB 'isolated_*' OR tbl_name IN
           ('groups_spaces','groups_hosts','groups_proofs','groups_acceptances','groups_refusals'))`,
    )
    .all<{ name: string; sql: string }>();
  // The format marker is the name of the existing writer index, not another
  // table or a migration. Check before any DDL, even if the old DB is empty.
  if (results.length && !results.some(({ name }) => name === format))
    throw new SpacesStorageLayoutError();
  const definitions = new Set(results.map(({ sql }) => sql));
  return Object.assign(
    (sql: string) => definitions.has(sql.replace(" IF NOT EXISTS", "")),
    {
      staged: results.some(({ sql }) =>
        /\b(visible_writer_generation|partition_generation)\b/.test(sql),
      ),
    },
  );
}

/** Thrown before any writes when a database has an incompatible projection format. */
export class SpacesStorageLayoutError extends Error {
  constructor() {
    super(
      "This database holds an incompatible or staged-generation Spaces layout of an older " +
        "@atmo-dev/contrail-spaces. This version keeps one copy per writer and " +
        "does not convert or modify it. Point this version at a new, empty " +
        "database and authorize the Spaces again; keep the old database " +
        "untouched to roll back to the old version.",
    );
    this.name = "SpacesStorageLayoutError";
  }
}

async function incompatibleLayout(db: Database, format: string): Promise<boolean> {
  const rows = await db
    .prepare(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND (
         (table_name = 'spaces_repo_state' AND column_name = 'visible_writer_generation') OR
         (table_name LIKE 'isolated!_%' ESCAPE '!' AND column_name = 'partition_generation') OR
         (table_name ~ '^(spaces|isolated)_' AND NOT EXISTS (
           SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = '${format}'
         ))) LIMIT 1`,
    )
    .all<{ column_name: string }>();
  return (rows.results ?? []).length > 0;
}

export async function initSpacesStorage(
  db: Database,
  projection: ContrailConfig,
  orders: import("./isolated-projection").SpaceOrders = {},
): Promise<void> {
  const config = Object.entries(projection.collections).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([short, { collection }]) => [short, collection ?? short, orders[collection ?? short]?.version ?? null]);
  for (const [nsid, order] of Object.entries(orders)) {
    if (!config.some(([, name]) => name === nsid) || !Number.isSafeInteger(order.version) || order.version < 1)
      throw new TypeError("invalid Space order configuration");
  }
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(config)));
  // v5 uses '#' instead of NUL in projection keys and credential contexts.
  // Refuse v4 even when the collections match. Keep the name within PostgreSQL's 63 bytes.
  const format = "idx_isolated_writer_v5_" + Array.from(new Uint8Array(hash, 0, 20), byte => byte.toString(16).padStart(2, "0")).join("");
  const exists = await existingCreates(db, format);
  if (exists.staged) throw new SpacesStorageLayoutError();
  await initIsolatedProjection(db, projection, exists, orders, format);
  const bigint = db.dialect?.bigintType ?? "INTEGER";
  // PostgreSQL has no BLOB. SQLite keeps it, so its DDL still matches the
  // catalog snapshot above.
  const bytes = getDialect(db).engine === "postgres" ? "BYTEA" : "BLOB";
  const statements = [
    `CREATE TABLE IF NOT EXISTS spaces_transaction_guard (
      ok INTEGER NOT NULL CONSTRAINT spaces_sync_fence CHECK (ok = 1)
    )`,
    `CREATE TABLE IF NOT EXISTS spaces_watches (
      space_uri TEXT PRIMARY KEY,
      authority_did TEXT NOT NULL,
      space_type TEXT NOT NULL,
      generation INTEGER NOT NULL,
      status TEXT NOT NULL,
      registration_expires_at TEXT,
      registration_pds_url TEXT,
      next_reconcile_at ${bigint} NOT NULL,
      last_reconciled_at ${bigint},
      last_error TEXT,
      space_rev TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_full_reconcile_at ${bigint},
      policy TEXT,
      public_read INTEGER NOT NULL DEFAULT 0,
      rebuilds INTEGER NOT NULL DEFAULT 0,
      created_at ${bigint} NOT NULL,
      updated_at ${bigint} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_spaces_watches_due
      ON spaces_watches(status, next_reconcile_at)`,
    `CREATE TABLE IF NOT EXISTS spaces_direct_grants (
      space_uri TEXT NOT NULL, generation INTEGER NOT NULL, attempt TEXT NOT NULL,
      edition TEXT, expires_at ${bigint}, writer_token TEXT, epoch INTEGER, policy_cid TEXT,
      PRIMARY KEY (space_uri, generation)
    )`,
    `CREATE TABLE IF NOT EXISTS spaces_writer_clock (
      space_uri TEXT NOT NULL, generation INTEGER NOT NULL,
      token TEXT NOT NULL,
      PRIMARY KEY (space_uri, generation)
    )`,
    `CREATE TABLE IF NOT EXISTS spaces_anonymous (
      space_uri TEXT NOT NULL, generation INTEGER NOT NULL,
      epoch INTEGER NOT NULL DEFAULT 0,
      repo_rev TEXT, repo_hash ${bytes}, policy_cid TEXT,
      PRIMARY KEY (space_uri, generation)
    )`,
    `CREATE TABLE IF NOT EXISTS spaces_repo_state (
      space_uri TEXT NOT NULL,
      space_generation INTEGER NOT NULL,
      repo_did TEXT NOT NULL,
      pds_url TEXT NOT NULL,
      rev TEXT NOT NULL,
      lt_hash ${bytes} NOT NULL,
      commit_hash ${bytes} NOT NULL,
      incomplete INTEGER NOT NULL DEFAULT 0,
      updated_at ${bigint} NOT NULL,
      PRIMARY KEY (space_uri, space_generation, repo_did)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_spaces_repo_incomplete
      ON spaces_repo_state(space_uri, space_generation) WHERE incomplete = 1`,
    `CREATE TABLE IF NOT EXISTS spaces_repo_failures (
      space_uri TEXT NOT NULL,
      space_generation INTEGER NOT NULL,
      repo_did TEXT NOT NULL,
      failures INTEGER NOT NULL,
      retry_after ${bigint} NOT NULL,
      last_error TEXT NOT NULL,
      updated_at ${bigint} NOT NULL,
      PRIMARY KEY (space_uri, space_generation, repo_did)
    )`,
    `CREATE TABLE IF NOT EXISTS spaces_authority_sync (
      space_uri TEXT PRIMARY KEY,
      space_generation INTEGER NOT NULL,
      synced_at ${bigint} NOT NULL,
      certified_rev TEXT NOT NULL,
      required_rev TEXT,
      repo_rev TEXT NOT NULL,
      repo_hash ${bytes} NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS spaces_access_leases (
      user_did TEXT NOT NULL,
      space_uri TEXT NOT NULL,
      space_generation INTEGER NOT NULL,
      expires_at ${bigint} NOT NULL,
      evidence TEXT NOT NULL,
      created_at ${bigint} NOT NULL,
      PRIMARY KEY (user_did, space_uri, space_generation)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_spaces_access_expiry
      ON spaces_access_leases(expires_at)`,
    // Counts the application's revocations per person and Space, so an
    // authorization that started before one cannot save a grant after it.
    `CREATE TABLE IF NOT EXISTS spaces_access_revocations (
      user_did TEXT NOT NULL,
      space_uri TEXT NOT NULL,
      counter ${bigint} NOT NULL,
      revoked_at ${bigint} NOT NULL,
      PRIMARY KEY (user_did, space_uri)
    )`,
    `CREATE TABLE IF NOT EXISTS spaces_credentials (
      space_uri TEXT NOT NULL,
      space_generation INTEGER NOT NULL,
      viewer_did TEXT NOT NULL,
      encrypted_value TEXT NOT NULL,
      expires_at ${bigint} NOT NULL,
      updated_at ${bigint} NOT NULL,
      PRIMARY KEY (space_uri, space_generation)
    )`,
    // Public names of people seen in private Spaces. Kept beside the private
    // projection so that naming a member never writes to a public index.
    `CREATE TABLE IF NOT EXISTS spaces_people (
      did TEXT PRIMARY KEY,
      handle TEXT,
      display_name TEXT,
      avatar_cid TEXT,
      avatar_mime TEXT,
      fetched_at ${bigint} NOT NULL
    )`,
    // The owner's copy of a memberspace's member list, as last read with the
    // owner's own session. The whole list is served to the owner only; a
    // member can be told of their own entry (`listSpaces({ includeInvited })`).
    `CREATE TABLE IF NOT EXISTS spaces_member_lists (
      space_uri TEXT PRIMARY KEY,
      capped INTEGER NOT NULL,
      fetched_at ${bigint} NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS spaces_members (
      space_uri TEXT NOT NULL,
      did TEXT NOT NULL,
      can_read INTEGER NOT NULL,
      can_write INTEGER NOT NULL,
      PRIMARY KEY (space_uri, did)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_spaces_members_did
      ON spaces_members(did, space_uri)`,
    `CREATE TABLE IF NOT EXISTS spaces_sync_leases (
      space_uri TEXT NOT NULL,
      space_generation INTEGER NOT NULL,
      repo_did TEXT NOT NULL,
      owner TEXT NOT NULL,
      expires_at ${bigint} NOT NULL,
      PRIMARY KEY (space_uri, space_generation, repo_did)
    )`,
  ];
  await createTogether(
    db,
    statements.filter((sql) => !exists(sql)),
  );
}

function rowToWatch(row: Record<string, unknown>): SpaceWatch {
  return {
    spaceUri: String(row.space_uri),
    authorityDid: String(row.authority_did),
    spaceType: String(row.space_type),
    generation: Number(row.generation),
    status: String(row.status) as WatchStatus,
    registrationExpiresAt:
      row.registration_expires_at === null
        ? null
        : String(row.registration_expires_at),
    registrationPdsUrl:
      row.registration_pds_url == null
        ? null
        : String(row.registration_pds_url),
    nextReconcileAt: Number(row.next_reconcile_at),
    lastReconciledAt:
      row.last_reconciled_at === null ? null : Number(row.last_reconciled_at),
    lastError: row.last_error === null ? null : String(row.last_error),
    spaceRev: row.space_rev == null ? null : String(row.space_rev),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    lastFullReconcileAt:
      row.last_full_reconcile_at == null
        ? null
        : Number(row.last_full_reconcile_at),
    policy: isSpacePolicyKind(row.policy) ? row.policy : null,
    publicRead: Number(row.public_read ?? 0) === 1,
    rebuilding: Number(row.rebuilding ?? 0) === 1 || row.rebuilding === true,
    rebuilds: Number(row.rebuilds ?? 0),
  };
}

function watchStatement(db: Database, spaceUri: string) {
  return db.prepare(`SELECT ${WATCH_COLUMNS} FROM spaces_watches WHERE space_uri = ?`).bind(spaceUri);
}

export async function getSpaceWatch(
  db: Database,
  spaceUri: string,
): Promise<SpaceWatch | null> {
  const row = await watchStatement(db, spaceUri).first<Record<string, unknown>>();
  return row ? rowToWatch(row) : null;
}

export async function ensureSpaceWatch(
  db: Database,
  input: {
    spaceUri: string;
    reconcileAt?: number;
    expectedGeneration?: number;
    anonymous?: AnonymousFence;
    /** The decision made for this Space. Kept once made: a different one is
     * the caller's to refuse (`PolicyChanged`). */
    policy?: SpacePolicyKind;
    publicRead?: boolean;
  },
): Promise<SpaceWatch> {
  const parsed = parseSpaceUri(input.spaceUri);
  const now = Date.now();
  const ensure = db
    .prepare(
      `INSERT INTO spaces_watches
       (space_uri, authority_did, space_type, generation, status,
        next_reconcile_at, policy, public_read, created_at, updated_at)
     VALUES (?, ?, ?, 1, 'active', ?, ?, ?, ?, ?)
     ON CONFLICT(space_uri) DO UPDATE SET
       authority_did = excluded.authority_did,
       space_type = excluded.space_type,
       status = CASE WHEN spaces_watches.status = 'hidden'
         THEN spaces_watches.status ELSE 'active' END,
       next_reconcile_at = CASE WHEN spaces_watches.next_reconcile_at < excluded.next_reconcile_at
         THEN spaces_watches.next_reconcile_at ELSE excluded.next_reconcile_at END,
       policy = CASE WHEN spaces_watches.status = 'hidden'
         THEN spaces_watches.policy ELSE COALESCE(spaces_watches.policy, excluded.policy) END,
       public_read = CASE WHEN spaces_watches.status = 'hidden' OR ? = 0
         THEN spaces_watches.public_read ELSE excluded.public_read END,
       updated_at = excluded.updated_at
     WHERE spaces_watches.generation = COALESCE(?, spaces_watches.generation)`,
    )
    .bind(
      input.spaceUri,
      parsed.authorityDid,
      parsed.type,
      input.reconcileAt ?? now,
      input.policy ?? null,
      input.publicRead ? 1 : 0,
      now,
      now,
      input.publicRead === undefined ? 0 : 1,
      input.expectedGeneration ?? null,
    );
  let watch: SpaceWatch | null;
  if (input.anonymous && db.dialect === undefined) {
    const statements = [
      ...anonymousGuard(db, input.spaceUri, input.anonymous), ensure, watchStatement(db, input.spaceUri),
    ];
    const result = await db.batch(statements);
    // Wrappers can omit dialect and still return only write metadata. The
    // guard and upsert already committed: repeat only the read in that case.
    const rows = result?.[statements.length - 1]?.results;
    watch = Array.isArray(rows)
      ? (rows[0] ? rowToWatch(rows[0]) : null)
      : await getSpaceWatch(db, input.spaceUri);
  } else {
    if (input.anonymous) await db.batch([...anonymousGuard(db, input.spaceUri, input.anonymous), ensure]);
    else await ensure.run();
    watch = await getSpaceWatch(db, input.spaceUri);
  }
  if (!watch) throw new Error("Could not retain Space watch");
  if (input.expectedGeneration !== undefined && watch.generation !== input.expectedGeneration)
    throw new Error("Space generation changed during authorization");
  if (watch.status === "hidden") {
    throw new Error("Deleted Space requires explicit rediscovery");
  }
  return watch;
}

export async function rediscoverSpace(
  db: Database,
  spaceUri: string,
  decision: { policy?: SpacePolicyKind; publicRead?: boolean; expectedGeneration?: number } = {},
): Promise<SpaceWatch> {
  const parsed = parseSpaceUri(spaceUri);
  const hidden = await getSpaceWatch(db, spaceUri);
  if (!hidden || hidden.status !== "hidden") {
    throw new Error("Only a previously deleted Space can be rediscovered");
  }
  const now = Date.now();
  // hideDeletedSpace already advanced the generation before making the watch
  // hidden. Rediscovery activates that fresh, empty generation exactly once.
  const nextGeneration = decision.expectedGeneration ?? hidden.generation;
  if (nextGeneration !== hidden.generation)
    throw new Error("Space generation changed during rediscovery");
  await db
    .prepare(
      `UPDATE spaces_watches SET
       authority_did = ?, space_type = ?, generation = ?, status = 'active',
       registration_expires_at = NULL, registration_pds_url = NULL, next_reconcile_at = ?,
       last_reconciled_at = NULL, last_error = NULL, space_rev = NULL,
       consecutive_failures = 0, last_full_reconcile_at = NULL,
       policy = ?, public_read = ?, updated_at = ?
     WHERE space_uri = ? AND generation = ? AND status = 'hidden'`,
    )
    .bind(
      parsed.authorityDid,
      parsed.type,
      nextGeneration,
      now,
      decision.policy ?? null,
      decision.publicRead ? 1 : 0,
      now,
      spaceUri,
      hidden.generation,
    )
    .run();
  const watch = await getSpaceWatch(db, spaceUri);
  if (
    !watch ||
    watch.status !== "active" ||
    watch.generation !== nextGeneration
  ) {
    throw new Error(
      "Concurrent Space rediscovery changed the watch generation",
    );
  }
  return watch;
}

/** Spaces a user owns or was granted read access to in the watch's current
 * generation, active or idle. With `includeLapsed`, a grant that has expired
 * still lists its Space, and so does a paused Space: candidates to authorize
 * again, never a permission to read. */
export async function listConnectedSpaceWatches(
  db: Database,
  input: {
    userDid: string;
    cursor?: string;
    limit: number;
    now?: number;
    includeLapsed?: boolean;
    spaceType?: string;
  },
): Promise<Array<SpaceWatch & { leaseExpiresAt: number | null }>> {
  const limit = Math.max(1, Math.min(201, Math.trunc(input.limit)));
  const rows = await db
    .prepare(
      `SELECT ${watchColumns("watch")},
            (SELECT MAX(access.expires_at) FROM spaces_access_leases access
             WHERE access.space_uri = watch.space_uri
               AND access.space_generation = watch.generation
               AND access.user_did = ?) AS lease_expires_at
     FROM spaces_watches watch
     WHERE watch.status IN (${input.includeLapsed ? "'active', 'idle', 'paused'" : "'active', 'idle'"})
       AND watch.space_uri > ?
       AND (? = '' OR watch.space_type = ?)
       AND (
         watch.authority_did = ?
         OR EXISTS (
           SELECT 1 FROM spaces_access_leases access
           WHERE access.space_uri = watch.space_uri
             AND access.space_generation = watch.generation
             AND access.user_did = ? AND access.expires_at > ?
         )
       )
     ORDER BY watch.space_uri
     LIMIT ?`,
    )
    .bind(
      input.userDid,
      input.cursor ?? "",
      input.spaceType ?? "",
      input.spaceType ?? "",
      input.userDid,
      input.userDid,
      input.includeLapsed ? 0 : (input.now ?? Date.now()),
      limit,
    )
    .all<Record<string, unknown>>();
  return (rows.results ?? []).map((row) => ({
    ...rowToWatch(row),
    leaseExpiresAt:
      row.lease_expires_at == null ? null : Number(row.lease_expires_at),
  }));
}

/** Only active watches consume cron slots. Explicit demand wakes lapsed watches. */
export async function listDueWatches(
  db: Database,
  now: number,
  limit: number,
): Promise<SpaceWatch[]> {
  const rows = await db
    .prepare(
      `SELECT ${WATCH_COLUMNS}
     FROM spaces_watches
     WHERE status = 'active'
       AND next_reconcile_at <= ?
     ORDER BY next_reconcile_at, space_uri LIMIT ?`,
    )
    .bind(now, limit)
    .all<Record<string, unknown>>();
  return (rows.results ?? []).map(rowToWatch);
}

/** Patch only the supplied watch columns in a single statement, avoiding
 * read-modify-write races between concurrent authorization and reconciliation. */
export async function updateWatch(
  db: Database,
  spaceUri: string,
  input: {
    registrationExpiresAt?: string | null;
    registrationPdsUrl?: string | null;
    nextReconcileAt?: number;
    reconciledAt?: number | null;
    error?: string | null;
    status?: WatchStatus;
    consecutiveFailures?: number;
    fullReconciledAt?: number | null;
    publicRead?: boolean;
    anonymous?: AnonymousFence;
    /** Ignore stale work from a prior deletion/rediscovery generation. */
    expectedGeneration?: number;
    expectedStatus?: WatchStatus;
  },
  /** Statements to commit in the same transaction, before the update. */
  alongside: Statement[] = [],
): Promise<void> {
  const sets: string[] = [];
  const bindings: unknown[] = [];
  if (input.registrationExpiresAt !== undefined) {
    sets.push("registration_expires_at = ?");
    bindings.push(input.registrationExpiresAt);
  }
  if (input.registrationPdsUrl !== undefined) {
    sets.push("registration_pds_url = ?");
    bindings.push(input.registrationPdsUrl);
  }
  if (input.nextReconcileAt !== undefined) {
    sets.push("next_reconcile_at = ?");
    bindings.push(input.nextReconcileAt);
  }
  if (input.reconciledAt !== undefined) {
    sets.push("last_reconciled_at = ?");
    bindings.push(input.reconciledAt);
  }
  if (input.error !== undefined) {
    sets.push("last_error = ?");
    bindings.push(input.error);
  }
  if (input.status !== undefined) {
    sets.push("status = ?");
    bindings.push(input.status);
  }
  if (input.consecutiveFailures !== undefined) {
    sets.push("consecutive_failures = ?");
    bindings.push(input.consecutiveFailures);
  }
  if (input.fullReconciledAt !== undefined) {
    sets.push("last_full_reconcile_at = ?");
    bindings.push(input.fullReconciledAt);
  }
  if (input.publicRead !== undefined) {
    sets.push("public_read = ?");
    bindings.push(input.publicRead ? 1 : 0);
  }
  sets.push("updated_at = ?");
  bindings.push(Date.now());
  const guards = ["space_uri = ?"];
  bindings.push(spaceUri);
  if (input.expectedGeneration !== undefined) {
    guards.push("generation = ?");
    bindings.push(input.expectedGeneration);
  }
  if (input.expectedStatus !== undefined) {
    guards.push("status = ?");
    bindings.push(input.expectedStatus);
  }
  const update = db
    .prepare(
      `UPDATE spaces_watches SET ${sets.join(", ")} WHERE ${guards.join(" AND ")}`,
    )
    .bind(...bindings);
  if (input.anonymous) {
    await db.batch([...anonymousGuard(db, spaceUri, input.anonymous), ...alongside, update]);
  } else if (input.status === "paused" || input.publicRead === false) {
    const generation = input.expectedGeneration ?? (await getSpaceWatch(db, spaceUri))?.generation;
    if (generation !== undefined) await db.batch([...denialStatements(db, spaceUri, generation), ...alongside, update]);
    else if (alongside.length) throw new Error("Space watch update has nothing to commit with");
  } else if (alongside.length) await db.batch([...alongside, update]);
  else await update.run();
}

function credentialContext(spaceUri: string, generation: number): string {
  return `contrail-spaces:credential:${spaceProjectionKey(spaceUri, generation)}`;
}

function notifyTokenContext(spaceUri: string, generation: number): string {
  return `contrail-spaces:notify:${spaceProjectionKey(spaceUri, generation)}`;
}

/** Derive the deterministic per-(Space, generation) webhook registration token
 * from the encryption key without writing database rows before authorization. */
export async function spaceNotifyToken(input: {
  spaceUri: string;
  generation: number;
  encryptionKey: string;
}): Promise<string> {
  return deriveNotifyToken(
    input.encryptionKey,
    notifyTokenContext(input.spaceUri, input.generation),
  );
}

export async function verifyNotifyToken(input: {
  spaceUri: string;
  generation: number;
  token: string;
  encryptionKey: string;
}): Promise<boolean> {
  if (!input.token) return false;
  const expected = await spaceNotifyToken(input);
  return constantTimeEqual(expected, input.token);
}

export async function saveCredential(
  db: Database,
  input: {
    spaceUri: string;
    generation: number;
    viewerDid: string;
    credential: StoredSpaceCredential;
    encryptionKey: string;
    anonymous?: AnonymousFence;
    /** A personal exchange need not replace a healthy shared transport. */
    replaceBefore?: number;
  },
): Promise<void> {
  const encrypted = await encryptJson(
    input.credential,
    input.encryptionKey,
    credentialContext(input.spaceUri, input.generation),
  );
  const save = db
    .prepare(
      `INSERT INTO spaces_credentials
       (space_uri, space_generation, viewer_did, encrypted_value, expires_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM spaces_watches WHERE space_uri = ?
       AND (generation <> ? OR status = 'hidden'))
     ON CONFLICT(space_uri, space_generation) DO UPDATE SET
       viewer_did = excluded.viewer_did,
       encrypted_value = excluded.encrypted_value,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at
       ${input.replaceBefore === undefined ? "" : `WHERE spaces_credentials.expires_at <= ?
         AND spaces_credentials.expires_at < excluded.expires_at`}`,
    )
    .bind(
      input.spaceUri,
      input.generation,
      input.viewerDid,
      JSON.stringify(encrypted),
      input.credential.expiresAt,
      Date.now(),
      input.spaceUri,
      input.generation,
      ...(input.replaceBefore === undefined ? [] : [input.replaceBefore]),
    );
  if (input.anonymous) await db.batch([...anonymousGuard(db, input.spaceUri, input.anonymous), save]);
  else await save.run();
}

export async function loadCredential(
  db: Database,
  input: { spaceUri: string; generation: number; encryptionKey: string },
): Promise<{
  viewerDid: string;
  credential: StoredSpaceCredential;
  /** Opaque compare-and-delete token; never expose it to a caller. */
  encryptedValue: string;
} | null> {
  const row = await db
    .prepare(
      `SELECT viewer_did, encrypted_value, expires_at FROM spaces_credentials
     WHERE space_uri = ? AND space_generation = ?`,
    )
    .bind(input.spaceUri, input.generation)
    .first<{
      viewer_did: string;
      encrypted_value: string;
      expires_at: number;
    }>();
  if (!row || Number(row.expires_at) <= Date.now()) return null;
  const credential = await decryptJson<StoredSpaceCredential>(
    JSON.parse(row.encrypted_value) as EncryptedValue,
    input.encryptionKey,
    credentialContext(input.spaceUri, input.generation),
  );
  if (credential.expiresAt <= Date.now()) return null;
  return {
    viewerDid: row.viewer_did,
    credential,
    encryptedValue: row.encrypted_value,
  };
}

/** Invalidate only the credential that failed, not a concurrent replacement.
 * The credential was bought with one person's delegation, and its revocation
 * says that person lost access, not that the Space is gone: their grant is
 * dropped and an active Space goes idle until someone else's authorization
 * or a renewal buys a new one. Leaving `active` fences in-flight projection
 * writes without purging verified content. */
export async function invalidateRevokedCredential(
  db: Database,
  input: { spaceUri: string; generation: number; encryptedValue: string },
): Promise<void> {
  const matches = `EXISTS (
    SELECT 1 FROM spaces_credentials credential
    WHERE credential.space_uri = ? AND credential.space_generation = ?
      AND credential.encrypted_value = ?
  )`;
  const bindings = [input.spaceUri, input.generation, input.encryptedValue];
  await db.batch([
    ...denialStatements(db, input.spaceUri, input.generation, input.encryptedValue),
    db
      .prepare(
        `UPDATE spaces_watches SET
       status = CASE WHEN status = 'active' THEN 'idle' ELSE status END,
       last_error = 'Space credential revoked; reauthorization required', updated_at = ?
       WHERE space_uri = ? AND generation = ? AND ${matches}`,
      )
      .bind(Date.now(), input.spaceUri, input.generation, ...bindings),
    db
      .prepare(
        `DELETE FROM spaces_access_leases
       WHERE space_uri = ? AND space_generation = ? AND user_did = (
         SELECT viewer_did FROM spaces_credentials
         WHERE space_uri = ? AND space_generation = ? AND encrypted_value = ?
       )`,
      )
      .bind(input.spaceUri, input.generation, ...bindings),
    db
      .prepare(
        `DELETE FROM spaces_sync_leases
       WHERE space_uri = ? AND space_generation = ? AND ${matches}`,
      )
      .bind(input.spaceUri, input.generation, ...bindings),
    db
      .prepare(
        `DELETE FROM spaces_credentials
       WHERE space_uri = ? AND space_generation = ? AND encrypted_value = ?`,
      )
      .bind(...bindings),
  ]);
}

/** Save a read grant, unless the application revoked this person's access
 * to the Space after `revocationsSeen` was read (`loadRevocationCounter`, read
 * before asking the authority). Returns whether the grant was saved. */
export async function saveAccessLease(
  db: Database,
  input: {
    userDid: string;
    spaceUri: string;
    generation: number;
    expiresAt: number;
    /** Opaque grant identity; use a fresh token for every authorization. */
    evidence?: string;
    revocationsSeen?: number;
  },
): Promise<boolean> {
  const now = Date.now();
  const evidence = input.evidence ?? crypto.randomUUID();
  // One statement: a revocation committed before it wins, one after it
  // deletes the grant it wrote.
  const saved = await db
    .prepare(
      `INSERT INTO spaces_access_leases
       (user_did, space_uri, space_generation, expires_at, evidence, created_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM spaces_watches WHERE space_uri = ?
       AND (generation <> ? OR status = 'hidden'))
     AND NOT EXISTS (
       SELECT 1 FROM spaces_access_revocations revocation
       WHERE revocation.user_did = ? AND revocation.space_uri = ?
         AND revocation.counter > ?
     )
     ON CONFLICT(user_did, space_uri, space_generation) DO UPDATE SET
       expires_at = excluded.expires_at, evidence = excluded.evidence,
       created_at = excluded.created_at RETURNING evidence`,
    )
    .bind(
      input.userDid,
      input.spaceUri,
      input.generation,
      input.expiresAt,
      evidence,
      now,
      input.spaceUri,
      input.generation,
      input.userDid,
      input.spaceUri,
      input.revocationsSeen ?? Number.MAX_SAFE_INTEGER,
    )
    .first<{ evidence: string }>();
  return saved?.evidence === evidence;
}

/** How many times the application revoked this person's access to the
 * Space. Read before an authorization asks the authority. */
export async function loadRevocationCounter(
  db: Database,
  input: { userDid: string; spaceUri: string },
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT counter FROM spaces_access_revocations
     WHERE user_did = ? AND space_uri = ?`,
    )
    .bind(input.userDid, input.spaceUri)
    .first<{ counter: number }>();
  return Number(row?.counter ?? 0);
}

/** Snapshot the current read grant before an authorization request. Its opaque
 * evidence token lets a delayed denial preserve a concurrently replaced grant. */
export async function loadAccessLease(
  db: Database,
  input: {
    userDid: string;
    spaceUri: string;
    generation: number;
    now?: number;
  },
): Promise<{ evidence: string; expiresAt: number; grantedAt: number } | null> {
  return (await loadReadGrant(db, input)).lease;
}

/** Read both fences in one statement. Even a reader allowed by localAccess
 * without a lease must discard an in-flight result on explicit revocation. */
export async function loadReadGrant(db: Database, input: Parameters<typeof loadAccessLease>[1]) {
  const row = await db
    .prepare(
      `WITH live AS (
         SELECT evidence, expires_at, created_at FROM spaces_access_leases
         WHERE user_did = ? AND space_uri = ? AND space_generation = ? AND expires_at > ?
       )
       SELECT live.*, revocations FROM (
         SELECT COALESCE((SELECT counter FROM spaces_access_revocations
           WHERE user_did = ? AND space_uri = ?), 0) AS revocations
       ) AS counters LEFT JOIN live ON 1 = 1`,
    )
    .bind(input.userDid, input.spaceUri, input.generation, input.now ?? Date.now(), input.userDid, input.spaceUri)
    .first<{ evidence: string | null; expires_at: number | null; created_at: number | null; revocations: number }>();
  if (!row) throw new Error("Missing access state");
  // The lease may have expired while the database was answering.
  const lease = row.evidence !== null && Number(row.expires_at) > (input.now ?? Date.now())
    ? {
        evidence: row.evidence,
        expiresAt: Number(row.expires_at),
        grantedAt: Number(row.created_at),
      }
    : null;
  return { lease, revocations: Number(row.revocations) };
}

export async function hasAccessLease(
  db: Database,
  input: {
    userDid: string;
    spaceUri: string;
    generation: number;
    now?: number;
  },
): Promise<boolean> {
  return (await loadAccessLease(db, input)) !== null;
}

/** Revoke only the exact grant observed by the failed authorization request. */
export async function invalidateAccessLease(
  db: Database,
  input: {
    userDid: string;
    spaceUri: string;
    generation: number;
    evidence: string;
  },
): Promise<void> {
  await db
    .prepare(
      `DELETE FROM spaces_access_leases
     WHERE user_did = ? AND space_uri = ? AND space_generation = ? AND evidence = ?`,
    )
    .bind(input.userDid, input.spaceUri, input.generation, input.evidence)
    .run();
}

/** Forget grants of a user that have already run out, after the authority
 * refused them. A grant still running, such as one from a concurrent
 * authorization, is left alone. */
export async function deleteExpiredAccessLeases(
  db: Database,
  input: { userDid: string; spaceUri: string; now?: number },
): Promise<void> {
  await db
    .prepare(
      `DELETE FROM spaces_access_leases
     WHERE user_did = ? AND space_uri = ? AND expires_at <= ?`,
    )
    .bind(input.userDid, input.spaceUri, input.now ?? Date.now())
    .run();
}

/** Drop a user's read grants for a Space, in every generation, and record
 * the revocation so that an authorization already in flight cannot save a
 * new grant after it. For an application that just removed the member
 * itself and need not wait for the grant to lapse. */
export async function revokeAccessLeases(
  db: Database,
  input: { userDid: string; spaceUri: string },
): Promise<void> {
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO spaces_access_revocations (user_did, space_uri, counter, revoked_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(user_did, space_uri) DO UPDATE SET
         counter = spaces_access_revocations.counter + 1,
         revoked_at = excluded.revoked_at`,
      )
      .bind(input.userDid, input.spaceUri, now),
    db
      .prepare(
        `DELETE FROM spaces_access_leases WHERE user_did = ? AND space_uri = ?`,
      )
      .bind(input.userDid, input.spaceUri),
  ]);
}

/** Forget a stored credential that its authority no longer accepts, unless
 * it was replaced meanwhile. The Space is not paused for it. */
export async function dropCredential(
  db: Database,
  input: { spaceUri: string; generation: number; encryptedValue: string },
): Promise<void> {
  await db
    .prepare(
      `DELETE FROM spaces_credentials
     WHERE space_uri = ? AND space_generation = ? AND encrypted_value = ?`,
    )
    .bind(input.spaceUri, input.generation, input.encryptedValue)
    .run();
}

export interface StoredMemberList {
  members: Array<{ did: string; read: boolean; write: boolean }>;
  capped: boolean;
  fetchedAt: number;
}

export async function loadMemberList(
  db: Database,
  spaceUri: string,
): Promise<StoredMemberList | null> {
  const list = await db
    .prepare(
      `SELECT capped, fetched_at FROM spaces_member_lists WHERE space_uri = ?`,
    )
    .bind(spaceUri)
    .first<{ capped: number; fetched_at: number }>();
  if (!list) return null;
  const rows = await db
    .prepare(
      `SELECT did, can_read, can_write FROM spaces_members
     WHERE space_uri = ? ORDER BY did`,
    )
    .bind(spaceUri)
    .all<{ did: string; can_read: number; can_write: number }>();
  return {
    members: (rows.results ?? []).map((row) => ({
      did: String(row.did),
      read: Boolean(row.can_read),
      write: Boolean(row.can_write),
    })),
    capped: Boolean(list.capped),
    fetchedAt: Number(list.fetched_at),
  };
}

/** Replace the stored list. Chunked: a batch is atomic, the whole is not,
 * and a reader between chunks sees a shorter list, never a wrong entry. */
export async function saveMemberList(
  db: Database,
  spaceUri: string,
  list: StoredMemberList,
): Promise<void> {
  const insert = (member: StoredMemberList["members"][number]) =>
    db
      .prepare(
        `INSERT INTO spaces_members (space_uri, did, can_read, can_write)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(space_uri, did) DO UPDATE SET
         can_read = excluded.can_read, can_write = excluded.can_write`,
      )
      .bind(spaceUri, member.did, member.read ? 1 : 0, member.write ? 1 : 0);
  const head = [
    db.prepare(`DELETE FROM spaces_members WHERE space_uri = ?`).bind(spaceUri),
    db
      .prepare(
        `INSERT INTO spaces_member_lists (space_uri, capped, fetched_at)
       VALUES (?, ?, ?)
       ON CONFLICT(space_uri) DO UPDATE SET
         capped = excluded.capped, fetched_at = excluded.fetched_at`,
      )
      .bind(spaceUri, list.capped ? 1 : 0, list.fetchedAt),
  ];
  await db.batch([...head, ...list.members.slice(0, 50).map(insert)]);
  for (let offset = 50; offset < list.members.length; offset += 50) {
    await db.batch(list.members.slice(offset, offset + 50).map(insert));
  }
}

/** Active Spaces whose stored member list names this account as a reader.
 * A hint taken from the owner's last reading of the list, not access. */
export async function listInvitedSpaceWatches(
  db: Database,
  input: { did: string; cursor?: string; limit: number; spaceType?: string },
): Promise<SpaceWatch[]> {
  const rows = await db
    .prepare(
      `SELECT ${watchColumns("watch")}
     FROM spaces_members member
     JOIN spaces_watches watch ON watch.space_uri = member.space_uri
     WHERE member.did = ? AND member.can_read = 1 AND member.space_uri > ?
       AND watch.status IN ('active', 'idle')
       AND watch.policy = 'com.atproto.memberspace.policy'
       AND (? = '' OR watch.space_type = ?)
     ORDER BY member.space_uri LIMIT ?`,
    )
    .bind(
      input.did,
      input.cursor ?? "",
      input.spaceType ?? "",
      input.spaceType ?? "",
      Math.max(1, Math.min(201, Math.trunc(input.limit))),
    )
    .all<Record<string, unknown>>();
  return (rows.results ?? []).map(rowToWatch);
}

export interface StoredSpacePerson {
  did: string;
  handle: string | null;
  displayName: string | null;
  avatarCid: string | null;
  avatarMime: string | null;
  fetchedAt: number;
}

export async function loadSpacePeople(
  db: Database,
  dids: readonly string[],
): Promise<Map<string, StoredSpacePerson>> {
  const found = new Map<string, StoredSpacePerson>();
  for (let offset = 0; offset < dids.length; offset += 90) {
    const chunk = dids.slice(offset, offset + 90);
    const rows = await db
      .prepare(
        `SELECT did, handle, display_name, avatar_cid, avatar_mime, fetched_at
       FROM spaces_people WHERE did IN (${chunk.map(() => "?").join(", ")})`,
      )
      .bind(...chunk)
      .all<Record<string, unknown>>();
    for (const row of rows.results ?? []) {
      const text = (value: unknown) => (value == null ? null : String(value));
      found.set(String(row.did), {
        did: String(row.did),
        handle: text(row.handle),
        displayName: text(row.display_name),
        avatarCid: text(row.avatar_cid),
        avatarMime: text(row.avatar_mime),
        fetchedAt: Number(row.fetched_at),
      });
    }
  }
  return found;
}

export async function saveSpacePeople(
  db: Database,
  people: readonly StoredSpacePerson[],
): Promise<void> {
  if (!people.length) return;
  await db.batch(
    people.map((person) =>
      db
        .prepare(
          `INSERT INTO spaces_people
           (did, handle, display_name, avatar_cid, avatar_mime, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(did) DO UPDATE SET
           handle = excluded.handle, display_name = excluded.display_name,
           avatar_cid = excluded.avatar_cid, avatar_mime = excluded.avatar_mime,
           fetched_at = excluded.fetched_at`,
        )
        .bind(
          person.did,
          person.handle,
          person.displayName,
          person.avatarCid,
          person.avatarMime,
          person.fetchedAt,
        ),
    ),
  );
}

function asBytes(value: unknown, name: string): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value) && value.every((item) => Number.isInteger(item))) {
    return Uint8Array.from(value as number[]);
  }
  throw new Error(`Invalid ${name} bytes in Space checkpoint`);
}

function rowToRepo(row: Record<string, unknown>): SpaceRepoState {
  return {
    spaceUri: String(row.space_uri),
    spaceGeneration: Number(row.space_generation),
    repoDid: String(row.repo_did),
    pdsUrl: String(row.pds_url),
    rev: String(row.rev),
    ltHash: asBytes(row.lt_hash, "LtHash"),
    commitHash: asBytes(row.commit_hash, "commit hash"),
    incomplete: Number(row.incomplete) === 1,
  };
}

const repoStatesStatement = (
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
) =>
  db
    .prepare(
      `SELECT space_uri, space_generation, repo_did, pds_url,
            rev, lt_hash, commit_hash, incomplete
     FROM spaces_repo_state WHERE space_uri = ? AND space_generation = ?`,
    )
    .bind(watch.spaceUri, watch.generation);

export async function listRepoStates(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
): Promise<SpaceRepoState[]> {
  const rows = await repoStatesStatement(db, watch).all<Record<string, unknown>>();
  return (rows.results ?? []).map(rowToRepo);
}

export async function getRepoState(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  repoDid: string,
): Promise<SpaceRepoState | null> {
  const row = await db
    .prepare(
      `SELECT space_uri, space_generation, repo_did, pds_url,
            rev, lt_hash, commit_hash, incomplete
     FROM spaces_repo_state
     WHERE space_uri = ? AND space_generation = ? AND repo_did = ?`,
    )
    .bind(watch.spaceUri, watch.generation, repoDid)
    .first<Record<string, unknown>>();
  return row ? rowToRepo(row) : null;
}

/** Commit checkpoint metadata after projection statements in the same batch.
 * A checkpoint says the stored copy is the whole repo at `rev`, so it also
 * ends a rewrite. */
export function saveRepoStateStatement(
  db: Database,
  state: Omit<SpaceRepoState, "incomplete">,
): Statement {
  return db
    .prepare(
      `INSERT INTO spaces_repo_state
       (space_uri, space_generation, repo_did, pds_url,
        rev, lt_hash, commit_hash, incomplete, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(space_uri, space_generation, repo_did) DO UPDATE SET
       pds_url = excluded.pds_url,
       rev = excluded.rev, lt_hash = excluded.lt_hash,
       commit_hash = excluded.commit_hash, incomplete = 0,
       updated_at = excluded.updated_at`,
    )
    .bind(
      state.spaceUri,
      state.spaceGeneration,
      state.repoDid,
      state.pdsUrl,
      state.rev,
      state.ltHash,
      state.commitHash,
      Date.now(),
    );
}

/** Commit alone, before the first row of a rewrite that will not fit one
 * transaction. From here until the next checkpoint the writer has no
 * revision (so nothing certified against one holds) and the Space is not
 * served: `rebuilding` on the watch, and a new `rebuilds` number for reads
 * already under way. */
export function beginRepoRebuildStatements(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  repoDid: string,
  pdsUrl: string,
): Statement[] {
  const empty = new Uint8Array(0);
  return [
    db
      .prepare(
        `INSERT INTO spaces_repo_state
         (space_uri, space_generation, repo_did, pds_url,
          rev, lt_hash, commit_hash, incomplete, updated_at)
       VALUES (?, ?, ?, ?, '', ?, ?, 1, ?)
       ON CONFLICT(space_uri, space_generation, repo_did) DO UPDATE SET
         rev = '', lt_hash = excluded.lt_hash, commit_hash = excluded.commit_hash,
         incomplete = 1, updated_at = excluded.updated_at`,
      )
      .bind(watch.spaceUri, watch.generation, repoDid, pdsUrl, empty, empty, Date.now()),
    db
      .prepare(
        `UPDATE spaces_watches SET rebuilds = rebuilds + 1
       WHERE space_uri = ? AND generation = ?`,
      )
      .bind(watch.spaceUri, watch.generation),
  ];
}

/** Whether a rewrite is under way in this Space generation and how many
 * have started, in one statement. Null when the generation is no longer
 * the watch's. For a read that has its rows and is about to release them. */
export async function rebuildState(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
): Promise<{ rebuilding: boolean; rebuilds: number } | null> {
  const row = await db
    .prepare(
      `SELECT w.rebuilds, EXISTS (SELECT 1 FROM spaces_repo_state rebuilding
          WHERE rebuilding.space_uri = w.space_uri
            AND rebuilding.space_generation = w.generation
            AND rebuilding.incomplete = 1) AS rebuilding
       FROM spaces_watches w WHERE w.space_uri = ? AND w.generation = ?`,
    )
    .bind(watch.spaceUri, watch.generation)
    .first<{ rebuilds: number | string; rebuilding: number | boolean }>();
  return row
    ? {
        rebuilds: Number(row.rebuilds),
        rebuilding: Number(row.rebuilding) === 1 || row.rebuilding === true,
      }
    : null;
}

/** Whether each of these watches is still the copy it was when loaded: the
 * same generation, no rewrite under way and none begun since. One statement
 * for all of them. For a decision that read several Spaces and is about to
 * be relied on. */
export async function watchesWhole(
  db: Database,
  watches: readonly Pick<SpaceWatch, "spaceUri" | "generation" | "rebuilds">[],
): Promise<boolean> {
  if (!watches.length) return true;
  const rows = await db
    .prepare(
      `SELECT w.space_uri, w.generation, w.rebuilds,
         EXISTS (SELECT 1 FROM spaces_repo_state rebuilding
          WHERE rebuilding.space_uri = w.space_uri
            AND rebuilding.space_generation = w.generation
            AND rebuilding.incomplete = 1) AS rebuilding
       FROM spaces_watches w
       WHERE w.space_uri IN (${watches.map(() => "?").join(", ")})`,
    )
    .bind(...watches.map((watch) => watch.spaceUri))
    .all<Record<string, unknown>>();
  return watches.every((watch) => {
    const row = (rows.results ?? []).find((found) => found.space_uri === watch.spaceUri);
    return (
      row !== undefined &&
      Number(row.generation) === watch.generation &&
      Number(row.rebuilds) === watch.rebuilds &&
      Number(row.rebuilding) !== 1 &&
      row.rebuilding !== true
    );
  });
}

const repoFailuresStatement = (
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
) =>
  db
    .prepare(
      `SELECT repo_did, failures, retry_after, last_error FROM spaces_repo_failures
     WHERE space_uri = ? AND space_generation = ?`,
    )
    .bind(watch.spaceUri, watch.generation);

const rowToFailure = (row: Record<string, unknown>): SpaceRepoFailure => ({
  repoDid: String(row.repo_did),
  failures: Number(row.failures),
  retryAfter: Number(row.retry_after),
  lastError: String(row.last_error),
});

export async function listRepoFailures(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
): Promise<SpaceRepoFailure[]> {
  const rows = await repoFailuresStatement(db, watch).all<Record<string, unknown>>();
  return (rows.results ?? []).map(rowToFailure);
}

/** Missing dialect is not proof that a batch returns D1 row sets. */
function hasRowSets(batch: unknown, count: number): batch is { results: Record<string, unknown>[] }[] {
  return Array.isArray(batch) && batch.length === count &&
    batch.every(result => Array.isArray(result?.results));
}

/** A Space's repo states and failing writers, read together. */
export async function listRepoStatesAndFailures(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
): Promise<{ states: SpaceRepoState[]; failures: SpaceRepoFailure[] }> {
  if (db.dialect === undefined) {
    const batch = await db.batch([repoStatesStatement(db, watch), repoFailuresStatement(db, watch)]);
    if (hasRowSets(batch, 2))
      return { states: batch[0].results.map(rowToRepo), failures: batch[1].results.map(rowToFailure) };
  }
  return { states: await listRepoStates(db, watch), failures: await listRepoFailures(db, watch) };
}

/** What a reconcile pass reads once its writers have been synced, to decide
 * whether the Space is complete: the watch, the failing writers, the
 * authority's checkpoint, and for an anonymous grant also every writer's
 * state, the writer clock and the policy the public checkpoint was verified
 * against. One query where the database allows it, so all of it is one moment;
 * the clock comes before the states it guards, as it always did, and an
 * approval is still decided by one statement that compares the clock. */
export async function readSyncTail(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation" | "authorityDid">,
  direct: boolean,
) {
  const { spaceUri, generation, authorityDid } = watch;
  if (direct && db.dialect === undefined) {
    const batch = await db.batch([
      watchStatement(db, spaceUri),
      repoFailuresStatement(db, watch),
      db.prepare(`SELECT c.token, a.policy_cid FROM spaces_writer_clock c
        LEFT JOIN spaces_repo_state r ON r.space_uri = c.space_uri
          AND r.space_generation = c.generation AND r.repo_did = ?
        LEFT JOIN spaces_anonymous a ON a.space_uri = c.space_uri AND a.generation = c.generation
          AND a.repo_rev = r.rev AND a.repo_hash = r.commit_hash
        WHERE c.space_uri = ? AND c.generation = ?`).bind(authorityDid, spaceUri, generation),
      repoStatesStatement(db, watch),
    ]);
    if (hasRowSets(batch, 4) && batch[2].results[0]) {
      const [latest, failed, evidence, writers] = batch;
      const proof = evidence.results[0];
      const states = writers.results.map(rowToRepo);
      return {
        watch: latest.results[0] ? rowToWatch(latest.results[0]) : null,
        failures: failed.results.map(rowToFailure),
        authority: states.find(state => state.repoDid === authorityDid) ?? null,
        states,
        clock: String(proof.token),
        checkpointPolicy: proof.policy_cid as string | null,
      };
    }
  }
  // Adapters without D1 batch semantics, or a projection needing its first
  // clock. Read the clock before the states, never reuse pre-clock evidence.
  const latest = await getSpaceWatch(db, spaceUri);
  const failures = await listRepoFailures(db, watch);
  const clock = direct ? await writerClock(db, spaceUri, generation) : null;
  const states = direct ? await listRepoStates(db, watch) : null;
  const authority = states ? states.find(state => state.repoDid === authorityDid) ?? null
    : await getRepoState(db, watch, authorityDid);
  return {
    watch: latest, failures, authority, states, clock: clock?.token ?? null,
    checkpointPolicy: direct && authority ? (await checkpointPolicy(db, authority))?.policy_cid ?? null : null,
  };
}

/** A newly issued higher revision is known uncertainty, even when the
 * subsequent listing fails or an older concurrent pass completes later.
 * Do not advance the all-writers cursor or destroy its incremental base. */
export async function requireAuthorityRev(db: Database, watch: SpaceWatch, rev: string) {
  await db.prepare(`UPDATE spaces_authority_sync SET required_rev = ?
    WHERE space_uri = ? AND space_generation = ? AND certified_rev < ?
    AND (required_rev IS NULL OR required_rev < ?)`)
    .bind(rev, watch.spaceUri, watch.generation, rev, rev).run();
}

/** Record that the authority's own repo in a Space was known read to the
 * end as of `at`. Written only where that was just established; nothing
 * else moves it, so a pass that failed, stalled or died leaves the old time. */
export async function markAuthoritySynced(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  at: number,
  cursor: string,
  authority: Pick<SpaceRepoState, "rev" | "commitHash">,
): Promise<void> {
  await markAuthoritySyncedStatement(db, watch, at, cursor, authority).run();
}

/** The statement of `markAuthoritySynced`, for a caller that commits it with
 * others. The same rules apply to where it may be used. */
export function markAuthoritySyncedStatement(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  at: number,
  cursor: string,
  authority: Pick<SpaceRepoState, "rev" | "commitHash">,
): Statement {
  return db
    .prepare(
      `INSERT INTO spaces_authority_sync (space_uri, space_generation, synced_at, certified_rev, repo_rev, repo_hash)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(space_uri) DO UPDATE SET
         certified_rev = excluded.certified_rev,
         required_rev = CASE WHEN excluded.space_generation <> spaces_authority_sync.space_generation
           OR excluded.certified_rev >= spaces_authority_sync.required_rev THEN NULL ELSE spaces_authority_sync.required_rev END,
         repo_rev = excluded.repo_rev,
         repo_hash = excluded.repo_hash,
         space_generation = excluded.space_generation,
         synced_at = excluded.synced_at
       WHERE excluded.space_generation > spaces_authority_sync.space_generation
          OR (excluded.space_generation = spaces_authority_sync.space_generation
              AND ((length(excluded.certified_rev), excluded.certified_rev) >
                   (length(spaces_authority_sync.certified_rev), spaces_authority_sync.certified_rev)
                OR (excluded.certified_rev = spaces_authority_sync.certified_rev
                    AND excluded.synced_at > spaces_authority_sync.synced_at)))`,
    )
    .bind(watch.spaceUri, watch.generation, at, cursor, authority.rev, authority.commitHash);
}

/** Refresh only the viewer grant and certificate when the verified policy,
 * listing and authority checkpoint agree. Transport expiry is independent.
 * Public watches, anonymous attempts and failed writers take the full path. */
export async function renewableAuthority(db: Database, watch: SpaceWatch, cid?: string) {
  const row = await db.prepare(`SELECT s.repo_rev, s.repo_hash, c.expires_at FROM spaces_watches w
    JOIN spaces_authority_sync s ON s.space_uri = w.space_uri AND s.space_generation = w.generation
    JOIN spaces_anonymous a ON a.space_uri = w.space_uri AND a.generation = w.generation
      AND a.repo_rev = s.repo_rev AND a.repo_hash = s.repo_hash AND a.policy_cid ${cid ? "= ?" : "IS NOT NULL"}
    LEFT JOIN spaces_credentials c ON c.space_uri = w.space_uri AND c.space_generation = w.generation
    WHERE w.space_uri = ? AND w.generation = ? AND w.status = 'active' AND w.public_read = 0
      AND w.space_rev = ? AND ${AUTHORITY_TIME} IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM spaces_repo_failures WHERE space_uri=w.space_uri AND space_generation=w.generation)
      AND NOT EXISTS (SELECT 1 FROM spaces_direct_grants WHERE space_uri=w.space_uri AND generation=w.generation AND edition IS NOT NULL AND expires_at > ?)
    `)
    .bind(...(cid ? [cid] : []), watch.spaceUri, watch.generation, watch.spaceRev, Date.now())
    .first<{ repo_rev: string; repo_hash: unknown; expires_at: number | null }>();
  return row && { rev: row.repo_rev, commitHash: asBytes(row.repo_hash, "commit hash"), expiresAt: Number(row.expires_at) };
}

/** A processing cursor alone may include retries, notifications or partial pages. */
export async function certifiedAuthority(db: Database, watch: SpaceWatch, policyCid?: string) {
  const row = await db.prepare(
    `SELECT s.repo_rev, s.repo_hash FROM spaces_authority_sync s
     JOIN spaces_repo_state r ON r.space_uri = s.space_uri AND r.space_generation = s.space_generation
       AND r.repo_did = ? AND r.rev = s.repo_rev AND r.commit_hash = s.repo_hash
     WHERE s.space_uri = ? AND s.space_generation = ? AND s.certified_rev = ? AND r.incomplete = 0
       ${policyCid ? `AND EXISTS (SELECT 1 FROM spaces_anonymous a WHERE a.space_uri=s.space_uri
          AND a.generation=s.space_generation AND a.repo_rev=s.repo_rev AND a.repo_hash=s.repo_hash AND a.policy_cid=?)` : ""}`,
  ).bind(watch.authorityDid, watch.spaceUri, watch.generation, watch.spaceRev, ...(policyCid ? [policyCid] : []))
    .first<{ repo_rev: string; repo_hash: unknown }>();
  return row && { rev: row.repo_rev, commitHash: asBytes(row.repo_hash, "commit hash") };
}

/** A timestamp is not a certificate. Bind it to the currently served watch,
 * processed listing and exact verified authority checkpoint, in one statement. */
export const AUTHORITY_TIME = `(SELECT s.synced_at FROM spaces_authority_sync s
  JOIN spaces_repo_state r ON r.space_uri = s.space_uri AND r.space_generation = s.space_generation
    AND r.repo_did = w.authority_did AND r.rev = s.repo_rev AND r.commit_hash = s.repo_hash
    AND r.incomplete = 0
  WHERE s.space_uri = w.space_uri AND s.space_generation = w.generation
    AND s.certified_rev = w.space_rev AND (s.required_rev IS NULL OR s.required_rev <= s.certified_rev) AND NOT EXISTS (
      SELECT 1 FROM spaces_repo_failures f WHERE f.space_uri = w.space_uri
      AND f.space_generation = w.generation AND f.repo_did = w.authority_did))`;

export async function getAuthoritySyncedAt(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT ${AUTHORITY_TIME} AS synced_at FROM spaces_watches w
       WHERE w.space_uri = ? AND w.generation = ?`,
    )
    .bind(watch.spaceUri, watch.generation)
    .first<{ synced_at: number | string }>();
  return row?.synced_at == null ? null : Number(row.synced_at);
}

export const REPO_FAILURE_MAX_BACKOFF_MS = 60 * 60_000;

/** Record one more failure for a writer and back off exponentially (one
 * minute doubling to an hour) unless the caller supplies a fixed delay. */
export async function recordRepoFailure(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  repoDid: string,
  input: { error: string; retryInMs?: number; now?: number; fence?: Statement[] },
): Promise<SpaceRepoFailure> {
  const now = input.now ?? Date.now();
  const existing = await db
    .prepare(
      `SELECT failures FROM spaces_repo_failures
     WHERE space_uri = ? AND space_generation = ? AND repo_did = ?`,
    )
    .bind(watch.spaceUri, watch.generation, repoDid)
    .first<{ failures: number }>();
  const failures = Number(existing?.failures ?? 0) + 1;
  const retryAfter =
    now +
    (input.retryInMs ??
      Math.min(
        REPO_FAILURE_MAX_BACKOFF_MS,
        60_000 * 2 ** Math.min(failures - 1, 10),
      ));
  const lastError = input.error.slice(0, 500);
  const upsert = db
    .prepare(
      `INSERT INTO spaces_repo_failures
       (space_uri, space_generation, repo_did, failures, retry_after, last_error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(space_uri, space_generation, repo_did) DO UPDATE SET
       failures = excluded.failures, retry_after = excluded.retry_after,
       last_error = excluded.last_error, updated_at = excluded.updated_at`,
    )
    .bind(
      watch.spaceUri,
      watch.generation,
      repoDid,
      failures,
      retryAfter,
      lastError,
      now,
    );
  if (input.fence) await db.batch([upsert, ...input.fence]);
  else await upsert.run();
  return { repoDid, failures, retryAfter, lastError };
}

export function clearRepoFailureStatement(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  repoDid: string,
): Statement {
  return db
    .prepare(
      `DELETE FROM spaces_repo_failures
     WHERE space_uri = ? AND space_generation = ? AND repo_did = ?`,
    )
    .bind(watch.spaceUri, watch.generation, repoDid);
}

export async function clearRepoFailure(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  repoDid: string,
  fence?: Statement[],
): Promise<void> {
  const clear = clearRepoFailureStatement(db, watch, repoDid);
  if (fence) await db.batch([clear, ...fence]);
  else await clear.run();
}

/** Move the processed-space-revision checkpoint forward, never backward.
 * With `prevSpaceRev` this only succeeds when the notification directly
 * follows the checkpoint; `false` means updates in between were missed (or
 * CAS contention prevented confirming contiguity) and the caller must catch
 * up from the authority's writer listing. Revisions are compared here rather
 * than in SQL so database collation cannot reorder them. */
export async function advanceSpaceRev(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  input: { spaceRev: string; prevSpaceRev?: string; contiguousOnly?: boolean },
): Promise<boolean> {
  const readCurrent = () =>
    db
      .prepare(
        `SELECT space_rev FROM spaces_watches WHERE space_uri = ? AND generation = ?`,
      )
      .bind(watch.spaceUri, watch.generation)
      .first<{ space_rev: string | null }>();
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await readCurrent();
    if (!row) return true;
    const current = row.space_rev ?? null;
    if (current !== null && !revBefore(current, input.spaceRev)) return true;
    if (input.contiguousOnly) {
      // No checkpoint yet: only the first update ever made in a Space can
      // establish one. Otherwise the next listing does.
      if (current === null && input.prevSpaceRev !== undefined) return true;
      if (
        current !== null &&
        (input.prevSpaceRev === undefined ||
          revBefore(current, input.prevSpaceRev))
      )
        return false;
    }
    // Compare-and-set on the value just read, so a concurrent advance wins.
    const result = await db
      .prepare(
        `UPDATE spaces_watches SET space_rev = ?, updated_at = ?
       WHERE space_uri = ? AND generation = ?
         AND ${current === null ? "space_rev IS NULL" : "space_rev = ?"}`,
      )
      .bind(
        input.spaceRev,
        Date.now(),
        watch.spaceUri,
        watch.generation,
        ...(current === null ? [] : [current]),
      )
      .run();
    const changed = Number(
      result?.meta?.changes ?? result?.changes ?? result?.rowCount ?? 0,
    );
    if (changed > 0) return true;
  }
  const latest = await readCurrent();
  if (!latest) return true;
  return latest.space_rev !== null && !revBefore(latest.space_rev, input.spaceRev);
}

/** Revisions are TIDs: equal-length strings that sort by time. */
export function revBefore(left: string, right: string): boolean {
  return left.length === right.length
    ? left < right
    : left.length < right.length;
}

export function deleteRepoStateStatement(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  repoDid: string,
): Statement {
  return db
    .prepare(
      `DELETE FROM spaces_repo_state
     WHERE space_uri = ? AND space_generation = ? AND repo_did = ?`,
    )
    .bind(watch.spaceUri, watch.generation, repoDid);
}

export async function deleteRepoState(
  db: Database,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
  repoDid: string,
): Promise<void> {
  await deleteRepoStateStatement(db, watch, repoDid).run();
}

// A lease statement answers with the row it wrote (`RETURNING`), so taking or
// renewing a lease is one query, not a write and a read. When the statement
// did not take the row (another owner holds it, or it ran out), nothing comes
// back, which is the same answer the read after it used to give.
export async function acquireSyncLease(
  db: Database,
  input: {
    spaceUri: string;
    generation: number;
    repoDid: string;
    owner: string;
    ttlMs?: number;
  },
): Promise<boolean> {
  const now = Date.now();
  const expires = now + (input.ttlMs ?? 60_000);
  const row = await db
    .prepare(
      `INSERT INTO spaces_sync_leases
       (space_uri, space_generation, repo_did, owner, expires_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(space_uri, space_generation, repo_did) DO UPDATE SET
       owner = excluded.owner, expires_at = excluded.expires_at
     WHERE spaces_sync_leases.expires_at <= ? OR spaces_sync_leases.owner = ?
     RETURNING owner, expires_at`,
    )
    .bind(
      input.spaceUri,
      input.generation,
      input.repoDid,
      input.owner,
      expires,
      now,
      input.owner,
    )
    .first<{
      owner: string;
      expires_at: number;
    }>();
  return row?.owner === input.owner && Number(row.expires_at) === expires;
}

export async function renewSyncLease(
  db: Database,
  input: {
    spaceUri: string;
    generation: number;
    repoDid: string;
    owner: string;
    ttlMs?: number;
  },
): Promise<boolean> {
  const now = Date.now();
  const expires = now + (input.ttlMs ?? 60_000);
  const row = await db
    .prepare(
      `UPDATE spaces_sync_leases SET expires_at = ?
     WHERE space_uri = ? AND space_generation = ? AND repo_did = ?
       AND owner = ? AND expires_at > ?
     RETURNING owner, expires_at`,
    )
    .bind(
      expires,
      input.spaceUri,
      input.generation,
      input.repoDid,
      input.owner,
      now,
    )
    .first<{
      owner: string;
      expires_at: number;
    }>();
  return row?.owner === input.owner && Number(row.expires_at) === expires;
}

/** Append inside each projection/checkpoint transaction. A stale worker must
 * roll back its entire batch, not just fail a check before the transaction. */
export function syncLeaseFenceStatements(
  db: Database,
  input: {
    spaceUri: string;
    generation: number;
    repoDid: string;
    owner: string;
  },
): Statement[] {
  return [
    db
      .prepare(
        `INSERT INTO spaces_transaction_guard (ok) SELECT CASE WHEN EXISTS (
      SELECT 1 FROM spaces_sync_leases l JOIN spaces_watches w ON w.space_uri = l.space_uri
      WHERE l.space_uri = ? AND l.space_generation = ? AND l.repo_did = ? AND l.owner = ?
        AND l.expires_at > ? AND w.generation = l.space_generation AND w.status = 'active'
    ) THEN 1 ELSE 0 END`,
      )
      .bind(
        input.spaceUri,
        input.generation,
        input.repoDid,
        input.owner,
        Date.now(),
      ),
    db.prepare("DELETE FROM spaces_transaction_guard"),
  ];
}

export async function releaseSyncLease(
  db: Database,
  input: {
    spaceUri: string;
    generation: number;
    repoDid: string;
    owner: string;
  },
): Promise<void> {
  await db
    .prepare(
      `DELETE FROM spaces_sync_leases
     WHERE space_uri = ? AND space_generation = ? AND repo_did = ? AND owner = ?`,
    )
    .bind(input.spaceUri, input.generation, input.repoDid, input.owner)
    .run();
}

/** Immediately deny all reads and invalidate credentials/work for a deleted Space. */
export async function hideDeletedSpace(
  db: Database,
  watch: SpaceWatch,
): Promise<void> {
  const nextGeneration = watch.generation + 1;
  await db.batch([
    db.prepare(`DELETE FROM spaces_direct_grants WHERE space_uri = ? AND generation = ?`)
      .bind(watch.spaceUri, watch.generation),
    db.prepare(`DELETE FROM spaces_writer_clock WHERE space_uri = ? AND generation = ?`)
      .bind(watch.spaceUri, watch.generation),
    db.prepare(`DELETE FROM spaces_anonymous WHERE space_uri = ? AND generation = ?`)
      .bind(watch.spaceUri, watch.generation),
    db
      .prepare(
        `UPDATE spaces_watches SET status = 'hidden', generation = ?,
       registration_expires_at = NULL, registration_pds_url = NULL, last_error = NULL,
       updated_at = ?
       WHERE space_uri = ? AND generation = ?`,
      )
      .bind(nextGeneration, Date.now(), watch.spaceUri, watch.generation),
    db
      .prepare(
        `DELETE FROM spaces_access_leases
       WHERE space_uri = ? AND space_generation = ?`,
      )
      .bind(watch.spaceUri, watch.generation),
    db
      .prepare(
        `DELETE FROM spaces_credentials
       WHERE space_uri = ? AND space_generation = ?`,
      )
      .bind(watch.spaceUri, watch.generation),
    db
      .prepare(`DELETE FROM spaces_member_lists WHERE space_uri = ?`)
      .bind(watch.spaceUri),
    db
      .prepare(`DELETE FROM spaces_members WHERE space_uri = ?`)
      .bind(watch.spaceUri),
    db
      .prepare(
        `DELETE FROM spaces_sync_leases
       WHERE space_uri = ? AND space_generation = ?`,
      )
      .bind(watch.spaceUri, watch.generation),
    db
      .prepare(
        `DELETE FROM spaces_repo_failures
       WHERE space_uri = ? AND space_generation = ?`,
      )
      .bind(watch.spaceUri, watch.generation),
    db
      .prepare(
        `DELETE FROM spaces_authority_sync
       WHERE space_uri = ? AND space_generation = ?`,
      )
      .bind(watch.spaceUri, watch.generation),
  ]);
}

/** Complete plaintext projection/checkpoint cleanup after deletion has already
 * hidden the scope and invalidated credentials. */
export async function purgeSpaceGeneration(
  db: Database,
  projection: ContrailConfig,
  watch: Pick<SpaceWatch, "spaceUri" | "generation">,
): Promise<void> {
  await deleteIsolatedScope(db, projection, {
    kind: "isolated",
    key: spaceProjectionKey(watch.spaceUri, watch.generation),
  });
  await db
    .prepare(
      `DELETE FROM spaces_repo_state
     WHERE space_uri = ? AND space_generation = ?`,
    )
    .bind(watch.spaceUri, watch.generation)
    .run();
}
