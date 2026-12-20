import { primeResolvedIdentity, resolvePDS } from "./client";
import type { ContrailConfig, Database } from "./types";
import {
  boundedSet,
  excludesByPds,
  hostOf,
  MAX_KNOWN,
  MAX_UNRESOLVED,
  rememberRepositoryHost,
  rulesFor,
} from "./exclusion-rules";

export {
  excludesByPds,
  pdsExcluded,
  rememberRepositoryHost,
  repositoryExcludedByDid,
  __resetExclusionStateForTests,
} from "./exclusion-rules";

/** Marks that the `repo_hosts` table exists; see `ensureRepoHostsTable`. */
export const REPO_HOSTS_KEY = "repo_hosts_table";

export const REPO_HOSTS_DDL = (bigintType: string) =>
  `CREATE TABLE IF NOT EXISTS repo_hosts (did TEXT PRIMARY KEY, pds TEXT NOT NULL, resolved_at ${bigintType} NOT NULL)`;

const LOOKUP_CONCURRENCY = 8;
const LOOKUP_TIMEOUT_MS = 5_000;
/** A failed lookup is not repeated for the same author within this window. */
const UNRESOLVED_RETRY_MS = 5 * 60 * 1000;
/** After this many consecutive failures, across calls, lookups pause for
 * `OUTAGE_PAUSE_MS` and new authors stay undecided without a request. */
const MAX_CONSECUTIVE_FAILURES = 16;
const OUTAGE_PAUSE_MS = 60 * 1000;
/** Patient callers (a resumable bootstrap) wait out a run of failures (a rate
 * limit or outage) with exponential backoff, retrying the same authors, for up
 * to this long per call. A lone failure among successes (a deleted account)
 * is not retried. */
const PATIENT_MAX_WAIT_MS = 10 * 60 * 1000;
const PATIENT_BASE_DELAY_MS = 2_000;
const PATIENT_MAX_DELAY_MS = 60_000;

export interface ExclusionLookupOptions {
  /** Epoch ms after which no new lookup starts; running ones are cut off. */
  deadline?: number;
  /** Shared, mutable count of network lookups still allowed (across calls). */
  budget?: { remaining: number };
  /** Retry failed lookups with backoff instead of failing open, and ignore the
   * outage pause. For resumable bulk loads, which can afford to wait. */
  patient?: boolean;
  /** Only these authors may cost a network lookup; others are decided from
   * cached state or left undecided. Default: every author. */
  lookup?: ReadonlySet<string>;
}

export interface RepositoryExclusions {
  /** Repositories excluded by DID or by PDS. */
  excluded: Set<string>;
  /** Repositories whose PDS could not be resolved (or was not looked up), so
   * the PDS rule is undecided. Live ingest admits them. */
  unresolved: Set<string>;
  /** PDS of decided, admitted authors resolved by a network lookup here. */
  pds: Map<string, string>;
}

/**
 * Decide `excludeRepos` for a set of authors.
 *
 * The DID list is checked in memory. The PDS rule needs each author's PDS,
 * which is resolved once per author: from this process's cache, then from the
 * newest of `repo_hosts` and `identities`, then with one network lookup whose
 * result is saved in `repo_hosts` and handed to `getPDS`, so a later fetch of
 * the same author does not resolve it again.
 */
