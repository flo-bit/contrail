import type { Did } from "@atcute/lexicons";
import type { ContrailConfig, Database, Logger, Statement } from "./types";
import { isDid, isHandle } from "@atcute/lexicons/syntax";
import { resolveIdentityOnce } from "./client";
import { pdsExcluded, rememberRepositoryHost, repositoryExcludedByDid } from "./exclusion-rules";
import { labelBackfillEnqueueStatements } from "./moderation";

const STALE_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface Identity {
  did: string;
  handle: string | null;
  pds: string | null;
  resolved_at: number;
}

/** Whether `excludeRepos` keeps this identity out of the index. No I/O. */
function identityExcluded(identity: { did: string; pds: string | null }, config?: ContrailConfig): boolean {
  if (!config?.excludeRepos) return false;
  if (identity.pds) rememberRepositoryHost(config, identity.did, identity.pds);
  return repositoryExcludedByDid(config, identity.did) || pdsExcluded(config, identity.pds);
}

async function saveIdentity(db: Database, identity: Identity, config?: ContrailConfig): Promise<void> {
  // An excluded repository leaves no identity (nor label backfill) behind.
  if (identityExcluded(identity, config)) return;
  const statement = db
    .prepare(
      // COALESCE so a null handle/pds from a partial resolution never clobbers
      // a previously-resolved value (e.g. refreshStaleIdentities passes through
      // a null handle when slingshot omits it). A fresh non-null value still
      // overwrites — handle changes apply normally.
      "INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?) ON CONFLICT(did) DO UPDATE SET handle = COALESCE(excluded.handle, identities.handle), pds = COALESCE(excluded.pds, identities.pds), resolved_at = excluded.resolved_at"
    )
    .bind(identity.did, identity.handle, identity.pds, identity.resolved_at);
  const queued = labelBackfillEnqueueStatements(db, [identity.did], config, true);
  if (queued.length) await db.batch([...queued, statement]);
  else await statement.run();
}

function isStale(resolvedAt: number): boolean {
  return Date.now() - resolvedAt >= STALE_MS;
}

async function fetchAndSave(
  db: Database,
  identifier: string,
  cached?: Identity | null,
  config?: ContrailConfig,
  signal?: AbortSignal,
): Promise<Identity> {
  const resolved = await resolveIdentityOnce(identifier, config, signal);
  const identity: Identity = {
    did: resolved?.did ?? identifier,
    handle: resolved?.handle ?? cached?.handle ?? null,
    pds: resolved?.pds ?? cached?.pds ?? null,
    resolved_at: Date.now(),
  };
  await saveIdentity(db, identity, config);
  return identity;
}

export async function resolveIdentity(
  db: Database,
  did: Did,
  config?: ContrailConfig,
): Promise<Identity> {
  const cached = await db
    .prepare("SELECT did, handle, pds, resolved_at FROM identities WHERE did = ?")
    .bind(did)
    .first<Identity>();

  if (cached && !isStale(cached.resolved_at)) return cached;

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

/** Most stale identities one profile hydration re-resolves before it answers.
 * The rest keep their stored handle until a later read. */
export const MAX_HYDRATION_IDENTITY_REFRESHES = 10;
const HYDRATION_IDENTITY_REFRESH_TIMEOUT_MS = 2_000;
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
  config?: ContrailConfig,
): Promise<void> {
  const signal = AbortSignal.timeout(HYDRATION_IDENTITY_REFRESH_TIMEOUT_MS);
  try {
    await untilAborted(fetchAndSave(db, did, undefined, config, signal), signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    // A did:plc lookup that times out means the resolver or PLC is slow, so
    // stop waiting on it for a while. A did:web host is one account's problem.
    if (did.startsWith("did:plc:")) {
      hydrationRefreshPausedUntil = Date.now() + HYDRATION_REFRESH_PAUSE_MS;
    }
    // Saved like any failed lookup: the stored handle stays and is not tried
    // again for a day, so an unreachable host costs one wait a day.
    await saveIdentity(db, { did, handle: null, pds: null, resolved_at: Date.now() }, config);
  }
}

/**
 * Re-resolve stored identities whose handle may be out of date, in parallel,
 * each bounded by a short timeout. Concurrent calls on one `Database` object
 * share one lookup per DID. Profile hydration uses this so a handle change
 * reaches readers even when the account writes nothing that is indexed.
 */
export async function refreshIdentities(
  db: Database,
  dids: string[],
  config?: ContrailConfig,
): Promise<void> {
  if (hydrationRefreshPaused()) return;
  let inFlight = hydrationRefreshes.get(db);
  if (!inFlight) hydrationRefreshes.set(db, (inFlight = new Map()));
  const running = inFlight;
  await Promise.allSettled(
    [...new Set(dids)].filter(isDid).map((did) => {
      let pending = running.get(did);
      if (!pending) {
        pending = refreshIdentity(db, did, config).finally(() => running.delete(did));
        running.set(did, pending);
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
    .prepare("SELECT did, resolved_at FROM identities WHERE handle = ?")
    .bind(actor)
    .first<{ did: string; resolved_at: number }>();

  if (cached && !isStale(cached.resolved_at)) return cached.did;

  // Resolve via slingshot
  const resolved = await resolveIdentityOnce(actor, config);
  if (!resolved?.did || !isDid(resolved.did)) return null;

  await saveIdentity(db, {
    did: resolved.did,
    handle: resolved.handle ?? actor,
    pds: resolved.pds ?? null,
    resolved_at: Date.now(),
  }, config);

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
    .prepare("UPDATE identities SET handle = ?, resolved_at = ? WHERE did = ?")
    .bind(handle, updatedAt, did);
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

  const staleThreshold = Date.now() - STALE_MS;
  const toRefresh: string[] = [];

  const BATCH = 50;
  for (let i = 0; i < unique.length; i += BATCH) {
    const chunk = unique.slice(i, i + BATCH);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await db
      .prepare(`SELECT did, resolved_at FROM identities WHERE did IN (${placeholders})`)
      .bind(...chunk)
      .all<{ did: string; resolved_at: number }>();

    const found = new Map((rows.results ?? []).map((r) => [r.did, r.resolved_at]));
    for (const did of chunk) {
      const resolvedAt = found.get(did);
      if (resolvedAt === undefined || resolvedAt < staleThreshold) {
        toRefresh.push(did);
      }
    }
  }

  for (const did of toRefresh) {
    try {
      await fetchAndSave(db, did, undefined, config);
    } catch {
      // Silently skip unresolvable identities
    }
  }
}
