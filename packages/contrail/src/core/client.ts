import {
  CompositeDidDocumentResolver,
  PlcDidDocumentResolver,
  WebDidDocumentResolver,
  type DidDocumentResolver,
} from "@atcute/identity-resolver";
import { type Did } from "@atcute/lexicons";
import { Client, simpleFetchHandler } from "@atcute/client";
import type {} from "@atcute/atproto";
import type { ContrailConfig, Database } from "./types";
import { pdsExcluded, rememberRepositoryHost } from "./exclusion-rules";
import { labelBackfillEnqueueStatements } from "./moderation";

// Slingshot-first PDS resolution with fallback to DID document resolution
const SLINGSHOT_URL =
  "https://slingshot.microcosm.blue/xrpc/com.bad-example.identity.resolveMiniDoc";

export interface ResolvedIdentity {
  did: string;
  handle: string | null;
  pds: string | null;
}

/** Reject external URLs (PDS, labeler, …) that point to private/internal
 *  addresses or non-HTTPS. The single SSRF guard shared across packages —
 *  callers MUST route every externally-resolved endpoint through this so the
 *  allowlist rules live in exactly one place.
 *
 *  Hostnames in `additionalAllowedHosts` skip both checks. Match is exact,
 *  case-insensitive (allowlist entries are lowercased on compare; `URL.hostname`
 *  is already lowercased), and port-agnostic.
 *
 *  Scope: best-effort guard against the obvious internal-address classes
 *  (private/link-local IPv4 literals, localhost, non-HTTPS). It does NOT
 *  resolve DNS, so a public hostname that resolves to a private address is not
 *  caught here, and IPv6 / non-canonical IP encodings are only partially
 *  covered. Defense-in-depth (egress network policy) is expected when resolver
 *  inputs are fully untrusted. */
