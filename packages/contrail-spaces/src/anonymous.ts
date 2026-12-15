import type { Database, Statement } from "@atmo-dev/contrail";
import type { SpaceRepoState } from "./storage";

export const POLICY_COLLECTION = "com.atproto.space.policy";

export interface AnonymousFence {
  generation: number;
  epoch: number;
  attempt?: string;
}

export interface DirectAttempt extends AnonymousFence {
  attempt: string;
}

/** Reserve before contacting the authority. Only the attempt changes here:
 * a previous approval keeps its original expiry, even if renewal fails. */
export async function beginDirect(
  db: Database,
  space: string,
  generation: number,
): Promise<DirectAttempt> {
  const attempt = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO spaces_direct_grants (space_uri, generation, attempt)
    VALUES (?, ?, ?) ON CONFLICT(space_uri, generation) DO UPDATE SET attempt = excluded.attempt`,
    )
    .bind(space, generation, attempt)
    .run();
  return { ...(await anonymousFence(db, space, generation)), attempt };
}

export async function anonymousFence(
  db: Database,
  space: string,
  generation: number,
): Promise<AnonymousFence> {
  const row = await db
    .prepare(
      `SELECT epoch FROM spaces_anonymous WHERE space_uri = ? AND generation = ?`,
    )
    .bind(space, generation)
    .first<{ epoch: number }>();
  return { generation, epoch: Number(row?.epoch ?? 0) };
}

/** A denial before the first successful connect must also win. The generation
 * guard prevents an old answer from clearing a rediscovered Space. */
export function denialStatements(
  db: Database,
  space: string,
  generation: number,
  revokedCredential?: string,
): Statement[] {
  // CredentialRevoked is per sponsor. Only a still-current anonymous
  // credential can invalidate anonymous reads; never a person's credential.
  const applies =
    revokedCredential === undefined
      ? "1 = 1"
      : `EXISTS (
    SELECT 1 FROM spaces_credentials WHERE space_uri = ? AND space_generation = ?
      AND encrypted_value = ? AND viewer_did = '')`;
  const args =
    revokedCredential === undefined
      ? []
      : [space, generation, revokedCredential];
  return [
    db
      .prepare(
        `INSERT INTO spaces_anonymous (space_uri, generation, epoch) SELECT ?, ?, 1 WHERE ${applies}
      ON CONFLICT(space_uri, generation) DO UPDATE SET epoch = spaces_anonymous.epoch + 1,
      direct_cid = NULL, snapshot_cid = NULL`,
      )
      .bind(space, generation, ...args),
    db
      .prepare(
        `UPDATE spaces_public_watches SET edition = NULL, attempt = ?
      WHERE space_uri = ? AND NOT EXISTS (SELECT 1 FROM spaces_watches
        WHERE space_uri = ? AND generation <> ?) AND ${applies}`,
      )
      .bind(crypto.randomUUID(), space, space, generation, ...args),
    db
      .prepare(
        `UPDATE spaces_watches SET public_until = NULL WHERE space_uri = ? AND generation = ? AND ${applies}`,
      )
      .bind(space, generation, ...args),
  ];
}

export async function denyPublic(
  db: Database,
  space: string,
  generation: number,
  deleted = false,
) {
  const statements = denialStatements(db, space, generation);
  if (deleted)
    statements.push(
      db
        .prepare(
          `DELETE FROM spaces_public_watches WHERE space_uri = ?
    AND NOT EXISTS (SELECT 1 FROM spaces_watches WHERE space_uri = ? AND generation <> ?)`,
        )
        .bind(space, space, generation),
    );
  await db.batch(statements);
}

/** Run inside the same transaction as the grant/credential. A superseded
 * attempt must not reactivate or write credentials into another generation. */
export function anonymousGuard(
  db: Database,
  space: string,
  fence: AnonymousFence,
): Statement[] {
  return [
    db
      .prepare(
        `INSERT INTO spaces_transaction_guard (ok) SELECT CASE WHEN
      COALESCE((SELECT epoch FROM spaces_anonymous WHERE space_uri = ? AND generation = ?), 0) = ?
      AND NOT EXISTS (SELECT 1 FROM spaces_watches WHERE space_uri = ? AND (generation <> ? OR status = 'hidden'))
      ${fence.attempt ? `AND EXISTS (SELECT 1 FROM spaces_direct_grants WHERE space_uri = ? AND generation = ? AND attempt = ?)` : ""}
      THEN 1 ELSE 0 END`,
      )
      .bind(
        space,
        fence.generation,
        fence.epoch,
        space,
        fence.generation,
        ...(fence.attempt ? [space, fence.generation, fence.attempt] : []),
      ),
    db.prepare("DELETE FROM spaces_transaction_guard"),
  ];
}

export function policyGrant(
  db: Database,
  space: string,
  generation: number,
  kind: "direct_cid" | "snapshot_cid",
  cid: string,
) {
  return db
    .prepare(
      `INSERT INTO spaces_anonymous (space_uri, generation, ${kind}) VALUES (?, ?, ?)
    ON CONFLICT(space_uri, generation) DO UPDATE SET ${kind} = excluded.${kind}`,
    )
    .bind(space, generation, cid);
}

/** Only verified authority commits supply this CID. Policy need not be an
 * app-projected collection. Never infer the CID from the getRecord response. */
export function policyCheckpoint(
  db: Database,
  space: string,
  generation: number,
  rev: string,
  hash: Uint8Array,
  cid: string | null,
) {
  return db
    .prepare(
      `INSERT INTO spaces_anonymous (space_uri, generation, repo_rev, repo_hash, policy_cid)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(space_uri, generation) DO UPDATE SET
    repo_rev = excluded.repo_rev, repo_hash = excluded.repo_hash, policy_cid = excluded.policy_cid`,
    )
    .bind(space, generation, rev, hash, cid);
}

export async function checkpointPolicy(db: Database, state: SpaceRepoState) {
  return db
    .prepare(
      `SELECT policy_cid FROM spaces_anonymous WHERE space_uri = ? AND generation = ?
    AND repo_rev = ? AND repo_hash = ?`,
    )
    .bind(state.spaceUri, state.spaceGeneration, state.rev, state.commitHash)
    .first<{ policy_cid: string | null }>();
}

/** Commit alongside every checkpoint change, including the marker that
 * begins a recovery too large for one transaction, never with its chunks. A private/notification sync cannot bless its new rows
 * with a previous public lease. Keep the GC baseline across changes. */
export function writerChanged(db: Database, space: string, generation: number) {
  return db
    .prepare(
      `INSERT INTO spaces_writer_clock (space_uri, generation, token, observed_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(space_uri, generation) DO UPDATE SET
    token = excluded.token, approved_epoch = NULL`,
    )
    .bind(space, generation, crypto.randomUUID(), Date.now());
}

/** Old projections may have no clock yet. Never reset it on a retry/refollow. */
export async function writerClock(
  db: Database,
  space: string,
  generation: number,
) {
  await db
    .prepare(
      `INSERT INTO spaces_writer_clock (space_uri, generation, token, observed_at)
    SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM spaces_watches WHERE space_uri = ? AND generation = ?)
    ON CONFLICT(space_uri, generation) DO NOTHING`,
    )
    .bind(space, generation, crypto.randomUUID(), Date.now(), space, generation)
    .run();
  return db
    .prepare(
      `SELECT token, observed_at FROM spaces_writer_clock WHERE space_uri = ? AND generation = ?`,
    )
    .bind(space, generation)
    .first<{ token: string; observed_at: number }>();
}

export async function approveDirect(
  db: Database,
  space: string,
  fence: DirectAttempt,
  token: string,
  cid: string,
  expiresAt: number,
) {
  // The only operation that publishes an expiry. All evidence, including
  // the exact issuing attempt, is compared and recorded in one statement.
  if (expiresAt <= Date.now()) return;
  await db
    .prepare(
      `UPDATE spaces_direct_grants
    SET edition = attempt, expires_at = ?, writer_token = ?, epoch = ?, policy_cid = ?
    WHERE space_uri = ? AND generation = ? AND attempt = ? AND EXISTS (
      SELECT 1 FROM spaces_anonymous a JOIN spaces_writer_clock c
        ON c.space_uri = a.space_uri AND c.generation = a.generation
      WHERE a.space_uri = ? AND a.generation = ? AND c.token = ? AND a.epoch = ? AND a.policy_cid = ?)`,
    )
    .bind(
      expiresAt,
      token,
      fence.epoch,
      cid,
      space,
      fence.generation,
      fence.attempt,
      space,
      fence.generation,
      token,
      fence.epoch,
      cid,
    )
    .run();
}

export async function directEdition(
  db: Database,
  space: string,
  generation: number,
) {
  const row = await db
    .prepare(
      `SELECT g.edition, g.expires_at FROM spaces_anonymous a JOIN spaces_watches w
    ON w.space_uri = a.space_uri AND w.generation = a.generation
    JOIN spaces_direct_grants g ON g.space_uri = a.space_uri AND g.generation = a.generation
      AND g.epoch = a.epoch AND g.policy_cid = a.policy_cid
    JOIN spaces_writer_clock c ON c.space_uri = a.space_uri AND c.generation = a.generation
      AND c.token = g.writer_token
    JOIN spaces_repo_state r ON r.space_uri = a.space_uri AND r.space_generation = a.generation
      AND r.repo_did = w.authority_did
    WHERE a.space_uri = ? AND a.generation = ? AND g.edition IS NOT NULL
      AND w.public_read = 1 AND w.status IN ('active', 'idle')
      AND a.repo_rev = r.rev AND a.repo_hash = r.commit_hash`,
    )
    .bind(space, generation)
    .first<{ edition: string; expires_at: number }>();
  return row && Number(row.expires_at) > Date.now()
    ? { id: row.edition, expiresAt: Number(row.expires_at) }
    : null;
}
