import { invalidatePds } from "./client";
import { JETSTREAM_V2_SEQ_THRESHOLD } from "./jetstream-live";
import { cachedRepositoryDecision, excludesByPds, findExcludedRepositories } from "./exclusion";
import { rulesFor } from "./exclusion-rules";
import { applyIdentityEventStatement } from "./identity";
import { identityPlaceholderStatements } from "./identity-store";
import type { ContrailConfig, Database, Statement } from "./types";

/** Called before inserting placeholders, in the same transaction. Only the
 * first admission schedules profile work. No periodic scan of authors. */
export function newAuthorStatements(db: Database, config: ContrailConfig, dids: string[]): Statement[] {
  const work: Statement[] = [];
  if (config.profiles?.length) {
    for (let i = 0; i < dids.length; i += 98) {
      const page = dids.slice(i, i + 98);
      work.push(db.prepare(`WITH authors(did) AS (VALUES ${page.map(() => "(?)").join(",")})
        INSERT INTO actor_work (did, profiles, due, generation)
        SELECT did, 1, ?, ? FROM authors a WHERE NOT EXISTS (SELECT 1 FROM identities i WHERE i.did = a.did)
        ON CONFLICT(did) DO UPDATE SET profiles = 1, generation = excluded.generation`)
        .bind(...page, Date.now(), crypto.randomUUID()));
    }
  }
  return [...work, ...identityPlaceholderStatements(db, dids, config)];
}

export type IdentityUpdate = [did: string, handle: string | null];

/** A local candidate alone is not proof: update its placeholder only if
 * projection actually admits it. Durable known actors may lack a row. */
export async function identityStatements(
  db: Database, config: ContrailConfig, updates: IdentityUpdate[], known: ReadonlySet<string>,
  cursor?: number | null, namespace?: string | null,
): Promise<Statement[]> {
  if (!updates.length) return [];
  // The checkpoint upsert itself ignores a slower overlapping writer. Its
  // handle and migration side effects must be no-ops in that case too.
  const guard = cursor != null && cursor < JETSTREAM_V2_SEQ_THRESHOLD ? {
    sql: `AND NOT EXISTS (SELECT 1 FROM cursor WHERE id = 1 AND COALESCE(namespace, '') = ?
      AND time_us < ${JETSTREAM_V2_SEQ_THRESHOLD} AND time_us >= ?)`,
    args: [namespace ?? "", cursor],
  } : { sql: "", args: [] };
  const dids = updates.map(([did]) => did);
  const rules = rulesFor(config);
  for (const did of dids) {
    if (cachedRepositoryDecision(config, did) === "admitted") rules?.known.delete(did);
  }
  const { excluded, unresolved } = await findExcludedRepositories(db, config, dids, { lookup: new Set() });
  const allowed = updates.filter(([did]) => !excluded.has(did));
  const statements = identityPlaceholderStatements(db,
    allowed.map(([did]) => did).filter(did => known.has(did) && !unresolved.has(did)), config);
  const now = Date.now();
  for (const [did, handle] of allowed) {
    statements.push(applyIdentityEventStatement(db, did, handle, now, guard));
    if (excludesByPds(config)) {
      statements.push(db.prepare(`DELETE FROM repo_hosts WHERE did = ? AND EXISTS
        (SELECT 1 FROM identities WHERE did = ?) ${guard.sql}`).bind(did, did, ...guard.args));
    }
    if (handle === null) {
      statements.push(db.prepare(`INSERT INTO actor_work (did, profiles, due, generation)
        SELECT did, 0, ?, ? FROM identities WHERE did = ? ${guard.sql}
        ON CONFLICT(did) DO UPDATE SET due = excluded.due, generation = excluded.generation`)
        .bind(now, crypto.randomUUID(), did, ...guard.args));
    }
  }
  return statements;
}

/** Admission may have primed caches while processing records in this batch.
 * Drop them only after the checkpoint (including its PDS invalidation) wins. */
export function committedIdentities(config: ContrailConfig, updates: IdentityUpdate[]) {
  const rules = rulesFor(config);
  for (const [did] of updates) {
    invalidatePds(did);
    if (cachedRepositoryDecision(config, did) === "excluded") continue;
    rules?.known.delete(did);
    rules?.unresolved.delete(did);
  }
}