export async function findExcludedRepositories(
  db: Database,
  config: ContrailConfig,
  dids: Iterable<string>,
  options: ExclusionLookupOptions = {},
): Promise<RepositoryExclusions> {
  const excluded = new Set<string>();
  const unresolved = new Set<string>();
  const resolvedPds = new Map<string, string>();
  const rules = rulesFor(config);
  if (!rules) return { excluded, unresolved, pds: resolvedPds };

  const decide = (did: string, host: string) => {
    if (rules.hosts.has(host)) excluded.add(did);
  };
  const pending = new Set<string>();
  for (const did of dids) {
    if (rules.dids.has(did)) excluded.add(did);
    else if (rules.hosts.size === 0) continue;
    else if (rules.known.has(did)) decide(did, rules.known.get(did)!);
    else pending.add(did);
  }
  if (pending.size === 0) return { excluded, unresolved, pds: resolvedPds };

  const remember = (did: string, host: string) => {
    boundedSet(rules.known, did, host, MAX_KNOWN);
    rules.unresolved.delete(did);
    pending.delete(did);
    decide(did, host);
  };

  // Each chunk is bound twice; D1 allows at most 100 parameters per statement.
  // The newest row wins, so a refreshed identity reflects a PDS migration.
  const list = [...pending];
  for (let index = 0; index < list.length; index += 50) {
    const chunk = list.slice(index, index + 50);
    const marks = chunk.map(() => "?").join(",");
    const rows = await db
      .prepare(
        `SELECT did, pds, resolved_at FROM repo_hosts WHERE did IN (${marks}) UNION ALL SELECT did, pds, COALESCE(pds_resolved_at, resolved_at) FROM identities WHERE pds IS NOT NULL AND did IN (${marks})`,
      )
      .bind(...chunk, ...chunk)
      .all<{ did: string; pds: string; resolved_at: number | string }>();
    const newest = new Map<string, { pds: string; at: number }>();
    for (const row of rows.results ?? []) {
      const at = Number(row.resolved_at);
      const current = newest.get(row.did);
      if (!current || at > current.at) newest.set(row.did, { pds: row.pds, at });
    }
    for (const [did, { pds }] of newest) {
      const host = hostOf(pds);
      if (host) remember(did, host);
    }
  }

  const started = Date.now();
  const paused = !options.patient && started < rules.pausedUntil;
  const lookups = paused ? [] : [...pending].filter((did) => {
    if (options.lookup && !options.lookup.has(did)) return false;
    const failedAt = rules.unresolved.get(did);
    return failedAt === undefined || started - failedAt >= UNRESOLVED_RETRY_MS;
  });
  const saved: Array<[string, string, number]> = [];
  const remaining = () => (options.deadline ?? Infinity) - Date.now();

  const lookupOnce = async (did: string): Promise<string | undefined> => {
    const timeout = Math.min(LOOKUP_TIMEOUT_MS, remaining());
    if (timeout <= 0) return undefined;
    try {
      const identity = await resolvePDS(did, config, AbortSignal.timeout(timeout));
      if (identity?.pds && hostOf(identity.pds)) {
        primeResolvedIdentity(did, identity);
        return identity.pds;
      }
    } catch {
      // undecided
    }
    return undefined;
  };
  const lookup = async (did: string): Promise<string | undefined> => {
    const existing = rules.inflight.get(did);
    if (existing) return existing;
    const promise = lookupOnce(did);
    rules.inflight.set(did, promise);
    try {
      return await promise;
    } finally {
      rules.inflight.delete(did);
    }
  };

  let next = 0;
  let patientWaited = 0;
  let patientDelay = PATIENT_BASE_DELAY_MS;
  let backoff: Promise<void> | undefined;
  // Patient callers retry every author that failed since the last success.
  let recentFailures: string[] = [];
  await Promise.all(
    Array.from({ length: Math.min(LOOKUP_CONCURRENCY, lookups.length) }, async () => {
      while (next < lookups.length) {
        if (remaining() <= 0) return;
        if (!options.patient && Date.now() < rules.pausedUntil) return;
        if (options.budget) {
          if (options.budget.remaining <= 0) return;
          options.budget.remaining--;
        }
        if (backoff) await backoff;
        const did = lookups[next++]!;
        if (did === undefined) return;
        const pds = await lookup(did);
        const now = Date.now();
        if (
          !pds && options.patient &&
          rules.consecutiveFailures + 1 >= MAX_CONSECUTIVE_FAILURES &&
          patientWaited + patientDelay <= PATIENT_MAX_WAIT_MS &&
          remaining() > patientDelay
        ) {
          // Looks like a rate limit or outage: wait, then retry these authors.
          lookups.push(...recentFailures, did);
          for (const failed of recentFailures) rules.unresolved.delete(failed);
          recentFailures = [];
          if (!backoff) {
            const delay = patientDelay;
            patientWaited += delay;
            patientDelay = Math.min(patientDelay * 2, PATIENT_MAX_DELAY_MS);
            backoff = new Promise<void>((resolve) => setTimeout(resolve, delay)).then(() => {
              backoff = undefined;
              rules.consecutiveFailures = 0;
            });
          }
          continue;
        }
        if (pds) {
          rules.consecutiveFailures = 0;
          patientDelay = PATIENT_BASE_DELAY_MS;
          recentFailures = [];
          saved.push([did, pds, now]);
          remember(did, hostOf(pds)!);
          if (!excluded.has(did)) resolvedPds.set(did, pds);
        } else {
          boundedSet(rules.unresolved, did, now, MAX_UNRESOLVED);
          if (options.patient) recentFailures.push(did);
          if (++rules.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && !options.patient) {
            rules.consecutiveFailures = 0;
            rules.pausedUntil = now + OUTAGE_PAUSE_MS;
          }
        }
      }
    }),
  );

  // 33 rows per statement keeps within D1's 100 bound parameters.
  const statements = [];
  for (let index = 0; index < saved.length; index += 33) {
    const chunk = saved.slice(index, index + 33);
    statements.push(
      db
        .prepare(
          `INSERT INTO repo_hosts (did, pds, resolved_at) VALUES ${chunk.map(() => "(?, ?, ?)").join(", ")} ON CONFLICT(did) DO UPDATE SET pds = excluded.pds, resolved_at = excluded.resolved_at`,
        )
        .bind(...chunk.flat()),
    );
  }
  if (statements.length) await db.batch(statements);
  for (const did of pending) unresolved.add(did);
  return { excluded, unresolved, pds: resolvedPds };
}

