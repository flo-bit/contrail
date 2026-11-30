import { resolvePDS } from "./client";
import type { ContrailConfig, Database, ExcludeReposConfig } from "./types";
import { pdsHost } from "./types";

/** Marks that the `repo_hosts` table exists; see `ensureRepoHostsTable`. */
export const REPO_HOSTS_KEY = "repo_hosts_table";

const LOOKUP_CONCURRENCY = 8;
const LOOKUP_TIMEOUT_MS = 5_000;
/** After this many consecutive failures, lookups stop for `OUTAGE_PAUSE_MS`
 * and new authors are admitted undecided, so an outage cannot stall ingest. */
const MAX_CONSECUTIVE_FAILURES = 16;
const OUTAGE_PAUSE_MS = 60 * 1000;
/** A failed lookup is not repeated for the same author within this window. */
const UNRESOLVED_RETRY_MS = 5 * 60 * 1000;
const MAX_CACHED_HOSTS = 200_000;

interface Rules {
  dids: ReadonlySet<string>;
  hosts: ReadonlySet<string>;
  /** PDS host by author, for the lifetime of the process. */
  known: Map<string, string>;
  unresolved: Map<string, number>;
  /** Lookups are skipped until then after a run of failures. */
  pausedUntil: number;
}

// Keyed by the `excludeRepos` object, which survives `resolveConfig` and
// `{ ...config }` copies, so one process shares one cache per configuration.
const rulesByConfig = new WeakMap<ExcludeReposConfig, Rules>();

function rulesFor(config: ContrailConfig): Rules | undefined {
  const exclude = config.excludeRepos;
  if (!exclude) return undefined;
  let rules = rulesByConfig.get(exclude);
  if (!rules) {
    rules = {
      dids: new Set(exclude.dids ?? []),
      hosts: new Set((exclude.pds ?? []).map(pdsHost)),
      known: new Map(),
      unresolved: new Map(),
      pausedUntil: 0,
    };
    rulesByConfig.set(exclude, rules);
  }
  return rules.dids.size || rules.hosts.size ? rules : undefined;
}

function hostOf(pds: string): string | undefined {
  try {
    return pdsHost(pds);
  } catch {
    return undefined;
  }
}

/** Whether `excludeRepos.dids` names this repository. No I/O. */
export function repositoryExcludedByDid(config: ContrailConfig, did: string): boolean {
  return rulesFor(config)?.dids.has(did) ?? false;
}

export interface RepositoryExclusions {
  /** Repositories excluded by DID or by PDS. */
  excluded: Set<string>;
  /** Repositories whose PDS could not be resolved, so the PDS rule is
   *  undecided. Callers admit them; the lookup is retried after a backoff. */
  unresolved: Set<string>;
}

/**
 * Decide `excludeRepos` for a set of authors.
 *
 * The DID list is checked in memory. The PDS rule needs each author's PDS,
 * which is resolved once per author: from this process's cache, then from
 * `repo_hosts` or `identities`, then with one network lookup whose result is
 * saved in `repo_hosts`. Records never cost a lookup, only new authors do.
 */
export async function findExcludedRepositories(
  db: Database,
  config: ContrailConfig,
  dids: Iterable<string>,
): Promise<RepositoryExclusions> {
  const excluded = new Set<string>();
  const unresolved = new Set<string>();
  const rules = rulesFor(config);
  if (!rules) return { excluded, unresolved };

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
  if (pending.size === 0) return { excluded, unresolved };

  const remember = (did: string, host: string) => {
    if (rules.known.size >= MAX_CACHED_HOSTS) rules.known.clear();
    rules.known.set(did, host);
    rules.unresolved.delete(did);
    pending.delete(did);
    decide(did, host);
  };

  // Each chunk is bound twice; D1 allows at most 100 parameters per statement.
  const list = [...pending];
  for (let index = 0; index < list.length; index += 50) {
    const chunk = list.slice(index, index + 50);
    const marks = chunk.map(() => "?").join(",");
    const rows = await db
      .prepare(
        `SELECT did, pds FROM repo_hosts WHERE did IN (${marks}) UNION ALL SELECT did, pds FROM identities WHERE pds IS NOT NULL AND did IN (${marks})`,
      )
      .bind(...chunk, ...chunk)
      .all<{ did: string; pds: string }>();
    for (const row of rows.results ?? []) {
      const host = pending.has(row.did) ? hostOf(row.pds) : undefined;
      if (host) remember(row.did, host);
    }
  }

  const now = Date.now();
  const lookups = now < rules.pausedUntil ? [] : [...pending].filter((did) => {
    const failedAt = rules.unresolved.get(did);
    return failedAt === undefined || now - failedAt >= UNRESOLVED_RETRY_MS;
  });
  const resolved: Array<[string, string]> = [];
  let next = 0;
  let failures = 0;
  await Promise.all(
    Array.from({ length: Math.min(LOOKUP_CONCURRENCY, lookups.length) }, async () => {
      while (next < lookups.length && failures < MAX_CONSECUTIVE_FAILURES) {
        const did = lookups[next++]!;
        let pds: string | null | undefined;
        try {
          pds = (await resolvePDS(did, config, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)))?.pds;
        } catch {
          pds = undefined;
        }
        const host = pds ? hostOf(pds) : undefined;
        if (host) {
          failures = 0;
          resolved.push([did, pds!]);
          remember(did, host);
        } else {
          failures++;
          if (rules.unresolved.size >= MAX_CACHED_HOSTS) rules.unresolved.clear();
          rules.unresolved.set(did, now);
        }
      }
    }),
  );
  if (failures >= MAX_CONSECUTIVE_FAILURES) rules.pausedUntil = Date.now() + OUTAGE_PAUSE_MS;
  for (let index = 0; index < resolved.length; index += 100) {
    await db.batch(
      resolved.slice(index, index + 100).map(([did, pds]) =>
        db
          .prepare("INSERT INTO repo_hosts (did, pds, resolved_at) VALUES (?, ?, ?) ON CONFLICT(did) DO NOTHING")
          .bind(did, pds, now),
      ),
    );
  }
  for (const did of pending) unresolved.add(did);
  return { excluded, unresolved };
}

/** Create the PDS cache the first time a configuration needs it. Kept out of
 * the base schema so deployments without a PDS rule keep their fingerprint. */
export async function ensureRepoHostsTable(
  db: Database,
  config: ContrailConfig,
  marker: string | undefined,
  bigintType: string,
): Promise<void> {
  if (marker !== undefined || !config.excludeRepos?.pds?.length) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS repo_hosts (did TEXT PRIMARY KEY, pds TEXT NOT NULL, resolved_at ${bigintType} NOT NULL)`,
    )
    .run();
  await db
    .prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, 'v1') ON CONFLICT(key) DO NOTHING")
    .bind(REPO_HOSTS_KEY)
    .run();
}
