import type { Did } from "@atcute/lexicons";
import type { ContrailConfig, Database, Statement } from "./types";
import { isDid, isHandle } from "@atcute/lexicons/syntax";
import { resolveIdentityOnce } from "./client";
import { saveIdentity } from "./identity-store";

const STALE_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface Identity {
  did: string;
  handle: string | null;
  pds: string | null;
  /** Last successful handle resolution (milliseconds), or 0 if unknown. */
  resolved_at: number;
}

interface CachedIdentity extends Identity {
  attempted_at: number | null;
}

function isStale(resolvedAt: number): boolean {
  return Date.now() - resolvedAt >= STALE_MS;
}

async function fetchAndSave(
  db: Database,
  identifier: string,
  cached?: CachedIdentity | null,
  config?: ContrailConfig,
  signal?: AbortSignal,
): Promise<Identity> {
  const { identity: resolved, at, primed } = await resolveIdentityOnce(identifier, config, signal);
  const observed = cached ? cached.attempted_at ?? cached.resolved_at : null;
  if (primed && cached && observed !== null && at < observed) return cached;
  await saveIdentity(db, identifier, resolved, at, observed, config);
  return {
    did: identifier,
    handle: resolved?.handle ?? cached?.handle ?? null,
    pds: resolved?.pds ?? cached?.pds ?? null,
    resolved_at: resolved?.handle ? at : cached?.resolved_at ?? 0,
  };
}

export async function resolveIdentity(
  db: Database,
  did: Did,
  config?: ContrailConfig,
): Promise<Identity> {
  const cached = await db
    .prepare("SELECT did, handle, pds, resolved_at, attempted_at FROM identities WHERE did = ?")
    .bind(did)
    .first<CachedIdentity>();

  if (cached && !isStale(cached.attempted_at ?? cached.resolved_at)) {
    const { attempted_at, ...identity } = cached;
    return identity;
  }

  return fetchAndSave(db, did, cached, config);
}

export async function resolveIdentities(
  db: Database,
  dids: string[],
  config?: ContrailConfig,
): Promise<Map<string, Identity>> {
  const map = new Map<string, Identity>();
  if (dids.length === 0) return map;

  // Batch lookup from DB
  const BATCH = 50;
  for (let i = 0; i < dids.length; i += BATCH) {
    const chunk = dids.slice(i, i + BATCH);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await db
      .prepare(`SELECT did, handle, pds, resolved_at FROM identities WHERE did IN (${placeholders})`)
      .bind(...chunk)
      .all<Identity>();
    for (const row of rows.results ?? []) {
      map.set(row.did, row);
    }
  }

  // Resolve missing via slingshot directly (no redundant DB lookup)
  for (const did of dids) {
    if (map.has(did) || !isDid(did)) continue;
    try {
      const identity = await fetchAndSave(db, did, undefined, config);
      map.set(did, identity);
    } catch {
      // Silently skip unresolvable identities
    }
  }

  return map;
}

/** Public routing only, never ownership proof. Unknown, stale or ambiguous
 * mappings need a fresh handle lookup, not just a DID's last claim. */
export async function resolveActor(
  db: Database,
  actor: string,
  config?: ContrailConfig,
): Promise<string | null> {
  if (isDid(actor)) return actor;
  if (!isHandle(actor)) return null;

  const { results } = await db
    .prepare("SELECT did FROM identities WHERE handle = ? AND resolved_at > ? LIMIT 2")
    .bind(actor, Date.now() - STALE_MS)
    .all<{ did: string }>();
  if (results.length === 1) return results[0]!.did;

  // Resolve via slingshot
  const { identity: resolved, at } = await resolveIdentityOnce(actor, config);
  if (!resolved?.did || !isDid(resolved.did)) return null;

  const identity = { ...resolved, handle: resolved.handle ?? actor };
  await saveIdentity(db, resolved.did, identity, at, undefined, config);

  return resolved.did;
}

/**
 * Apply a handle change from a Jetstream `#identity` event.
 *
 * UPDATE only. Even an unchanged handle can signal a PDS migration. Advance
 * the CAS clock even for two observations in the same millisecond.
 */
