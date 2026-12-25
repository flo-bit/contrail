import type { Did } from "@atcute/lexicons";
import type { ContrailConfig, Database, Logger, Statement } from "./types";
import { isDid, isHandle } from "@atcute/lexicons/syntax";
import { resolveIdentityOnce } from "./client";
import { saveIdentity } from "./identity-store";

const STALE_MS = 24 * 60 * 60 * 1000; // 24 hours
const HYDRATION_IDENTITY_REFRESH_TIMEOUT_MS = 2_000;
/** After a did:plc lookup times out, hydration in this process answers from
 * stored handles for this long, so a slow resolver cannot hold every read. */
export const HYDRATION_REFRESH_PAUSE_MS = 60_000;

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
  requests?: { used: number },
): Promise<Identity> {
  const { identity: resolved, at } = await resolveIdentityOnce(identifier, config, signal, requests);
  const observed = cached ? cached.attempted_at ?? cached.resolved_at : null;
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

let hydrationRefreshPausedUntil = 0;

/** @internal */
export function __resetIdentityRefreshForTests(): void {
  hydrationRefreshPausedUntil = 0;
}

/** Whether hydration is answering from stored handles after a timeout. */
export function hydrationRefreshPaused(): boolean {
  return Date.now() < hydrationRefreshPausedUntil;
}

/** Whether a stored identity is older than the refresh interval (24 hours). */
export function identityStale(resolvedAt: number): boolean {
  return isStale(resolvedAt);
}

/** Settle with `promise`, or reject once `signal` aborts, whichever is first.
 * A configured resolver may ignore the signal; the read does not wait on it. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function refreshIdentity(
  db: Database,
  did: string,
  observed: number,
  config?: ContrailConfig,
): Promise<void> {
  const signal = AbortSignal.timeout(HYDRATION_IDENTITY_REFRESH_TIMEOUT_MS);
  let lookup: Awaited<ReturnType<typeof resolveIdentityOnce>> | undefined;
  try {
    lookup = await untilAborted(resolveIdentityOnce(did, config, signal), signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    // A did:plc lookup that times out means the resolver or PLC is slow, so
    // stop waiting on it for a while. A did:web host is one account's problem.
    if (did.startsWith("did:plc:")) {
      hydrationRefreshPausedUntil = Date.now() + HYDRATION_REFRESH_PAUSE_MS;
    }
  }
  await saveIdentity(db, did, lookup?.identity, lookup?.at ?? Date.now(), observed, config);
}

/**
 * Re-resolve stored identities whose handle may be out of date, in parallel,
 * each bounded by a short timeout. Profile hydration uses this so a handle
 * change reaches readers even when the account writes nothing that is indexed.
 */
export async function refreshIdentities(
  db: Database,
  stale: Array<[string, number]>,
  config?: ContrailConfig,
): Promise<void> {
  if (hydrationRefreshPaused()) return;
  await Promise.allSettled(
    stale.filter(([did]) => isDid(did)).map(([did, at]) => refreshIdentity(db, did, at, config)),
  );
}

export async function resolveActor(
  db: Database,
  actor: string,
  config?: ContrailConfig,
): Promise<string | null> {
  if (isDid(actor)) return actor;
  if (!isHandle(actor)) return null;

  // Look up handle in identities table
  const cached = await db
    .prepare("SELECT did, resolved_at FROM identities WHERE handle = ? ORDER BY resolved_at DESC LIMIT 1")
    .bind(actor)
    .first<{ did: string; resolved_at: number }>();

  if (cached && !isStale(cached.resolved_at)) return cached.did;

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
 * UPDATE-only — does not create a row for unknown DIDs (we'd lack PDS, and
 * partial rows confuse the rest of the pipeline). PDS column is left
 * untouched; it gets refreshed lazily via `getPDS` / next slingshot resolve.
 */
export function applyIdentityEventStatement(
  db: Database,
  did: string,
  handle: string,
  updatedAt = Date.now(),
): Statement {
  return db
    .prepare(`UPDATE identities SET handle = ?, resolved_at = ?, attempted_at = ?,
      pds_resolved_at = COALESCE(pds_resolved_at, resolved_at) WHERE did = ?`)
    .bind(handle, updatedAt, updatedAt, did);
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
  /** The requests of the cycle. Those of a lookup are counted here as they
   * are made, and no lookup starts once they are used up. */
  requests?: { used: number; max: number };
  /** Lookups started. */
  made: number;
  /** Lookups not started: the deadline had passed, the requests were used up,
   * or the resolver is slow. */
  skipped: number;
  /** Lookups that were cut off, or whose result could not be saved. */
  failed: number;
  /** A `did:plc` lookup was cut off, so the resolver or PLC is slow, and no
   * further lookup starts. A `did:web` host is one account's problem. */
  resolverSlow?: boolean;
}

/** Those of `dids`, at most 50, that `refreshStaleIdentities` would not look
 * up now. An actor with an identity is also known, so it gets no backfill of
 * its followers. With `withPds`, only those whose PDS is saved as well. */
export async function freshIdentityDids(db: Database, dids: string[], withPds = false): Promise<string[]> {
  if (dids.length === 0) return [];
  const rows = await db
    .prepare(
      `SELECT did FROM identities WHERE did IN (${dids.map(() => "?").join(",")}) AND COALESCE(attempted_at, resolved_at) >= ?${withPds ? " AND pds IS NOT NULL" : ""}`,
    )
    .bind(...dids, Date.now() - STALE_MS)
    .all<{ did: string }>();
  return (rows.results ?? []).map((row) => row.did);
}

/** Look up the identities among `dids` that are missing or stale, one after the
 * other. With `lookups`, a few at a time: each is limited in time, and none
 * starts after the deadline, without requests left or once one was cut off. For a lookup that is
 * skipped or cut off nothing is saved, so the author's next record or profile
 * read looks again. */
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
  const toRefresh: Array<[string, CachedIdentity | undefined]> = [];

  const BATCH = 50;
  for (let i = 0; i < unique.length; i += BATCH) {
    const chunk = unique.slice(i, i + BATCH);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await db
      .prepare(`SELECT did, handle, pds, resolved_at, attempted_at FROM identities WHERE did IN (${placeholders})`)
      .bind(...chunk)
      .all<CachedIdentity>();

    const found = new Map((rows.results ?? []).map((r) => [r.did, r]));
    for (const did of chunk) {
      const cached = found.get(did);
      if (!cached || (cached.attempted_at ?? cached.resolved_at) < staleThreshold) {
        toRefresh.push([did, cached]);
      }
    }
  }

  let next = 0;
  const worker = async () => {
    while (next < toRefresh.length) {
      const [did, cached] = toRefresh[next++]!;
      const left = lookups ? lookups.deadline - Date.now() : Infinity;
      const spent = lookups?.requests && lookups.requests.used >= lookups.requests.max;
      if (lookups && (left <= 0 || spent || lookups.resolverSlow)) {
        lookups.skipped++;
        continue;
      }
      if (lookups) lookups.made++;
      const signal = lookups && AbortSignal.timeout(Math.min(BOUNDED_LOOKUP_TIMEOUT_MS, left));
      try {
        await fetchAndSave(db, did, cached, config, signal, lookups?.requests);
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
