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

export async function directPolicyMatches(
  db: Database,
  space: string,
  generation: number,
) {
  return Boolean(
    await db
      .prepare(
        `SELECT 1 FROM spaces_anonymous a JOIN spaces_watches w
    ON w.space_uri = a.space_uri AND w.generation = a.generation
    JOIN spaces_repo_state r ON r.space_uri = a.space_uri AND r.space_generation = a.generation
      AND r.repo_did = w.authority_did
    WHERE a.space_uri = ? AND a.generation = ? AND a.direct_cid IS NOT NULL
      AND w.public_until > ? AND w.public_read = 1 AND w.status IN ('active', 'idle')
      AND a.repo_rev = r.rev AND a.repo_hash = r.commit_hash AND a.direct_cid = a.policy_cid`,
      )
      .bind(space, generation, Date.now())
      .first(),
  );
}
