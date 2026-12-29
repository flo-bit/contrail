import { isDid } from "@atcute/lexicons/syntax";
import { resolveIdentityOnce, validateExternalUrl } from "./client";
import { cachedRepositoryDecision, findExcludedRepositories, pdsExcluded, saveRepositoryHost } from "./exclusion";
import { saveIdentity } from "./identity-store";
import { ingestRecords } from "./ingest";
import { hiddenSubjects, visibleRecordSql } from "./moderation";
import { readIndexedProfiles, requestProfile } from "./router/profiles";
import { collectionAcquisition, normalizeProfileConfig, recordsTableName, repositoryAllowed, type ContrailConfig, type Database, type IngestEvent } from "./types";

const PAGE = 40;
export interface ProfileStats {
  authors: number; resolved: number; fetched: number; missing: number; failed: number;
  /** Stopped early to leave time for live replay. Resume with --only profiles. */
  deferred?: boolean;
}
const emptyStats = (): ProfileStats => ({ authors: 0, resolved: 0, fetched: 0, missing: 0, failed: 0 });

interface Actor { did: string; profiles: number }
interface Row { did: string; handle: string | null; pds: string | null; observed: number; resolved_at: number }

/** Isolate only data errors. A busy, unavailable or misconfigured database
 * must fail the drain without consuming the authors' retry budgets. */
function isDataError(error: unknown): boolean {
  const { code, errcode, message } = (error ?? {}) as { code?: string; errcode?: number; message?: string };
  // SQLSTATE class 22 includes JSONB Unicode errors. D1 wraps SQLite's
  // SQLITE_TOOBIG (18) in the message rather than exposing the code.
  return /^22[A-Z0-9]{3}$/.test(code ?? "") || code === "SQLITE_TOOBIG" || errcode === 18 ||
    !!message?.includes("SQLITE_TOOBIG");
}

async function storeProfiles(
  db: Database, config: ContrailConfig, events: IngestEvent[], stats: ProfileStats, failed: Set<string>,
): Promise<void> {
  if (!events.length) return;
  let result;
  try {
    result = await ingestRecords(db, events, config);
  } catch (error) {
    if (!isDataError(error)) throw error;
    if (events.length === 1) {
      failed.add(events[0]!.did);
      return;
    }
    const mid = Math.floor(events.length / 2);
    await storeProfiles(db, config, events.slice(0, mid), stats, failed);
    await storeProfiles(db, config, events.slice(mid), stats, failed);
    return;
  }
  stats.fetched += result.accepted.length;
  const dropped = result.dropped;
  if (dropped.invalidRecord || dropped.lexiconValidation || dropped.cidMismatch || dropped.cidEncoding || dropped.missingCid) {
    const saved = new Set(result.accepted.map(e => e.uri));
    for (const event of events) if (!saved.has(event.uri)) failed.add(event.did);
  }
}

/** A bounded page, shared by CLI repair and live work. Network fanout is
 * capped separately from projection: one ingest transaction for the page. */
