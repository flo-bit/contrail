import type { Database } from "@atmo-dev/contrail";
import type { SpacePolicyKind } from "./policy";
import type { ParsedSpaceUri } from "./uri";
import type { SpaceRepoState } from "./storage";
import {
  anonymousGuard,
  denialStatements,
  policyGrant,
  type AnonymousFence,
} from "./anonymous";

export interface PublicFollow {
  mode: "public";
  space: string;
  refreshMs: number;
  maxAgeMs: number;
}

export async function followPublic(db: Database, input: PublicFollow) {
  // Re-seeding on every tick must not circumvent backoff or cancel work.
  await db
    .prepare(
      `INSERT INTO spaces_public_watches
    (space_uri, refresh_ms, max_age_ms, due_at, attempt) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(space_uri) DO UPDATE SET refresh_ms = excluded.refresh_ms,
      max_age_ms = excluded.max_age_ms, due_at = excluded.due_at,
      attempt = excluded.attempt, edition = NULL, failures = 0
    WHERE spaces_public_watches.refresh_ms <> excluded.refresh_ms
       OR spaces_public_watches.max_age_ms <> excluded.max_age_ms`,
    )
    .bind(
      input.space,
      input.refreshMs,
      input.maxAgeMs,
      Date.now(),
      crypto.randomUUID(),
    )
    .run();
}

export async function unfollowPublic(db: Database, space: string) {
  await db
    .prepare("DELETE FROM spaces_public_watches WHERE space_uri = ?")
    .bind(space)
    .run();
}

function attemptGuard(db: Database, job: DuePublicWatch) {
  return [
    db
      .prepare(
        `INSERT INTO spaces_transaction_guard (ok) SELECT CASE WHEN EXISTS
      (SELECT 1 FROM spaces_public_watches WHERE space_uri = ? AND attempt = ?) THEN 1 ELSE 0 END`,
      )
      .bind(job.space_uri, job.attempt),
    db.prepare("DELETE FROM spaces_transaction_guard"),
  ];
}

export interface DuePublicWatch {
  space_uri: string;
  due_at: number;
  attempt: string;
  refresh_ms: number;
  max_age_ms: number;
  failures: number;
  checked_at: number | null;
}

export async function duePublic(db: Database, now: number, limit: number) {
  const rows = await db
    .prepare(
      `SELECT space_uri, due_at, attempt, refresh_ms, max_age_ms, failures, checked_at
    FROM spaces_public_watches WHERE due_at <= ? ORDER BY due_at, space_uri LIMIT ?`,
    )
    .bind(now, limit)
    .all<DuePublicWatch>();
  return rows.results ?? [];
}

export async function claimPublic(db: Database, due: DuePublicWatch) {
  const attempt = crypto.randomUUID();
  const now = Date.now();
  // A crash leaves a bounded retry delay, not a permanently locked row.
  await db
    .prepare(
      `UPDATE spaces_public_watches SET attempt = ?, due_at = ?
    WHERE space_uri = ? AND attempt = ? AND due_at <= ?`,
    )
    .bind(attempt, now + 90_000, due.space_uri, due.attempt, now)
    .run();
  const claimed = await db
    .prepare(
      `SELECT 1 FROM spaces_public_watches WHERE space_uri = ? AND attempt = ?`,
    )
    .bind(due.space_uri, attempt)
    .first();
  return claimed ? { ...due, attempt } : null;
}

// The ordinary watch carries the shared projection generation, not this
// sponsor's credential. Leave any existing person's cron schedule untouched.
export async function connectPublic(
  db: Database,
  parsed: ParsedSpaceUri,
  fence: AnonymousFence,
  policy: SpacePolicyKind,
  attempt: string,
) {
  const { generation } = fence;
  const now = Date.now();
  const connect = db
    .prepare(
      `INSERT INTO spaces_watches
    (space_uri, authority_did, space_type, generation, status, next_reconcile_at,
     policy, public_read, created_at, updated_at)
    SELECT ?, ?, ?, ?, 'active', ?, ?, 1, ?, ? WHERE EXISTS
      (SELECT 1 FROM spaces_public_watches WHERE space_uri = ? AND attempt = ?)
    ON CONFLICT(space_uri) DO NOTHING`,
    )
    .bind(
      parsed.uri,
      parsed.authorityDid,
      parsed.type,
      generation,
      Number.MAX_SAFE_INTEGER,
      policy,
      now,
      now,
      parsed.uri,
      attempt,
    );
  await db.batch([...anonymousGuard(db, parsed.uri, fence), connect]);
  return db
    .prepare(
      `SELECT 1 FROM spaces_watches w JOIN spaces_public_watches p
    ON p.space_uri = w.space_uri WHERE w.space_uri = ? AND w.generation = ?
    AND w.status IN ('active', 'idle') AND w.policy = ? AND p.attempt = ?`,
    )
    .bind(parsed.uri, generation, policy, attempt)
    .first();
}

