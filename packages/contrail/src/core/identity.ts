import type { Did } from "@atcute/lexicons";
import type { ContrailConfig, Database, Logger, Statement } from "./types";
import { isDid, isHandle } from "@atcute/lexicons/syntax";
import { resolveIdentityOnce, type ResolvedIdentity } from "./client";
import { pdsExcluded, rememberRepositoryHost, repositoryExcludedByDid } from "./exclusion-rules";
import { labelBackfillEnqueueStatements } from "./moderation";

const STALE_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface Identity {
  did: string;
  handle: string | null;
  pds: string | null;
  /** When a lookup last brought back a handle or PDS. */
  resolved_at: number;
  /** When to re-resolve instead of a day after `resolved_at`: set by an
   * identity event (10 minutes on) or by a lookup that brought back no handle
   * (an hour on). Null once a lookup settles it. */
  refresh_at?: number | null;
}

/** The row a lookup started from. Its write is skipped if the row has changed
 * since (a handle update, an identity event or another lookup), so a lookup
 * that started before the change cannot overwrite it. `null` means there was
 * no row: the write then never replaces one that appeared meanwhile. */
export interface ObservedIdentity {
  did: string;
  resolved_at: number;
  refresh_at?: number | null;
}

/** Whether `excludeRepos` keeps this identity out of the index. No I/O. */
function identityExcluded(identity: { did: string; pds: string | null }, config?: ContrailConfig): boolean {
  if (!config?.excludeRepos) return false;
  if (identity.pds) rememberRepositoryHost(config, identity.did, identity.pds);
  return repositoryExcludedByDid(config, identity.did) || pdsExcluded(config, identity.pds);
}

async function saveIdentity(
  db: Database,
  identity: Identity,
  config?: ContrailConfig,
  observed?: ObservedIdentity | null,
): Promise<void> {
  // An excluded repository leaves no identity (nor label backfill) behind.
  if (identityExcluded(identity, config)) return;
  const statement = db
    .prepare(
      // COALESCE so a null handle/pds from a partial resolution never clobbers
      // a previously-resolved value (e.g. refreshStaleIdentities passes through
      // a null handle when slingshot omits it). A fresh non-null value still
      // overwrites — handle changes apply normally. A lookup that brought back
      // nothing keeps `resolved_at`, which the excludeRepos.pds decision reads.
      "INSERT INTO identities (did, handle, pds, resolved_at, refresh_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(did) " +
        (observed === null
          ? "DO NOTHING"
          : "DO UPDATE SET handle = COALESCE(excluded.handle, identities.handle), pds = COALESCE(excluded.pds, identities.pds), resolved_at = CASE WHEN excluded.handle IS NULL AND excluded.pds IS NULL THEN identities.resolved_at ELSE excluded.resolved_at END, refresh_at = excluded.refresh_at" +
            (observed ? " WHERE identities.resolved_at = ? AND COALESCE(identities.refresh_at, -1) = ?" : "")),
    )
    .bind(
      identity.did,
      identity.handle,
      identity.pds,
      identity.resolved_at,
      identity.refresh_at ?? null,
      ...(observed ? [observed.resolved_at, observed.refresh_at ?? -1] : []),
    );
  const queued = labelBackfillEnqueueStatements(db, [identity.did], config, true);
  if (queued.length) await db.batch([...queued, statement]);
  else await statement.run();
}

/** When a stored identity is next due for a lookup. */
function identityDueAt(row: { resolved_at: number; refresh_at?: number | null }): number {
  return row.refresh_at ?? row.resolved_at + STALE_MS;
}

/** Whether a stored identity is due for a lookup: a day after it was last
 * resolved, or at its `refresh_at` when one is set. */
export function identityDue(
  row: { resolved_at: number; refresh_at?: number | null },
  now = Date.now(),
): boolean {
  return identityDueAt(row) <= now;
}

/** Save what a lookup brought back. A lookup that brought back no handle (it
 * failed, or the resolver answered without one under load) is retried within
 * the hour instead of settling the stored identity for a day. */