export function applyIdentityEventStatement(
  db: Database,
  did: string,
  handle: string | null,
  updatedAt = Date.now(),
  guard: { sql: string; args: (string | number)[] } = { sql: "", args: [] },
): Statement {
  return db
    .prepare(`UPDATE identities SET handle = ?, resolved_at = ?,
      attempted_at = CASE WHEN COALESCE(attempted_at, resolved_at) >= ?
        THEN COALESCE(attempted_at, resolved_at) + 1 ELSE ? END,
      pds = NULL, pds_resolved_at = NULL WHERE did = ? ${guard.sql}`)
    .bind(handle, handle ? updatedAt : 0, updatedAt, updatedAt, did, ...guard.args);
}

export async function applyIdentityEvent(
  db: Database,
  did: string,
  handle: string
): Promise<void> {
  await applyIdentityEventStatement(db, did, handle).run();
}

/** Longest one lookup of a bounded refresh may take. */
const BOUNDED_LOOKUP_TIMEOUT_MS = 5_000;
/** Lookups of a bounded refresh that are open at one time. They do not depend
 * on each other: each is one request and one write for another author. */
const BOUNDED_LOOKUP_CONCURRENCY = 4;

/** Bounds and counts for the lookups of one scheduled cycle, shared by its
 * calls of `refreshStaleIdentities`. */
export interface IdentityLookups {
  /** Epoch ms after which no lookup starts; a running one is cut off. */
  deadline: number;
  /** Lookups started. */
  made: number;
  /** Lookups not started: the deadline had passed, or the resolver is slow.
   * Counts every author that was not looked at any more, also one whose
   * identity may have been fresh. */
  skipped: number;
  /** Lookups that were cut off, or whose result could not be saved. */
  failed: number;
  /** A `did:plc` lookup was cut off, so the resolver or PLC is slow, and no
   * further lookup starts. A `did:web` host is one account's problem. */
  resolverSlow?: boolean;
}

/** Look up the identities among `dids` that are missing or stale, one after the
 * other. With `lookups`, a few at a time: each is limited in time, and none
 * starts after the deadline or once one was cut off. For a lookup that is
 * skipped or cut off nothing is saved, so the author's next record can retry. */
export async function refreshStaleIdentities(
  db: Database,
  dids: string[],
  config?: ContrailConfig,
  lookups?: IdentityLookups,
): Promise<void> {
  if (dids.length === 0) return;

  const unique = [...new Set(dids)].filter(isDid);
  if (unique.length === 0) return;

  const staleThreshold = Date.now() - STALE_MS;

  // A chunk at a time: read which of its identities are missing or stale,
  // look those up, then the next. So the deadline is checked before every
  // read, and a long list does not spend the time on reading alone.
  const BATCH = 50;
  for (let i = 0; i < unique.length; i += BATCH) {
    if (lookups && (Date.now() >= lookups.deadline || lookups.resolverSlow)) {
      lookups.skipped += unique.length - i;
      return;
    }
    const chunk = unique.slice(i, i + BATCH);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await db
      .prepare(`SELECT did, handle, pds, resolved_at, attempted_at FROM identities WHERE did IN (${placeholders})`)
      .bind(...chunk)
      .all<CachedIdentity>();

    const found = new Map((rows.results ?? []).map((r) => [r.did, r]));
    const toRefresh: Array<[string, CachedIdentity | undefined]> = [];
    for (const did of chunk) {
      const cached = found.get(did);
      if (!cached || (cached.attempted_at ?? cached.resolved_at) < staleThreshold) {
        toRefresh.push([did, cached]);
      }
    }

    let next = 0;
    const worker = async () => {
      while (next < toRefresh.length) {
        const [did, cached] = toRefresh[next++]!;
        const left = lookups ? lookups.deadline - Date.now() : Infinity;
        if (lookups && (left <= 0 || lookups.resolverSlow)) {
          lookups.skipped++;
          continue;
        }
        if (lookups) lookups.made++;
        const signal = lookups && AbortSignal.timeout(Math.min(BOUNDED_LOOKUP_TIMEOUT_MS, left));
        try {
          await fetchAndSave(db, did, cached, config, signal);
        } catch {
          // Silently skip unresolvable identities
          if (!lookups) continue;
          lookups.failed++;
          if (signal!.aborted && did.startsWith("did:plc:")) lookups.resolverSlow = true;
        }
      }
    };
    await Promise.all(Array.from({ length: lookups ? BOUNDED_LOOKUP_CONCURRENCY : 1 }, worker));
  }
}