export async function finishPublic(
  db: Database,
  job: DuePublicWatch,
  state: SpaceRepoState,
  checkedAt: number,
  credentialUntil: number,
  fence: AnonymousFence,
  policyCid: string,
) {
  const expires = Math.min(credentialUntil, checkedAt + Number(job.max_age_ms));
  const now = Date.now();
  if (expires <= now) return false;
  const margin = Math.min(120_000, Math.ceil((expires - checkedAt) / 3));
  const next = Math.min(checkedAt + Number(job.refresh_ms), expires - margin);
  const publish = db
    .prepare(
      `UPDATE spaces_public_watches SET edition = ?, generation = ?, checked_at = ?,
    expires_at = ?, authority_rev = ?, authority_hash = ?, failures = 0, due_at = ?
    WHERE space_uri = ? AND attempt = ? AND EXISTS (SELECT 1 FROM spaces_watches w
      WHERE w.space_uri = ? AND w.generation = ? AND w.status IN ('active', 'idle'))`,
    )
    .bind(
      crypto.randomUUID(),
      state.spaceGeneration,
      checkedAt,
      expires,
      state.rev,
      state.commitHash,
      Math.max(now, next),
      job.space_uri,
      job.attempt,
      job.space_uri,
      state.spaceGeneration,
    );
  await db.batch([
    ...attemptGuard(db, job),
    ...anonymousGuard(db, job.space_uri, fence),
    policyGrant(db, job.space_uri, fence.generation, "snapshot_cid", policyCid),
    db.prepare(`UPDATE spaces_writer_clock SET observed_at = ? WHERE space_uri = ? AND generation = ?`)
      .bind(checkedAt, job.space_uri, fence.generation),
    publish,
  ]);
  return true;
}

export async function failPublic(
  db: Database,
  job: DuePublicWatch,
  delay: number,
  reason: "partial" | "outage" | { refused: number },
) {
  const retry = db
    .prepare(
      `UPDATE spaces_public_watches SET failures = failures + 1,
    due_at = ?, attempt = ? ${reason === "outage" ? "" : ", edition = NULL"}
    WHERE space_uri = ? AND attempt = ?`,
    )
    .bind(Date.now() + delay, crypto.randomUUID(), job.space_uri, job.attempt);
  if (typeof reason === "string") return retry.run();
  // Only retry scheduling belongs to this attempt. Even if unfollow or a
  // configuration change won, the authority refused this generation.
  await db.batch([retry, ...denialStatements(db, job.space_uri, reason.refused)]);
}

/** A successful full pass pins the exact authority checkpoint. Any replacement,
 * partial writer, refusal, expiry or change of generation fails closed. */
export async function publicEdition(db: Database, space: string) {
  const row = await db
    .prepare(
      `SELECT p.edition, p.generation, p.checked_at, p.expires_at
    FROM spaces_public_watches p JOIN spaces_watches w ON w.space_uri = p.space_uri
      AND w.generation = p.generation
    JOIN spaces_repo_state r ON r.space_uri = w.space_uri AND r.space_generation = w.generation
      AND r.repo_did = w.authority_did AND r.rev = p.authority_rev AND r.commit_hash = p.authority_hash
    JOIN spaces_anonymous a ON a.space_uri = w.space_uri AND a.generation = w.generation
      AND a.repo_rev = r.rev AND a.repo_hash = r.commit_hash AND a.policy_cid = a.snapshot_cid
    WHERE p.space_uri = ? AND p.edition IS NOT NULL AND w.status IN ('active', 'idle')
      AND w.policy <> 'com.atproto.managedspace.policy'
      AND NOT EXISTS (SELECT 1 FROM spaces_repo_failures f WHERE f.space_uri = w.space_uri
        AND f.space_generation = w.generation)`,
    )
    .bind(space)
    .first<{
      edition: string;
      generation: number;
      checked_at: number;
      expires_at: number;
    }>();
  if (!row || !(Number(row.expires_at) > Date.now())) return null;
  return {
    edition: row.edition,
    generation: Number(row.generation),
    checkedAt: new Date(Number(row.checked_at)).toISOString(),
    expiresAt: new Date(Number(row.expires_at)).toISOString(),
  };
}
