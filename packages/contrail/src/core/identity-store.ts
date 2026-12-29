import type { ResolvedIdentity } from "./client";
import { pdsExcluded, rememberRepositoryHost, repositoryExcludedByDid, rulesFor } from "./exclusion-rules";
import { labelBackfillEnqueueStatements } from "./moderation";
import type { ContrailConfig, Database, Statement } from "./types";

/** A lookup attempt throttles retries, but only fields actually returned by
 * the resolver gain freshness. NULL clocks on pre-upgrade rows inherit the
 * original resolved_at (now the handle clock). Never write cached fallbacks. */
export async function saveIdentity(
  db: Database,
  did: string,
  resolved: ResolvedIdentity | undefined,
  started: number,
  // null: observed missing; undefined: handle lookup, DID unknown until now.
  observed: number | null | undefined,
  config?: ContrailConfig,
): Promise<void> {
  const handle = resolved?.handle ?? null;
  const pds = resolved?.pds ?? null;
  if (config && repositoryExcludedByDid(config, did)) return;
  if (config && pds && pdsExcluded(config, pds)) {
    rememberRepositoryHost(config, did, pds);
    return;
  }

  // Keep the compare-and-swap token monotone even across same-ms events.
  const attempted = Math.max(Date.now(), (observed ?? 0) + 1);
  if (observed != null) {
    // UPDATE only: neither resurrect a deleted identity nor replace a newer
    // lookup or Jetstream event that won while this request was in flight.
    await db.prepare(`UPDATE identities SET
        handle = COALESCE(?, handle), pds = COALESCE(?, pds), attempted_at = ?,
        resolved_at = COALESCE(?, resolved_at),
        pds_resolved_at = COALESCE(?, pds_resolved_at, resolved_at)
      WHERE did = ? AND COALESCE(attempted_at, resolved_at) = ?`)
      .bind(handle, pds, attempted, handle ? started : null, pds ? started : null, did, observed)
      .run();
  } else {
    const conflict = observed === null ? "DO NOTHING" : `DO UPDATE SET
      handle = excluded.handle, resolved_at = excluded.resolved_at, attempted_at = excluded.attempted_at,
      pds = COALESCE(excluded.pds, identities.pds),
      pds_resolved_at = COALESCE(excluded.pds_resolved_at, identities.pds_resolved_at, identities.resolved_at)
      WHERE COALESCE(identities.attempted_at, identities.resolved_at) < excluded.resolved_at`;
    const statement = db.prepare(`INSERT INTO identities
        (did, handle, pds, resolved_at, attempted_at, pds_resolved_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(did) ${conflict}`)
      .bind(did, handle, pds, handle ? started : 0, attempted, pds ? started : null);
    const queued = labelBackfillEnqueueStatements(db, [did], config, true);
    if (queued.length) await db.batch([...queued, statement]);
    else await statement.run();
  }

  // A conditional write may have lost. Never publish its candidate to the
  // admission cache; let the next check compare the durable host clocks.
  if (config && pds) {
    const rules = rulesFor(config);
    const known = rules?.known.get(did);
    if (rules && known && !rules.hosts.has(known)) rules.known.delete(did);
  }
}

/** Rows for authors that have none, for the batch that stores their records.
 * The row is what makes an actor known to followers, labels and account
 * events. Its handle and PDS are looked up afterwards by the cycle or by
 * explicit enrichment: the row counts as stale from the start. An
 * existing row is left alone. */
export function identityPlaceholderStatements(
  db: Database,
  dids: string[],
  config?: ContrailConfig,
): Statement[] {
  if (dids.length === 0) return [];
  const statements = labelBackfillEnqueueStatements(db, dids, config, true);
  // D1 allows 100 parameters a statement.
  for (let index = 0; index < dids.length; index += 100) {
    const chunk = dids.slice(index, index + 100);
    statements.push(
      db
        .prepare(
          `INSERT INTO identities (did, resolved_at) VALUES ${chunk.map(() => "(?, 0)").join(", ")} ON CONFLICT(did) DO NOTHING`,
        )
        .bind(...chunk),
    );
  }
  return statements;
}
