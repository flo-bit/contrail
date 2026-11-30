import type { ContrailConfig, ExcludeReposConfig } from "./types";
import { pdsHost } from "./types";

/** In-memory `excludeRepos` state. No I/O and no imports beyond types, so the
 * identity and PDS client can consult it without an import cycle. */

export const MAX_KNOWN = 20_000;
export const MAX_UNRESOLVED = 10_000;

export interface Rules {
  dids: ReadonlySet<string>;
  hosts: ReadonlySet<string>;
  /** PDS host by author, for the lifetime of the process (FIFO bounded). */
  known: Map<string, string>;
  /** Last failed lookup by author (FIFO bounded). */
  unresolved: Map<string, number>;
  inflight: Map<string, Promise<string | undefined>>;
  consecutiveFailures: number;
  pausedUntil: number;
}

// Keyed by the `excludeRepos` object, which survives `resolveConfig` and
// `{ ...config }` copies, so one process shares one cache per configuration.
const rulesByConfig = new WeakMap<ExcludeReposConfig, Rules>();

export function rulesFor(config: ContrailConfig): Rules | undefined {
  const exclude = config.excludeRepos;
  if (!exclude) return undefined;
  let rules = rulesByConfig.get(exclude);
  if (!rules) {
    rules = {
      dids: new Set(exclude.dids ?? []),
      hosts: new Set((exclude.pds ?? []).map(pdsHost)),
      known: new Map(),
      unresolved: new Map(),
      inflight: new Map(),
      consecutiveFailures: 0,
      pausedUntil: 0,
    };
    rulesByConfig.set(exclude, rules);
  }
  return rules.dids.size || rules.hosts.size ? rules : undefined;
}

export function boundedSet<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function hostOf(pds: string): string | undefined {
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

/** Whether `excludeRepos.pds` names this PDS. No I/O. */
export function pdsExcluded(config: ContrailConfig, pds: string | null | undefined): boolean {
  const rules = rulesFor(config);
  if (!rules || !pds) return false;
  const host = hostOf(pds);
  return host !== undefined && rules.hosts.has(host);
}

/** Whether `excludeRepos.pds` is set, so a decision may need the author's PDS. */
export function excludesByPds(config: ContrailConfig): boolean {
  return (rulesFor(config)?.hosts.size ?? 0) > 0;
}

/** Record a PDS learned elsewhere (e.g. a handle resolution). No I/O. */
export function rememberRepositoryHost(config: ContrailConfig, did: string, pds: string): void {
  const rules = rulesFor(config);
  const host = hostOf(pds);
  if (rules && host) {
    boundedSet(rules.known, did, host, MAX_KNOWN);
    rules.unresolved.delete(did);
  }
}

/** @internal Test-only: forget process-level decisions for a configuration. */
export function __resetExclusionStateForTests(config: ContrailConfig): void {
  if (config.excludeRepos) rulesByConfig.delete(config.excludeRepos);
}
