import type { Database, Statement } from "@atmo-dev/contrail";
import type { SpaceRepoState } from "./storage";

export const POLICY_COLLECTION = "com.atproto.space.policy";

export interface AnonymousFence {
  generation: number;
  epoch: number;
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
      THEN 1 ELSE 0 END`,
      )
      .bind(space, fence.generation, fence.epoch, space, fence.generation),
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

/** Commit alongside every visible checkpoint change, never with an invisible
 * STAR staging batch. A private/notification sync cannot bless its new rows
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
  fence: AnonymousFence,
  token: string,
  cid: string,
) {
  // CAS across the final listing comparison and authenticated policy read.
  await db
    .prepare(
      `UPDATE spaces_writer_clock SET approved_epoch = ?
    WHERE space_uri = ? AND generation = ? AND token = ? AND EXISTS (
      SELECT 1 FROM spaces_anonymous WHERE space_uri = ? AND generation = ?
        AND epoch = ? AND direct_cid = ? AND policy_cid = ?)`,
    )
    .bind(
      fence.epoch,
      space,
      fence.generation,
      token,
      space,
      fence.generation,
      fence.epoch,
      cid,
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
      `SELECT c.token, a.epoch, w.public_until FROM spaces_anonymous a JOIN spaces_watches w
    ON w.space_uri = a.space_uri AND w.generation = a.generation
    JOIN spaces_writer_clock c ON c.space_uri = a.space_uri AND c.generation = a.generation
      AND c.approved_epoch = a.epoch
    JOIN spaces_repo_state r ON r.space_uri = a.space_uri AND r.space_generation = a.generation
      AND r.repo_did = w.authority_did
    WHERE a.space_uri = ? AND a.generation = ? AND a.direct_cid IS NOT NULL
      AND w.public_read = 1 AND w.status IN ('active', 'idle')
      AND a.repo_rev = r.rev AND a.repo_hash = r.commit_hash AND a.direct_cid = a.policy_cid`,
    )
    .bind(space, generation)
    .first<{ token: string; epoch: number; public_until: number | null }>();
  return row && Number(row.public_until) > Date.now()
    ? `${row.epoch}:${row.token}`
    : null;
}