async function saveResolution(
  db: Database,
  identifier: string,
  resolved: ResolvedIdentity | undefined,
  cached: Identity | null | undefined,
  config?: ContrailConfig,
  observed?: ObservedIdentity | null,
): Promise<Identity> {
  const now = Date.now();
  const did = resolved?.did ?? identifier;
  const refreshAt = resolved?.handle ? null : now + IDENTITY_RETRY_MS;
  await saveIdentity(
    db,
    {
      did,
      handle: resolved?.handle ?? null,
      pds: resolved?.pds ?? null,
      resolved_at: now,
      refresh_at: refreshAt,
    },
    config,
    observed,
  );
  return {
    did,
    handle: resolved?.handle ?? cached?.handle ?? null,
    pds: resolved?.pds ?? cached?.pds ?? null,
    resolved_at: resolved?.handle || resolved?.pds ? now : (cached?.resolved_at ?? now),
    refresh_at: refreshAt,
  };
}

async function fetchAndSave(
  db: Database,
  identifier: string,
  cached?: Identity | null,
  config?: ContrailConfig,
  observed?: ObservedIdentity | null,
): Promise<Identity> {
  const resolved = await resolveIdentityOnce(identifier, config);
  return saveResolution(db, identifier, resolved, cached, config, observed);
}

export async function resolveIdentity(
  db: Database,
  did: Did,
  config?: ContrailConfig,
): Promise<Identity> {
  const cached = await db
    .prepare("SELECT did, handle, pds, resolved_at, refresh_at FROM identities WHERE did = ?")
    .bind(did)
    .first<Identity>();

  if (cached && !identityDue(cached)) return cached;

  return fetchAndSave(db, did, cached, config, cached);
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
      .prepare(`SELECT did, handle, pds, resolved_at, refresh_at FROM identities WHERE did IN (${placeholders})`)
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
      const identity = await fetchAndSave(db, did, undefined, config, null);
      map.set(did, identity);
    } catch {
      // Silently skip unresolvable identities
    }
  }

  return map;
}

/** Most stale identities one profile hydration re-resolves before it answers.
 * The rest keep their stored handle until a later read. */
export const MAX_HYDRATION_IDENTITY_REFRESHES = 10;
const HYDRATION_IDENTITY_REFRESH_TIMEOUT_MS = 2_000;
/** A re-resolution that brings back no handle is retried after an hour, not
 * a day, like a transient profile-fetch failure. */
export const IDENTITY_RETRY_MS = 60 * 60 * 1000;
/** After a did:plc lookup times out, hydration in this process answers from
 * stored handles for this long, so a slow resolver cannot hold every read. */
export const HYDRATION_REFRESH_PAUSE_MS = 60_000;

let hydrationRefreshPausedUntil = 0;
let hydrationRefreshes = new WeakMap<Database, Map<string, Promise<void>>>();

/** @internal */
export function __resetIdentityRefreshForTests(): void {
  hydrationRefreshPausedUntil = 0;
  hydrationRefreshes = new WeakMap();
}