async function enrich(db: Database, config: ContrailConfig, actors: Actor[], stats: ProfileStats, deadline = Infinity) {
  const failed = new Set<string>();
  const deferred = new Set<string>();
  const dids = actors.map(a => a.did).filter(isDid);
  const hidden = await hiddenSubjects(db, dids);
  const visible = dids.filter(did => !hidden.has(did));
  const { excluded } = await findExcludedRepositories(db, config, visible, { lookup: new Set() });
  const allowed = visible.filter(did => !excluded.has(did));
  if (!allowed.length) return { failed, deferred };
  stats.authors += allowed.length;
  const profiles = (config.profiles ?? []).map(normalizeProfileConfig);
  const targets = new Set(actors.filter(a => a.profiles).map(a => a.did));
  const indexed = await readIndexedProfiles(db, profiles, allowed.filter(did => targets.has(did)), config, true);
  const rows = async () => {
    const result = await db.prepare(`SELECT did, handle, pds, resolved_at, COALESCE(attempted_at, resolved_at) AS observed
      FROM identities WHERE did IN (${allowed.map(() => "?").join(",")})`).bind(...allowed).all<Row>();
    return new Map(result.results.map(row => [row.did, row]));
  };
  const timeout = () => AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now())));
  const before = await rows();
  // Two identity workers also bound the number of concurrent D1 saves.
  const pending = allowed.slice();
  async function resolve() {
    while (pending.length) {
      const did = pending.shift()!;
      const row = before.get(did);
      // An explicit repair also covers a missed event before the upgrade.
      const freshHandle = row?.handle && row.resolved_at > Date.now() - 86_400_000;
      if (freshHandle && row.pds) continue;
      if (Date.now() >= deadline) { deferred.add(did); continue; }
      const lookup = await resolveIdentityOnce(did, config, timeout()).catch(() => null);
      if (!lookup) { failed.add(did); continue; }
      try {
        const { identity, at, primed } = lookup;
        if (!identity || identity.did !== did || (primed && at < (row?.observed ?? 0))) { failed.add(did); continue; }
        if (identity.pds && pdsExcluded(config, identity.pds)) {
          await saveRepositoryHost(db, config, did, identity.pds);
          excluded.add(did);
          continue;
        }
        if (!identity.pds || (!freshHandle && !identity.handle)) failed.add(did);
        // A PDS repair is not evidence against a recent Jetstream handle.
        await saveIdentity(db, did, freshHandle ? { ...identity, handle: null } : identity,
          at, row?.observed ?? null, config);
        stats.resolved++;
      } catch (error) {
        if (!isDataError(error)) {
          pending.length = 0;
          throw error;
        }
        failed.add(did);
      }
    }
  }
  const workers = await Promise.allSettled([resolve(), resolve()]);
  for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
  // A concurrent event may have won the conditional identity write.
  const current = await rows();
  for (const did of allowed) {
    const row = current.get(did);
    if (!deferred.has(did) && !excluded.has(did) && (!row?.pds || !row.handle)) failed.add(did);
  }
  const events: IngestEvent[] = [];
  const misses: { did: string; uri: string }[] = [];
  const hosts = new Map<string, typeof indexed.missingProfiles>();
  for (const item of indexed.missingProfiles) {
    const { did } = item;
    const pds = current.get(did)?.pds;
    if (!pds || failed.has(did) || deferred.has(did) || !repositoryAllowed(config, item.profile.collection, did) ||
      excluded.has(did) || cachedRepositoryDecision(config, did) === "excluded" || pdsExcluded(config, pds)) continue;
    if (!validateExternalUrl(pds, config.networkOverrides?.additionalAllowedHosts)) { failed.add(did); continue; }
    const host = new URL(pds).hostname;
    if (!hosts.has(host)) hosts.set(host, []);
    hosts.get(host)!.push(item);
  }
  const groups = [...hosts.values()];
  async function fetchHost() {
    while (groups.length) {
      const group = groups.shift()!;
      for (const { did, profile } of group) {
        if (Date.now() >= deadline) { deferred.add(did); continue; }
        try {
          const event = await requestProfile(config, did, profile, current.get(did)!.pds!, timeout());
          if (event === "missing") misses.push({ did, uri: `at://${did}/${profile.collection}/${profile.rkey ?? "self"}` });
          else events.push(event);
        } catch { failed.add(did); }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(groups.length, 6) }, fetchHost));
  // Do not publish a result (even RecordNotFound) from a host invalidated
  // during the fetch. Record races are separately guarded by ingestion.
  const latest = events.length || misses.length ? await rows() : current;
  const stillCurrent = ({ did }: { did: string }) => {
    if (latest.get(did)?.pds === current.get(did)?.pds) return true;
    failed.add(did);
    return false;
  };
  const absent = misses.filter(stillCurrent);
  if (absent.length) {
    const until = String(Date.now() + 86_400_000);
    await db.batch(absent.flatMap(({ uri }) => ["profile-absent:", "profile-miss:"].map(prefix =>
      db.prepare(`INSERT INTO _contrail_meta (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(prefix + uri, until))));
    stats.missing += absent.length;
  }
  await storeProfiles(db, config, events.filter(stillCurrent), stats, failed);
  stats.failed += failed.size;
  return { failed, deferred };
}

/** Explicit repair scans admitted discoverable authors only. The index and
 * authoritative negative entries are the resume ledger, not a cursor that
 * could skip a failed author. Never invoked by scheduled ingestion. */
export async function backfillProfiles(db: Database, config: ContrailConfig,
  { signal, prefetched, deadline = () => Infinity }: {
    signal?: AbortSignal; prefetched?: ProfileStats; deadline?: () => number;
  } = {},
) {
  const stats = { ...(prefetched ?? emptyStats()), failed: 0 };
  for (const [key, collection] of Object.entries(config.collections)) {
    if (collectionAcquisition(collection).mode !== "discover") continue;
    let after = "";
    for (;;) {
      signal?.throwIfAborted();
      if (deadline() <= Date.now()) return { ...stats, deferred: true };
      const { results } = await db.prepare(`SELECT DISTINCT r.did, 1 AS profiles FROM ${recordsTableName(key)} r
        WHERE r.did > ? AND ${visibleRecordSql("r")} ORDER BY r.did LIMIT ${PAGE}`).bind(after).all<Actor>();
      if (!results.length) break;
      const page = await enrich(db, config, results, stats, deadline());
      if (page.deferred.size || deadline() <= Date.now()) return { ...stats, deferred: true };
      after = results.at(-1)!.did;
      if (results.length < PAGE) break;
    }
  }
  return stats;
}

/** Opportunistic lane: keep at most one page in flight while importing.
 * The final keyset pass covers busy periods, interruptions and failures. */
export function profilePrefetch(db: Database, config: ContrailConfig, deadline: () => number) {
  let running: Promise<void> | undefined;
  const stats = emptyStats();
  return {
    stats,
    offer(dids: string[]) {
      if (running || !dids.length) return;
      const until = Math.min(deadline(), Date.now() + 30_000);
      if (until <= Date.now()) return;
      running = enrich(db, config, dids.slice(0, PAGE).map(did => ({ did, profiles: 1 })), stats, until)
        .then(() => {}, error => config.logger?.warn(`Profile prefetch failed: ${error}`))
        .finally(() => { running = undefined; });
      return running;
    },
    drain: () => running,
  };
}

/** A small indexed queue, not a scan of all identities. Failures move to
 * the back; never acknowledge a newer event that arrived during a lookup. */
export async function drainActorWork(db: Database, config: ContrailConfig, deadline: number) {
  if (Date.now() >= deadline) return;
  // Two partial indexes: neither an outage nor a flood of new authors can
  // force a scan. Reserve eight retry slots, lending unused capacity either way.
  const now = Date.now();
  const { results } = await db.prepare(`WITH fresh AS (
      SELECT * FROM actor_work WHERE attempts = 0 AND due <= ? ORDER BY due, did LIMIT ${PAGE}
    ), retries AS (
      SELECT * FROM actor_work WHERE attempts > 0 AND due <= ? ORDER BY due, did LIMIT ${PAGE}
    ) SELECT * FROM fresh UNION ALL SELECT * FROM retries ORDER BY due, did`)
    .bind(now, now).all<Actor & { generation: string; attempts: number }>();
  if (!results.length) return;
  const fresh = results.filter(row => !row.attempts);
  const retries = results.filter(row => row.attempts);
  const take = Math.max(PAGE - 8, PAGE - retries.length);
  const page = [...fresh.slice(0, take), ...retries].slice(0, PAGE);
  const { failed, deferred } = await enrich(db, config, page, emptyStats(), deadline);
  const updates = [];
  for (const { did, generation, attempts } of page) {
    if (failed.has(did) && attempts < 3) {
      const due = Date.now() + 300_000 * 4 ** attempts;
      updates.push(db.prepare(`UPDATE actor_work SET due = ?, attempts = attempts + 1, generation = ?
        WHERE did = ? AND generation = ?`).bind(due, crypto.randomUUID(), did, generation));
    } else if (failed.has(did) || !deferred.has(did)) {
      updates.push(db.prepare("DELETE FROM actor_work WHERE did = ? AND generation = ?").bind(did, generation));
    }
  }
  if (updates.length) await db.batch(updates);
}