export function validateExternalUrl(url: string, additionalAllowedHosts?: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (additionalAllowedHosts?.some((h) => h.toLowerCase() === parsed.hostname)) {
    return true;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname;
  // Block private/internal IP ranges
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return false;
  if (host.startsWith("10.")) return false;
  if (host.startsWith("192.168.")) return false;
  if (host.startsWith("169.254.")) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
  return true;
}

async function resolveViaSlingshot(
  identifier: string,
  slingshotUrl: string,
  signal?: AbortSignal,
): Promise<ResolvedIdentity | undefined> {
  const url = new URL(slingshotUrl);
  url.searchParams.set("identifier", identifier);

  try {
    const response = await fetch(url.toString(), { signal });
    if (!response.ok) return undefined;
    const data = (await response.json()) as {
      did?: string;
      handle?: string;
      pds?: string;
    };
    if (!data.did && !data.pds) return undefined;
    return {
      did: data.did ?? identifier,
      handle: data.handle ?? null,
      pds: data.pds ?? null,
    };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    return undefined;
  }
}

const DEFAULT_DID_RESOLVER: DidDocumentResolver = new CompositeDidDocumentResolver({
  methods: {
    plc: new PlcDidDocumentResolver(),
    web: new WebDidDocumentResolver(),
  },
});

async function getPDSViaDidDoc(
  did: Did,
  config?: ContrailConfig,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const resolver = config?.networkOverrides?.resolver ?? DEFAULT_DID_RESOLVER;
  const doc = await resolver.resolve(did as Did<"plc"> | Did<"web">, { signal });
  signal?.throwIfAborted();
  return doc.service
    ?.find((s) => s.id === "#atproto_pds")
    ?.serviceEndpoint.toString();
}

/**
 * Resolve identity info (did, handle, pds) for a DID or handle.
 * Uses slingshot first, falls back to DID doc for PDS.
 *
 * `config?.networkOverrides` (optional): customize the slingshot endpoint,
 * the PLC URL used during DID-doc fallback, and/or which hostnames bypass
 * the default SSRF guard. Omitting `config` preserves all defaults.
 */
export async function resolvePDS(
  identifier: string,
  config?: ContrailConfig,
  signal?: AbortSignal,
): Promise<ResolvedIdentity | undefined> {
  const slingshotUrl = config?.networkOverrides?.slingshotUrl ?? SLINGSHOT_URL;
  const allowed = config?.networkOverrides?.additionalAllowedHosts;
  const result = await resolveViaSlingshot(identifier, slingshotUrl, signal);
  if (result?.pds) {
    if (!validateExternalUrl(result.pds, allowed)) return { ...result, pds: null };
    return result;
  }

  // Fall back to DID doc resolution (only works for DIDs, not handles)
  if (identifier.startsWith("did:")) {
    try {
      const pds = await getPDSViaDidDoc(identifier as Did, config, signal);
      if (pds && validateExternalUrl(pds, allowed)) {
        return {
          did: identifier,
          handle: result?.handle ?? null,
          pds,
        };
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      // ignore
    }
  }

  return result;
}

// In-memory PDS cache with TTL + size limit, plus in-flight deduplication.
//
// Keyed by DID only — this assumes a single, process-wide `networkOverrides`
// config (the deployment model: one resolver + one SSRF allowlist per process).
// Every caller in this monorepo now threads the same in-scope `config`, so a
// config-less and an override-aware resolution can never race for the same DID.
// If a future deployment ever resolves the same DID under differing overrides
// in one process, key these caches by an override fingerprint instead.
const PDS_CACHE_TTL = 60 * 60 * 1000; // 1 hour
const PDS_CACHE_MAX = 10_000;
const pdsCache = new Map<string, { pds: string; at: number }>();
const pdsInflight = new Map<string, Promise<string | undefined>>();

function pdsCacheGet(did: string): string | undefined {
  const entry = pdsCache.get(did);
  if (!entry) return undefined;
  if (Date.now() - entry.at > PDS_CACHE_TTL) {
    pdsCache.delete(did);
    return undefined;
  }
  return entry.pds;
}

function pdsCacheSet(did: string, pds: string): void {
  // Evict oldest entries if over limit
  if (pdsCache.size >= PDS_CACHE_MAX) {
    const first = pdsCache.keys().next().value;
    if (first) pdsCache.delete(first);
  }
  pdsCache.set(did, { pds, at: Date.now() });
}

/** Whether `excludeRepos.pds` names this PDS. A repository there is never
 *  fetched from or saved as an identity. */
function excludedPds(config: ContrailConfig | undefined, pds: string): boolean {
  return config ? pdsExcluded(config, pds) : false;
}

// Identities resolved by the `excludeRepos` lookup, taken once by the next
// `getPDS` instead of a second network resolution (which still saves them).
const primedIdentities = new Map<string, { identity: ResolvedIdentity; at: number }>();

/** @internal Hand an identity resolved elsewhere (the `excludeRepos` lookup)
 *  to the next `getPDS` for that DID, so it is not resolved a second time. */
export function primeResolvedIdentity(did: string, identity: ResolvedIdentity): void {
  primedIdentities.delete(did);
  if (primedIdentities.size >= PDS_CACHE_MAX) {
    const oldest = primedIdentities.keys().next().value;
    if (oldest !== undefined) primedIdentities.delete(oldest);
  }
  primedIdentities.set(did, { identity, at: Date.now() });
}

/** @internal Resolve an identity, using one primed by the `excludeRepos`
 *  lookup when there is one. */
export async function resolveIdentityOnce(
  identifier: string,
  config?: ContrailConfig,
  signal?: AbortSignal,
): Promise<ResolvedIdentity | undefined> {
  return takePrimedIdentity(identifier) ?? resolvePDS(identifier, config, signal);
}

function takePrimedIdentity(did: string): ResolvedIdentity | undefined {
  const entry = primedIdentities.get(did);
  if (!entry) return undefined;
  primedIdentities.delete(did);
  return Date.now() - entry.at <= PDS_CACHE_TTL ? entry.identity : undefined;
}

/** Resolve a repository's PDS (memory, `identities`, then the network).
 *  Returns undefined for a repository on an `excludeRepos.pds` host, without
 *  saving its identity. */
export async function getPDS(
  did: Did,
  db?: Database,
  config?: ContrailConfig,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const pds = await getPDSUnchecked(did, db, config, signal);
  return pds && excludedPds(config, pds) ? undefined : pds;
}

/** @internal Like `getPDS`, but also returns a PDS that `excludeRepos.pds`
 *  names, so the caller can retire the repository instead of failing it.
 *  An excluded repository's identity is still never saved. */
export async function getPDSUnchecked(
  did: Did,
  db?: Database,
  config?: ContrailConfig,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const mem = pdsCacheGet(did);
  if (mem) return mem;

  // Deduplicate concurrent calls for the same DID
  const inflight = pdsInflight.get(did);
  if (inflight) return inflight;

  const promise = resolvePDSCached(did, db, config, signal);
  pdsInflight.set(did, promise);
  try {
    return await promise;
  } finally {
    pdsInflight.delete(did);
  }
}

async function resolvePDSCached(
  did: Did,
  db?: Database,
  config?: ContrailConfig,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let knownPds: string | undefined;
  // The stored row as read (null: none), so the write below is skipped if a
  // handle update or identity event changed it during the lookup.
  let observed: { resolved_at: number; refresh_at: number | null } | null = null;
  if (db) {
    const cached = await db
      .prepare("SELECT pds, handle, resolved_at, refresh_at FROM identities WHERE did = ?")
      .bind(did)
      .first<{ pds: string | null; handle: string | null; resolved_at: number; refresh_at: number | null }>();
    observed = cached;
    if (cached?.pds) {
      pdsCacheSet(did, cached.pds);
      if (config) rememberRepositoryHost(config, did, cached.pds);
      // A row with both a PDS and a handle is a complete cache hit. A row with
      // a PDS but no handle is a *partial* resolution — slingshot can return a
      // PDS without a handle under load — so fall through to re-resolve and
      // fill the handle instead of stranding the row forever (this DB
      // short-circuit previously meant the handle was never backfilled). We
      // keep serving the known PDS meanwhile, including if the re-resolve fails.
      if (cached.handle) return cached.pds;
      knownPds = cached.pds;
    }
  }

  const resolved = takePrimedIdentity(did) ?? await resolvePDS(did, config, signal);
  if (!resolved?.pds) return knownPds;

  pdsCacheSet(did, resolved.pds);
  if (config) rememberRepositoryHost(config, did, resolved.pds);
  if (excludedPds(config, resolved.pds)) return resolved.pds;

  // Persist to DB for future runs. COALESCE keeps an existing handle when this
  // resolution didn't return one, and never nulls a good handle. A handle
  // settles the row, so it clears any earlier due time.
  if (db) {
    const statement = db
      .prepare(
        "INSERT INTO identities (did, handle, pds, resolved_at, refresh_at) VALUES (?, ?, ?, ?, NULL) ON CONFLICT(did) " +
          (observed
            ? "DO UPDATE SET pds = excluded.pds, handle = COALESCE(excluded.handle, identities.handle), resolved_at = excluded.resolved_at, refresh_at = CASE WHEN excluded.handle IS NULL THEN identities.refresh_at ELSE NULL END WHERE identities.resolved_at = ? AND COALESCE(identities.refresh_at, -1) = ?"
            : "DO NOTHING"),
      )
      .bind(
        did,
        resolved.handle,
        resolved.pds,
        Date.now(),
        ...(observed ? [observed.resolved_at, observed.refresh_at ?? -1] : []),
      );
    const queued = labelBackfillEnqueueStatements(db, [did], config, true);
    if (queued.length) await db.batch([...queued, statement]);
    else await statement.run();
  }

  return resolved.pds;
}

export function createPdsClient(pds: string): Client {
  return new Client({
    handler: simpleFetchHandler({ service: pds }),
  });
}

export async function getClient(
  did: Did,
  db?: Database,
  config?: ContrailConfig,
  signal?: AbortSignal,
): Promise<Client> {
  const pds = await getPDS(did, db, config, signal);
  if (!pds) throw new Error(`PDS not found for ${did}`);
  return createPdsClient(pds);
}

/** Test-only: clear module-level PDS caches. Production code MUST NOT call this.
 *  Exported with a `__` prefix to signal it is not part of the public API. */
export function __resetPdsCachesForTests(): void {
  pdsCache.clear();
  pdsInflight.clear();
  primedIdentities.clear();
}