/** Whether hydration is answering from stored handles after a timeout. */
export function hydrationRefreshPaused(): boolean {
  return Date.now() < hydrationRefreshPausedUntil;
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
  observed: ObservedIdentity,
  config?: ContrailConfig,
): Promise<void> {
  const { did } = observed;
  const signal = AbortSignal.timeout(HYDRATION_IDENTITY_REFRESH_TIMEOUT_MS);
  let resolved: ResolvedIdentity | undefined;
  try {
    resolved = await untilAborted(resolveIdentityOnce(did, config, signal), signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    // A did:plc lookup that times out means the resolver or PLC is slow, so
    // stop waiting on it for a while. A did:web host is one account's problem.
    if (did.startsWith("did:plc:")) {
      hydrationRefreshPausedUntil = Date.now() + HYDRATION_REFRESH_PAUSE_MS;
    }
  }
  await saveResolution(db, did, resolved, undefined, config, observed);
}

/**
 * Re-resolve stored identities whose handle may be out of date, in parallel,
 * each bounded by a short timeout. Concurrent calls on one `Database` object
 * share one lookup per DID; a wrapper built per request does not, which costs
 * a repeated lookup but no wrong write, since each write is skipped if the row
 * changed after it was read. Profile hydration uses this so a handle change
 * reaches readers even when the account writes nothing that is indexed.
 */
export async function refreshIdentities(
  db: Database,
  rows: ObservedIdentity[],
  config?: ContrailConfig,
): Promise<void> {
  if (hydrationRefreshPaused()) return;
  let inFlight = hydrationRefreshes.get(db);
  if (!inFlight) hydrationRefreshes.set(db, (inFlight = new Map()));
  const running = inFlight;
  const seen = new Set<string>();
  await Promise.allSettled(
    rows
      .filter((row) => isDid(row.did) && !seen.has(row.did) && seen.add(row.did))
      .map((row) => {
        let pending = running.get(row.did);
        if (!pending) {
          pending = refreshIdentity(db, row, config).finally(() =>
            running.delete(row.did),
          );
          running.set(row.did, pending);
        }
        return pending;
      }),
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
    .prepare("SELECT did, resolved_at, refresh_at FROM identities WHERE handle = ?")
    .bind(actor)
    .first<{ did: string; resolved_at: number; refresh_at: number | null }>();

  if (cached && !identityDue(cached)) return cached.did;

  // Resolve via slingshot
  const resolved = await resolveIdentityOnce(actor, config);
  if (!resolved?.did || !isDid(resolved.did)) return null;

  // Skip the write if the row this lookup started from changed meanwhile. A
  // handle that now names another account has no row read to compare, so
  // that account's row is written as found.
  await saveIdentity(db, {
    did: resolved.did,
    handle: resolved.handle ?? actor,
    pds: resolved.pds ?? null,
    resolved_at: Date.now(),
    refresh_at: null,
  }, config, cached?.did === resolved.did ? cached : undefined);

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
    .prepare("UPDATE identities SET handle = ?, resolved_at = ?, refresh_at = NULL WHERE did = ?")
    .bind(handle, updatedAt, did);
}

/** A stale mark takes effect this long after it is written, so the resolver
 * has seen the change before the identity is re-resolved: a lookup that still
 * returned the old handle would settle it for another day. Each mark sets
 * the due time, also for a row that was already due, so an account is
 * re-resolved this long after its latest identity event. */
export const IDENTITY_EVENT_SETTLE_MS = 10 * 60 * 1000;

/**
 * Mark stored identities to be re-resolved by the first read that checks
 * (profile hydration, `resolveIdentity`, `resolveActor`, the ingest refresh)
 * once `IDENTITY_EVENT_SETTLE_MS` has passed. For a Jetstream `#identity`
 * event that names no handle, which is the usual case: it says the account's
 * handle or PDS may have changed, not what to. Sets only `refresh_at`, so
 * `resolved_at` still says when the identity was last resolved. Re-resolving
 * updates the stored handle and PDS; `getPDS` may keep a PDS cached in memory
 * for up to an hour. UPDATE-only, so DIDs with no stored identity are no-ops.
 * Callers keep `dids` within 99, since D1 allows 100 bindings.
 */
export function markIdentitiesStaleStatement(
  db: Database,
  dids: readonly string[],
  now = Date.now(),
): Statement {
  return db
    .prepare(
      `UPDATE identities SET refresh_at = ? WHERE did IN (${dids.map(() => "?").join(",")})`,
    )
    .bind(now + IDENTITY_EVENT_SETTLE_MS, ...dids);
}

export async function applyIdentityEvent(
  db: Database,
  did: string,
  handle: string
): Promise<void> {
  await applyIdentityEventStatement(db, did, handle).run();
}

export async function refreshStaleIdentities(
  db: Database,
  dids: string[],
  config?: ContrailConfig,
): Promise<void> {
  if (dids.length === 0) return;

  const unique = [...new Set(dids)].filter(isDid);
  if (unique.length === 0) return;

  const now = Date.now();
  const toRefresh: Array<{ did: string; observed: ObservedIdentity | null }> = [];

  const BATCH = 50;
  for (let i = 0; i < unique.length; i += BATCH) {
    const chunk = unique.slice(i, i + BATCH);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await db
      .prepare(`SELECT did, resolved_at, refresh_at FROM identities WHERE did IN (${placeholders})`)
      .bind(...chunk)
      .all<ObservedIdentity>();

    const found = new Map((rows.results ?? []).map((r) => [r.did, r]));
    for (const did of chunk) {
      const row = found.get(did);
      if (!row) toRefresh.push({ did, observed: null });
      else if (identityDue(row, now)) toRefresh.push({ did, observed: row });
    }
  }

  for (const { did, observed } of toRefresh) {
    try {
      await fetchAndSave(db, did, undefined, config, observed);
    } catch {
      // Silently skip unresolvable identities
    }
  }
}