/** Save a PDS learned by another lookup (e.g. `getPDS` during a backfill)
 *  so `excludeRepos.pds` never needs to resolve this author again. */
export async function saveRepositoryHost(
  db: Database,
  config: ContrailConfig,
  did: string,
  pds: string,
): Promise<void> {
  if (!excludesByPds(config) || !hostOf(pds)) return;
  rememberRepositoryHost(config, did, pds);
  await db
    .prepare("INSERT INTO repo_hosts (did, pds, resolved_at) VALUES (?, ?, ?) ON CONFLICT(did) DO UPDATE SET pds = excluded.pds, resolved_at = excluded.resolved_at")
    .bind(did, pds, Date.now())
    .run();
}

/** Decide from this process's memory only: no database read, no lookup. */
export function cachedRepositoryDecision(config: ContrailConfig, did: string): RepositoryDecision {
  const rules = rulesFor(config);
  if (!rules) return "admitted";
  if (rules.dids.has(did)) return "excluded";
  if (rules.hosts.size === 0) return "admitted";
  const host = rules.known.get(did);
  if (host === undefined) return "undecided";
  return rules.hosts.has(host) ? "excluded" : "admitted";
}

export type RepositoryDecision = "excluded" | "admitted" | "undecided";

/** Decide one repository, e.g. before a read-through fetch. */
export async function decideRepository(
  db: Database,
  config: ContrailConfig,
  did: string,
  options: ExclusionLookupOptions = {},
): Promise<RepositoryDecision> {
  if (!rulesFor(config)) return "admitted";
  const { excluded, unresolved } = await findExcludedRepositories(db, config, [did], options);
  return excluded.has(did) ? "excluded" : unresolved.has(did) ? "undecided" : "admitted";
}

/** Create the PDS cache the first time a configuration needs it. Kept out of
 * the base schema so deployments without a PDS rule keep their fingerprint. */
export async function ensureRepoHostsTable(
  db: Database,
  config: ContrailConfig,
  marker: string | undefined,
  bigintType: string,
  runDdl: (statement: string) => Promise<void>,
): Promise<void> {
  if (marker !== undefined || !config.excludeRepos?.pds?.length) return;
  await runDdl(REPO_HOSTS_DDL(bigintType));
  await db
    .prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, 'v1') ON CONFLICT(key) DO NOTHING")
    .bind(REPO_HOSTS_KEY)
    .run();
}
