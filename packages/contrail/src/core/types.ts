import { isDid, isNsid, type AtprotoAudience } from "@atcute/lexicons/syntax";
import { parseServiceAudience } from "../service-auth-contract.js";
import type { SqlDialect } from "./dialect";

// Database interface — D1 implements this natively
export interface Database {
  prepare(sql: string): Statement;
  batch(stmts: Statement[]): Promise<any[]>;
  /** Optional. Run read statements in one read transaction and return each
   * one's rows, in order: all of them see one committed state of the
   * database, whatever other connections commit meanwhile. An adapter that
   * cannot promise that leaves it out. Takes statements this database
   * prepared. (D1's `batch` already answers this way and needs none.) */
  readBatch?(stmts: Statement[]): Promise<{ results: any[] }[]>;
  dialect?: SqlDialect;
}

export interface Statement {
  bind(...values: any[]): Statement;
  run(): Promise<any>;
  all<T = any>(): Promise<{ results: T[] }>;
  first<T = any>(): Promise<T | null>;
}

// Config types

export interface QueryableField {
  type?: "range";
  /** Also index this field within each author: `(did, field, time_us DESC, uri ASC)`.
   *
   * Set it on a field that lists of one actor's records are filtered or sorted
   * by (`actor=…&startsAtMin=…&sort=startsAt`). Without it such a list reads
   * every record of the actor and sorts them, which is fine for a person and
   * slow for an account with tens of thousands of records. With it, an
   * ascending list is read in index order and stops at the page; a descending
   * one only orders records that tie on the field.
   *
   * Costs one more index entry per record. Turning it on for an existing
   * database builds the index on the next `init`; removing it leaves the index
   * in place (drop `idx_<collection>_did_<field>` by hand). */
  actorIndex?: boolean;
}

export interface RelationConfig {
  /** Short name of the child collection (a key in `collections`). */
  collection: string;
  field?: string;
  match?: "uri" | "did";
  groupBy?: string;
  /** Enable materialized count columns on the parent. Defaults to true. */
  count?: boolean;
  /** Count distinct values of a field (e.g. "did" for unique users) instead of total records. */
  countDistinct?: string;
  /** Pre-resolved group mappings: shortName → full token (e.g. { going: "community.lexicon.calendar.rsvp#going" }). Auto-computed from groupBy if omitted. */
  groups?: Record<string, string>;
}

/** A forward reference: this collection's records point at another collection. */
export interface ReferenceConfig {
  /** Short name of the target collection. */
  collection: string;
  /** Field on this collection's records containing the target URI. */
  field: string;
}

export type CustomQueryHandler = (
  db: Database,
  params: URLSearchParams,
  config: ContrailConfig
) => Promise<Response>;

export interface RecordSource {
  joins?: string;
  conditions?: string[];
  params?: (string | number)[];
}

export type PipelineQueryHandler = (
  db: Database,
  params: URLSearchParams,
  config: ContrailConfig
) => Promise<RecordSource>;

export interface FeedTargetConfig {
  /** Short name of the target collection. */
  collection: string;
  /** Per-target item cap. Falls back to FeedConfig.maxItems if unset. */
  maxItems?: number;
}

export interface FeedConfig {
  /** Short name of the follow collection. Defaults to "follow"
   *  (auto-added with NSID `app.bsky.graph.follow`, `discover: false`). */
  follow?: string;
  /** Target collections to fan out to. Each entry is either a short name
   *  or `{ collection, maxItems? }` for per-target caps. */
  targets: (string | FeedTargetConfig)[];
  /** Default per-target item cap when a target doesn't specify its own
   *  (default: 200). Oldest items per (actor, collection) are pruned. */
  maxItems?: number;
}

/** One DID-to-DID relationship: records of `collection` in an actor's own
 *  repository, each naming one other account. */
export interface GraphConfig {
  /** Full NSID of the relationship record, e.g. `app.bsky.graph.follow`. */
  collection: string;
  /** Record field holding the target DID (dotted path). Default `"subject"`.
   *  Values that are not DIDs are ignored. */
  subject?: string;
  /** Use this graph when a query names none. At most one graph may set it;
   *  a single configured graph is the default without it. */
  default?: boolean;
  /** Most records one actor's listing may hold (default 10,000). A longer
   *  listing fails the sync instead of being cut short. */
  maxRecords?: number;
}

/** `true` is `{ follow: "app.bsky.graph.follow" }`. */
export type GraphsConfig = true | Record<string, string | GraphConfig>;

export interface ResolvedGraph {
  alias: string;
  collection: string;
  subject: string;
  maxRecords: number;
  /** What the stored membership was built from; a change invalidates it. */
  source: string;
}

export const DEFAULT_GRAPH_MAX_RECORDS = 10_000;
/** Query parameters taken by collections once `graphs` is configured. */
export const GRAPH_QUERY_PARAMS = ["networkOf", "graph"] as const;

const SAFE_GRAPH_ALIAS = /^[a-zA-Z][a-zA-Z0-9]*$/;

function normalizeGraphs(graphs: GraphsConfig | false | undefined): {
  graphs: Record<string, ResolvedGraph>;
  defaultGraph?: string;
} {
  if (graphs === undefined || graphs === false) return { graphs: {} };
  const entries = graphs === true ? { follow: DEFAULT_FOLLOW_NSID } : graphs;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries) || Object.keys(entries).length === 0) {
    throw new TypeError("graphs must be true or a non-empty map of alias to collection");
  }
  const resolved: Record<string, ResolvedGraph> = {};
  const defaults: string[] = [];
  for (const [alias, raw] of Object.entries(entries)) {
    if (!SAFE_GRAPH_ALIAS.test(alias)) {
      throw new TypeError(`Invalid graph alias "${alias}": must be alphanumeric, starting with a letter`);
    }
    const graph = typeof raw === "string" ? { collection: raw } : raw;
    if (typeof graph !== "object" || graph === null || typeof graph.collection !== "string" || !isNsid(graph.collection)) {
      throw new TypeError(`graphs.${alias} requires a record collection NSID`);
    }
    const subject = graph.subject ?? "subject";
    if (typeof subject !== "string" || !SAFE_FIELD_NAME.test(subject)) {
      throw new TypeError(`graphs.${alias}.subject is not a valid field path`);
    }
    const maxRecords = graph.maxRecords ?? DEFAULT_GRAPH_MAX_RECORDS;
    if (!Number.isSafeInteger(maxRecords) || maxRecords <= 0) {
      throw new TypeError(`graphs.${alias}.maxRecords must be a positive integer`);
    }
    if (graph.default !== undefined && typeof graph.default !== "boolean") {
      throw new TypeError(`graphs.${alias}.default must be a boolean`);
    }
    if (graph.default) defaults.push(alias);
    resolved[alias] = { alias, collection: graph.collection, subject, maxRecords, source: `${graph.collection}#${subject}` };
  }
  if (defaults.length > 1) {
    throw new TypeError(`Only one graph can be the default, got: ${defaults.join(", ")}`);
  }
  const aliases = Object.keys(resolved);
  return { graphs: resolved, defaultGraph: defaults[0] ?? (aliases.length === 1 ? aliases[0] : undefined) };
}

/** Configured graphs by alias; empty when `graphs` is off. */
export function getGraphs(config: ContrailConfig): Record<string, ResolvedGraph> {
  return (config as ResolvedContrailConfig)._resolved?.graphs ?? normalizeGraphs(config.graphs).graphs;
}

/** The graph a query uses when it names none, if that is unambiguous. */
export function getDefaultGraph(config: ContrailConfig): string | undefined {
  const resolved = (config as ResolvedContrailConfig)._resolved;
  return resolved?.graphs ? resolved.defaultGraph : normalizeGraphs(config.graphs).defaultGraph;
}

export const DEFAULT_FEED_MAX_ITEMS = 200;
export const DEFAULT_FOLLOW_NSID = "app.bsky.graph.follow";
export const DEFAULT_FOLLOW_SHORT = "follow";

/** Normalize a feed target entry to FeedTargetConfig. */
export function normalizeFeedTarget(
  t: string | FeedTargetConfig
): FeedTargetConfig {
  return typeof t === "string" ? { collection: t } : t;
}

/** Resolve a feed's per-target item cap, falling back to FeedConfig.maxItems then global default. */
export function feedTargetMaxItems(
  feed: FeedConfig,
  target: FeedTargetConfig
): number {
  return target.maxItems ?? feed.maxItems ?? DEFAULT_FEED_MAX_ITEMS;
}

/** Build a Map<target-NSID, maxItems> across all configured feeds, taking the
 *  largest cap if the same target collection appears in multiple feeds. */
export function buildFeedTargetCaps(
  config: ContrailConfig
): Map<string, number> {
  const caps = new Map<string, number>();
  if (!config.feeds) return caps;
  for (const feed of Object.values(config.feeds)) {
    for (const t of feed.targets) {
      const target = normalizeFeedTarget(t);
      const colCfg = config.collections[target.collection];
      if (!colCfg) continue;
      const cap = feedTargetMaxItems(feed, target);
      const nsid = colCfg.collection ?? target.collection;
      const existing = caps.get(nsid) ?? 0;
      if (cap > existing) caps.set(nsid, cap);
    }
  }
  return caps;
}

export type CollectionMethod = "listRecords" | "getRecord";
export const DEFAULT_COLLECTION_METHODS: CollectionMethod[] = [
  "listRecords",
  "getRecord",
];

export interface CollectionConfig {
  /** Full NSID of the record type this collection indexes. May be omitted when
   *  the collection's map key is itself the full NSID (an "NSID-keyed" config);
   *  `resolveConfig` normalizes the omitted value to that key. */
  collection?: string;
  /** Discover publishing repositories (default true, or false for app.bsky.*).
   * Set false for dependent collections acquired from already-known actors.
   * Both modes receive live updates; mutually exclusive with repos. */
  discover?: boolean;
  /** Exclusive publisher DID allowlist. Backfill only these repositories and
   * admit their live records without requiring prior discovery. Mutually
   * exclusive with discover; handles and empty lists are not supported. */
  repos?: readonly string[];
  /** Validate creates/updates against this collection's pinned record Lexicon.
   *  The runtime bundle is supplied by `createWorker({ lexicons })`,
   *  `contrail dev`, or `new Contrail({ lexicons })`. Default: false unless
   *  legacy top-level `validation` enables all collections. */
  validate?: boolean;
  queryable?: Record<string, QueryableField>;
  relations?: Record<string, RelationConfig>;
  /** Forward references: fields on this collection's records that point at another collection. */
  references?: Record<string, ReferenceConfig>;
  queries?: Record<string, CustomQueryHandler>;
  pipelineQueries?: Record<string, PipelineQueryHandler>;
  /** FTS5 search fields. Provide an array of field names to enable full-text search. Omit or set to false to disable. */
  searchable?: string[] | false;
  /** XRPC methods to emit. Defaults to ['listRecords', 'getRecord']. */
  methods?: CollectionMethod[];
  /** JSON field used as record/application time across live ingest, backfill,
   *  notify, and enrichment (clamped to source observation time). Default
   *  `"createdAt"`. Set to `false` to use source observation time. */
  timeField?: string | false;
  /** JSON field on the record holding a DID that this record points at
   *  (e.g. `"subject"` for follows). When set on a `discover: false`
   *  collection, ingest also drops records whose subject DID is not in
   *  knownDids — useful for trimming network-wide social graphs to the
   *  subjects we care about. */
  subjectField?: string;
  /** Per-record predicate run during ingest. Returning false drops the
   *  record before it hits the buffer / DB. Runs only for create/update;
   *  deletes always pass through (the delete may target a record that *did*
   *  pass an earlier version of the filter). Thrown errors are caught,
   *  logged, and treated as "drop". Note: Jetstream filters only by
   *  `wantedCollections`, so non-matching records still travel over the wire
   *  — this trims what gets persisted, not bandwidth. */
  recordFilter?: (record: Record<string, unknown>) => boolean;
  /** Whether a record rejected by `recordFilter` leaves a tombstone (default
   *  true). The tombstone stops an older version that passes the filter from
   *  being admitted later. Set false for a high-volume collection whose filter
   *  rejects most records on fields that do not change: a rejected record with
   *  no stored version is then dropped without writing anything. A rejected
   *  update to an indexed record is still removed. */
  recordFilterTombstones?: boolean;
}

export interface ProfileConfig {
  /** Full NSID of the profile record type. */
  collection: string;
  /** Short name used for table/endpoint naming. Defaults to the NSID's last segment. */
  shortName?: string;
  rkey?: string; // defaults to "self"
}

export const DEFAULT_PROFILES: ProfileConfig[] = [
  { collection: "app.bsky.actor.profile", shortName: "profile" },
];

/** Normalize a profiles config entry (string or object) into ProfileConfig. */
export function normalizeProfileConfig(
  p: string | ProfileConfig
): ProfileConfig {
  if (typeof p === "string") {
    return { collection: p, shortName: deriveShortName(p) };
  }
  return { ...p, shortName: p.shortName ?? deriveShortName(p.collection) };
}

/** Last NSID segment, used as fallback short name. */
export function deriveShortName(nsid: string): string {
  const parts = nsid.split(".");
  return parts[parts.length - 1] ?? nsid;
}

export const DEFAULT_JETSTREAMS = [
  "https://jetstream.us-east.bsky.network",
];

/** Canonical source identity used for both the v2 client and its durable
 * service binding. The official client addresses XRPC at the origin, so path,
 * query, credentials, and fragments are rejected instead of being discarded
 * ambiguously. WebSocket and HTTP spellings of the same origin are equivalent. */
export function normalizeJetstreamService(service: string): string {
  const url = new URL(service);
  if (url.protocol === "wss:") url.protocol = "https:";
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("Jetstream v2 service must use HTTP(S) or WS(S)");
  }
  if (
    url.username ||
    url.password ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search ||
    url.hash
  ) {
    throw new TypeError("Jetstream v2 service must be an origin URL");
  }
  return url.origin;
}

/** The configured services in order of preference, normalized. */
export function jetstreamServices(jetstreams: string[]): string[] {
  const services = jetstreams.map(normalizeJetstreamService);
  if (services.length === 0 || new Set(services).size !== services.length) {
    throw new TypeError("jetstreams requires one or more different services");
  }
  return services;
}

/** Return the one Jetstream v2 service a single connection reads from.
 * Sequence cursors are instance-local, so a connection never spans two. */
export function jetstreamService(jetstreams: string[]): string {
  if (jetstreams.length !== 1 || !jetstreams[0]) {
    throw new TypeError(
      "Jetstream v2 ingestion requires exactly one pinned service",
    );
  }
  return normalizeJetstreamService(jetstreams[0]);
}

export const DEFAULT_RELAYS = [
  "https://relay1.us-east.bsky.network"
];

/** Logical stream coordinate stored for serving-source continuity and handoff. */
export interface SourcePosition {
  /** Stable logical stream identifier. */
  source: string;
  /** Continuity epoch. Cursors from different epochs are never comparable. */
  epoch: string;
  /** Opaque cursor interpreted by the source adapter. */
  cursor: string;
}

export interface Logger {
  log(...args: any[]): void;
  warn(...args: any[]): void;
  error(...args: any[]): void;
}

export interface IngestValidationConfig {
  /** Recompute authoritative record CIDs from canonical DAG-CBOR (default true). */
  verifyCid?: boolean;
  /** Enforce strict blob size/MIME constraints as well as normal Lexicon rules (default true). */
  strict?: boolean;
  /** Sources allowed to emit CID-less creates/updates. Defaults to local/synthetic sources only. */
  allowCidlessSources?: string[];
}

export interface OrderedSourceConfig {
  /** Stable logical identifier of the primary ordered change source. */
  source: string;
  /** Operator-owned continuity epoch. Change it whenever cursor continuity changes. */
  epoch: string;
}

export type AtprotoServiceAuthMethod = "getFeed" | "notifyOfUpdate" | "syncGraph" | "createReport" | "listReports" | "resolveReport";

export interface AtprotoServiceAuthConfig {
  /** Exact fragmented service reference used as the OAuth and JWT audience. */
  audience: AtprotoAudience;
  /** Built-in methods that require a method-bound AT Protocol service token. */
  methods: AtprotoServiceAuthMethod[];
  /** Maximum accepted token lifetime and age. Default: 300 seconds. */
  maxTokenAgeSeconds?: number;
  /** Optional DID resolver for private networks or controlled resolution. */
  resolver?: import("@atcute/identity-resolver").DidDocumentResolver;
}

/** Repositories whose records are never stored, in any collection. */
export interface ExcludeReposConfig {
  /** Repositories excluded by DID. Checked in memory, so tens of thousands
   *  of entries are fine. */
  dids?: readonly string[];
  /** Exclude every repository hosted on these PDSes, given as an origin
   *  (`https://atproto.brid.gy`) or a bare host. Each author's PDS is resolved
   *  once, with one network lookup, and cached in the `repo_hosts` table.
   *  An author whose PDS cannot be resolved is admitted, not dropped, and
   *  looked up again on a later record (after a five-minute backoff). */
  pds?: readonly string[];
}

/** Host of a PDS given as an http(s) origin or a bare host. Throws when
 *  invalid, including for a path, query, fragment or credentials. */
export function pdsHost(pds: string): string {
  const url = new URL(pds.includes("://") ? pds : `https://${pds}`);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    !url.host || url.username || url.password || url.search || url.hash ||
    (url.pathname !== "" && url.pathname !== "/")
  ) {
    throw new TypeError(`Invalid PDS: ${pds}`);
  }
  return url.host;
}

export interface ContrailConfig {
  namespace: string;
  /** Collections to index, keyed by short name. Short names become endpoint URL segments
   *  (`<namespace>.<short>.listRecords`) and table suffixes (`records_<short>`). */
  collections: Record<string, CollectionConfig>;
  /** Keep named repositories, or every repository on a PDS, out of the index.
   *  Applied before anything is stored by live ingest, PDS backfill, the
   *  Alluvium bootstrap and `notify`; a rejected record writes no row and is
   *  counted as `excluded_repository` in the ingest diagnostics. It is an
   *  admission rule only: changing it does not remove or backfill rows. */
  excludeRepos?: ExcludeReposConfig;
  /** Optional shared runtime Lexicon and CID validation. When configured,
   * every create/update from every source passes through it before projection. */
  validation?: IngestValidationConfig;
  profiles?: (string | ProfileConfig)[];
  relays?: string[];
  /** Jetstream v2 services used for live ingestion (defaults to
   * {@link DEFAULT_JETSTREAMS}). With one entry, ingestion stays on it. With
   * more, it moves to another one when the current service has been failing for
   * two minutes and the other one has our last commits and newer events,
   * resuming from such a commit with some overlap. Every host name must stand for one
   * instance. See docs/advanced/jetstream-failover.md. */
  jetstreams?: string[];
  /** Identity of the ordered source consumed by live ingestion. Its opaque
   * cursor is persisted atomically with projected mutations and may be exposed
   * to clients as a cache invalidation coordinate. */
  orderedSource?: OrderedSourceConfig;
  feeds?: Record<string, FeedConfig>;
  /** Opt-in DID-to-DID relationships (follows and the like). Adds the
   *  `networkOf` and `graph` parameters to `listRecords` and pipeline queries:
   *  records are filtered at read time to authors the given actor points at.
   *  Membership is fetched per actor by `Contrail.syncGraph` and stored locally;
   *  nothing is indexed network-wide. Off by default. */
  graphs?: GraphsConfig | false;
  logger?: Logger;
  /** Expose the notifyOfUpdate HTTP endpoint. Off by default.
   *  Set to `true` for open access, or a string to require `Authorization: Bearer <secret>`.
   *  Prefer `serviceAuth.methods: ["notifyOfUpdate"]` for portable user auth. */
  notify?: boolean | string;
  /** Verify method-bound AT Protocol service JWTs for selected built-in routes. */
  serviceAuth?: AtprotoServiceAuthConfig;
  /** Labels module configuration. When set, contrail subscribes to the
   *  configured labelers, indexes their labels into a single `labels` table,
   *  and hydrates `record.labels` onto `listRecords` / `getRecord` / profile
   *  responses gated by the caller's `atproto-accept-labelers` header. */
  labels?: import("./labels").LabelsConfig;
  moderation?: import("./moderation").ModerationConfig;
  /** Constellation-backed reverse-follower lookup (default: enabled).
   *  When a DID is first seen producing a discoverable record, contrail
   *  queries Constellation for follow records pointing at that DID and
   *  ingests synthesized rows for any follower already in our identities
   *  table. Lets newcomers immediately appear in existing users' feeds. */
  constellation?: ConstellationConfig | false;
  /** Network overrides for private-network or test deployments.
   *  All subfields default to current public-internet behavior;
   *  omitting `networkOverrides` entirely preserves current behavior.
   *
   *  SECURITY: `resolver` and `slingshotUrl` are taken at face value and are
   *  NOT validated against the SSRF guard — the consumer is trusted to
   *  configure them. Only the PDS URL returned downstream is validated,
   *  and only `additionalAllowedHosts` widens that PDS validator. There is
   *  no "disable SSRF" flag. */
  networkOverrides?: {
    /** DID document resolver used during the DID-doc PDS fallback. When
     *  unset, contrail constructs a default `CompositeDidDocumentResolver`
     *  with PLC + Web methods pointing at the upstream PLC directory.
     *  Pass a custom resolver to point at a private PLC mirror, inject a
     *  custom fetch (mTLS, retry, instrumentation), or swap in an
     *  alternative DID method composition. */
    resolver?: import("@atcute/identity-resolver").DidDocumentResolver;
    /** Slingshot identity resolver URL override. Trusted; not SSRF-checked.
     *  Default: https://slingshot.microcosm.blue/xrpc/com.bad-example.identity.resolveMiniDoc */
    slingshotUrl?: string;
    /** Hostnames (DNS names or IP literals) to allow past the default SSRF
     *  guard when validating a resolved PDS URL.
     *  For listed hostnames, the non-HTTPS + private-CIDR checks are skipped.
     *  For all other hostnames, the default validator runs unchanged.
     *  Match semantics: exact hostname, case-insensitive (entries are
     *  lowercased on comparison; `URL.hostname` is already lowercased),
     *  port-agnostic.
     *  Example: ["pds.dev.svc.cluster.local"]. */
    additionalAllowedHosts?: string[];
  };
  /** Optional background database maintenance. All off by default. */
  maintenance?: MaintenanceConfig;
}

export interface MaintenanceConfig {
  /** Periodically refresh the SQLite query planner's statistics so
   *  multi-predicate queries pick the selective index instead of the planner's
   *  default heuristic (measured ~50x fewer rows read on a 2-predicate query).
   *  Off by default — it's a DB write + CPU and shouldn't change behavior for
   *  existing consumers unless enabled. `true` uses defaults; pass an object to
   *  tune. No-op on Postgres, where autovacuum/autoanalyze handles this. */
  optimize?: boolean | MaintenanceOptimizeConfig;
}

export interface MaintenanceOptimizeConfig {
  /** Minimum gap between optimize runs (default: 24h). Planner stats change
   *  slowly, so daily is plenty. */
  intervalMs?: number;
  /** `PRAGMA analysis_limit` — bounds the work per run so it can't exceed
   *  D1's per-query CPU budget and reset the shared DO (default: 400). */
  analysisLimit?: number;
}

export const DEFAULT_OPTIMIZE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ANALYSIS_LIMIT = 400;

/** Whether the opt-in planner-stat maintenance is enabled. */
export function optimizeEnabled(config: ContrailConfig): boolean {
  return !!config.maintenance?.optimize;
}

/** Resolved optimize interval (ms), falling back to the 24h default. */
export function optimizeIntervalMs(config: ContrailConfig): number {
  const o = config.maintenance?.optimize;
  if (o && typeof o === "object" && o.intervalMs != null) return o.intervalMs;
  return DEFAULT_OPTIMIZE_INTERVAL_MS;
}

/** Resolved `analysis_limit` for optimize, falling back to the default. */
export function optimizeAnalysisLimit(config: ContrailConfig): number {
  const o = config.maintenance?.optimize;
  if (o && typeof o === "object" && o.analysisLimit != null) return o.analysisLimit;
  return DEFAULT_ANALYSIS_LIMIT;
}

export interface ConstellationConfig {
  /** Override the default Constellation instance URL. */
  url?: string;
  /** Sent as the User-Agent header per Constellation's request that
   *  callers identify themselves. Defaults to `contrail/<namespace>`. */
  userAgent?: string;
  /** Set false to disable lookups while keeping the table around. */
  enabled?: boolean;
}

export const DEFAULT_CONSTELLATION_URL = "https://constellation.microcosm.blue";

export interface ResolvedRelation {
  /** Short name of the child collection. */
  collection: string;
  groupBy: string;
  groups: Record<string, string>; // shortName → full token value
}

export interface ResolvedMaps {
  queryable: Record<string, Record<string, QueryableField>>;
  relations: Record<string, Record<string, ResolvedRelation>>;
  /** Reverse map: full record NSID → short name. */
  nsidToShort: Record<string, string>;
  /** Configured graphs by alias; empty when `graphs` is off. */
  graphs?: Record<string, ResolvedGraph>;
  defaultGraph?: string;
}

/** Config after resolveConfig() — has computed queryable/relation maps attached. */
export interface ResolvedContrailConfig extends ContrailConfig {
  _resolved: ResolvedMaps;
}

/**
 * Resolve config: apply defaults, auto-add profile collections, compute queryable maps.
 */
export function resolveConfig(config: ContrailConfig): ResolvedContrailConfig {
  // Before moderation setup, so the overlap is reported as the cause.
  const excludedModerator = Array.isArray(config.excludeRepos?.dids)
    ? config.moderation?.moderators?.find((did) => config.excludeRepos!.dids!.includes(did))
    : undefined;
  if (excludedModerator) throw new TypeError(`excludeRepos.dids cannot name a moderator: ${excludedModerator}`);
  if (
    config.orderedSource &&
    (!config.orderedSource.source.trim() || !config.orderedSource.epoch.trim())
  ) {
    throw new TypeError("orderedSource requires non-empty source and epoch values");
  }
  if (config.serviceAuth) {
    try {
      parseServiceAudience(config.serviceAuth.audience);
    } catch (error) {
      throw new TypeError(
        `serviceAuth.audience must be an absolute AT Protocol DID service reference: ${(error as Error).message}`,
      );
    }
    if (
      !Array.isArray(config.serviceAuth.methods) ||
      new Set(config.serviceAuth.methods).size !== config.serviceAuth.methods.length
    ) {
      throw new TypeError("serviceAuth.methods must contain unique methods");
    }
    if (config.serviceAuth.methods.some((m) => !["getFeed", "notifyOfUpdate", "syncGraph", "createReport", "listReports", "resolveReport"].includes(m))) {
      throw new TypeError("Unknown serviceAuth method");
    }
    if (config.serviceAuth.methods.includes("syncGraph") && !config.graphs) {
      throw new TypeError("serviceAuth cannot protect syncGraph without configured graphs");
    }
    if (config.serviceAuth.methods.some((m) => ["createReport", "listReports", "resolveReport"].includes(m)) &&
        (!config.moderation || config.moderation.reports === false)) {
      throw new TypeError("Report serviceAuth methods require moderation reports");
    }
    if (
      config.serviceAuth.methods.includes("getFeed") &&
      (!config.feeds || Object.keys(config.feeds).length === 0)
    ) {
      throw new TypeError("serviceAuth cannot protect getFeed without configured feeds");
    }
    if (
      config.serviceAuth.methods.includes("notifyOfUpdate") &&
      config.notify !== true
    ) {
      throw new TypeError(
        "serviceAuth notifyOfUpdate requires notify: true and replaces shared-secret auth",
      );
    }
    if (
      config.serviceAuth.maxTokenAgeSeconds !== undefined &&
      (!Number.isSafeInteger(config.serviceAuth.maxTokenAgeSeconds) ||
        config.serviceAuth.maxTokenAgeSeconds <= 0)
    ) {
      throw new TypeError("serviceAuth.maxTokenAgeSeconds must be a positive integer");
    }
  }
  if (config.moderation) {
    if (!Array.isArray(config.moderation.moderators) ||
        config.moderation.moderators.some((did) => !isDid(did) || !/^did:(plc|web):.+/.test(did)) ||
        new Set(config.moderation.moderators).size !== config.moderation.moderators.length) {
      throw new TypeError("moderation.moderators requires unique DIDs");
    }
    if (config.moderation.reports !== false && !config.serviceAuth) {
      throw new TypeError("Moderation reports require serviceAuth.audience (or reports: false)");
    }
    if (config.serviceAuth && config.moderation.reports !== false) {
      config = { ...config, serviceAuth: { ...config.serviceAuth,
        methods: [...new Set<AtprotoServiceAuthMethod>([...config.serviceAuth.methods, "createReport", "listReports", "resolveReport"])] } };
    }
  }
  const profiles = (config.profiles ?? DEFAULT_PROFILES).map(
    normalizeProfileConfig
  );
  const exclude = config.excludeRepos;
  if (exclude !== undefined) {
    if (typeof exclude !== "object" || exclude === null || Array.isArray(exclude)) {
      throw new TypeError("excludeRepos must be an object with dids and/or pds");
    }
    const { dids = [], pds = [] } = exclude;
    if (!Array.isArray(dids) || !dids.every((did) => typeof did === "string" && isDid(did))) {
      throw new TypeError("excludeRepos.dids must be a list of DIDs");
    }
    const validPds = (value: unknown) => {
      try {
        return typeof value === "string" && pdsHost(value) !== "";
      } catch {
        return false;
      }
    };
    if (!Array.isArray(pds) || !pds.every(validPds)) {
      throw new TypeError("excludeRepos.pds must be a list of PDS origins or hosts");
    }
  }
  const collections: Record<string, CollectionConfig> = {};

  // Normalize an omitted `collection` (NSID-keyed config) to the map key, then
  // default `discover: false` for any collection whose NSID lives under the
  // `app.bsky.*` namespace, since these are external/network-wide records that
  // would otherwise blow up storage if left discoverable.
  for (const [short, rawC] of Object.entries(config.collections)) {
    const c =
      rawC.collection === undefined ? { ...rawC, collection: short } : rawC;
    if (c.repos !== undefined) {
      if (c.discover !== undefined) {
        throw new TypeError(`${short}: repos and discover are mutually exclusive`);
      }
      if (!Array.isArray(c.repos) || c.repos.length === 0 ||
          Array.from(c.repos).some((did) => typeof did !== "string" || !isDid(did)) ||
          new Set(c.repos).size !== c.repos.length) {
        throw new TypeError(`${short}: repos requires a non-empty array of unique DIDs`);
      }
    }
    collections[short] =
      c.repos === undefined && c.discover === undefined && c.collection!.startsWith("app.bsky.")
        ? { ...c, discover: false }
        : c;
  }

  for (const p of profiles) {
    const short = p.shortName!;
    if (!collections[short]) {
      collections[short] = {
        collection: p.collection,
        discover: false,
        // Hydration needs indexed records, not another generic public surface.
        // Explicit collection declarations can opt these methods back in.
        methods: [],
      };
    }
  }

  // Auto-add a follow collection for any feed that doesn't declare one.
  // Default short name `follow` → `app.bsky.graph.follow`, with a `subject`
  // filter so we only persist follows pointing at known DIDs.
  const feeds = config.feeds;
  if (feeds) {
    const usedFollowShorts = new Set<string>();
    for (const [, feed] of Object.entries(feeds)) {
      const shortName = feed.follow ?? DEFAULT_FOLLOW_SHORT;
      usedFollowShorts.add(shortName);
    }
    for (const short of usedFollowShorts) {
      if (!collections[short]) {
        collections[short] = {
          collection: DEFAULT_FOLLOW_NSID,
          discover: false,
          subjectField: "subject",
          // Feed internals should not create public collection methods unless
          // the collection was explicitly declared by the application.
          methods: [],
        };
      }
    }
  }

  // Re-resolving a config must not retain records-backed trust from an old
  // moderator list. Such sources are always derived from current policy.
  let labels = config.labels ? { ...config.labels, sources: config.labels.sources.filter((s) => !s.records) } : undefined;
  if (config.moderation) {
    // A moderator's labels come only from its action records; a labeler stream
    // for the same DID would be ignored, so reject rather than drop it.
    const conflicting = labels?.sources.find((s) => config.moderation!.moderators.includes(s.did));
    if (conflicting) {
      throw new TypeError(`${conflicting.did} is a moderator and cannot also be a labels source`);
    }
    const sources = [...(labels?.sources ?? []),
      ...config.moderation.moderators.map((did) => ({ did, records: true, enforce: true }))];
    // Moderators are trusted operator policy: explicit defaults include them
    // so their non-hide labels (e.g. !warn) are attached by default too.
    const defaults = labels?.defaults
      ? [...new Set([...labels.defaults, ...config.moderation.moderators])]
      : undefined;
    labels = { ...labels, sources, ...(defaults ? { defaults } : {}) };
    const actionKey = Object.entries(collections).find(([, c]) => c.collection === "tools.atmo.moderation.action")?.[0] ?? "moderationAction";
    if (collections[actionKey] && collections[actionKey].collection !== "tools.atmo.moderation.action") {
      throw new TypeError("moderationAction is reserved for moderator records");
    }
    if (collections[actionKey]?.repos !== undefined) {
      throw new TypeError("Moderation action repository scope is managed by moderation.moderators, not repos");
    }
    collections[actionKey] = { collection: "tools.atmo.moderation.action", methods: [], discover: false };
  }
  if (config.excludeRepos?.dids?.length) {
    const excluded = new Set(config.excludeRepos.dids);
    for (const [short, collection] of Object.entries(collections)) {
      const scoped = collection.repos?.find((did) => excluded.has(did));
      if (scoped) throw new TypeError(`excludeRepos.dids cannot name a repository in ${short}.repos: ${scoped}`);
    }
  }
  const scopedNsids = new Set(Object.values(collections).filter((c) => c.repos !== undefined).map((c) => c.collection));
  for (const nsid of scopedNsids) {
    if (Object.values(collections).filter((c) => c.collection === nsid).length > 1) {
      throw new TypeError(`${nsid}: a repository-scoped collection cannot have multiple aliases`);
    }
  }

  const base = {
    ...config,
    labels,
    collections,
    profiles,
    jetstreams: config.jetstreams ?? DEFAULT_JETSTREAMS,
    relays: config.relays ?? DEFAULT_RELAYS,
    logger: config.logger ?? console,
  };

  return {
    ...base,
    _resolved: { ..._resolveQueryableMaps(base), ...normalizeGraphs(config.graphs) },
  };
}

function _resolveQueryableMaps(config: ContrailConfig): ResolvedMaps {
  const queryable: Record<string, Record<string, QueryableField>> = {};
  const relations: Record<string, Record<string, ResolvedRelation>> = {};
  const nsidToShort: Record<string, string> = {};

  for (const [short, colConfig] of Object.entries(config.collections)) {
    nsidToShort[colConfig.collection ?? short] = short;

    if (colConfig.queryable) {
      queryable[short] = colConfig.queryable;
    }

    if (colConfig.relations) {
      for (const [relName, rel] of Object.entries(colConfig.relations)) {
        if (!rel.groupBy) continue;
        const groups: Record<string, string> = rel.groups ? { ...rel.groups } : {};
        if (Object.keys(groups).length > 0) {
          if (!relations[short]) relations[short] = {};
          relations[short][relName] = {
            collection: rel.collection,
            groupBy: rel.groupBy,
            groups,
          };
        }
      }
    }
  }

  return { queryable, relations, nsidToShort };
}

export function getFeedFollowShortNames(config: ContrailConfig): string[] {
  if (!config.feeds) return [];
  return [
    ...new Set(
      Object.values(config.feeds).map((f) => f.follow ?? DEFAULT_FOLLOW_SHORT)
    ),
  ];
}

/** Alias for getFeedFollowShortNames. */
export const getFeedFollowCollections = getFeedFollowShortNames;

/**
 * NSIDs whose ingest can mutate `feed_items`: feed *target* collections (a
 * create/update fans out to followers, a delete tears the item down) and feed
 * *follow* collections (a follow backfills the follower's feed, an unfollow
 * removes it). These are the only records that can push a feed over its cap, so
 * a tick that ingested none of them cannot have created prune work — callers use
 * this to skip the feed sweep on idle ticks. Returns an empty set when no feeds
 * are configured. */
export function getFeedMutatingNsids(config: ContrailConfig): Set<string> {
  const nsids = new Set<string>();
  if (!config.feeds) return nsids;
  for (const targetNsid of buildFeedTargetCaps(config).keys()) {
    nsids.add(targetNsid);
  }
  for (const short of getFeedFollowShortNames(config)) {
    const nsid = nsidForShortName(config, short);
    if (nsid) nsids.add(nsid);
  }
  return nsids;
}

// Record types

export interface RecordRow {
  uri: string;
  did: string;
  collection: string; // full NSID
  rkey: string;
  cid: string | null;
  record: string | null;
  time_us: number;
  indexed_at: number;
}

export interface MutationSource {
  /** Stable logical source identifier, for example `jetstream` or `pds-backfill`. */
  id: string;
  /** Continuity epoch for opaque cursors. Missing on legacy adapters. */
  epoch?: string | null;
  /** Source observation/event time, independent of record application time. */
  time_us: number;
  /** Monotonic repository revision when the source provides one. */
  revision: string | null;
  /** Source checkpoint or event position when the source provides one. */
  cursor: string | null;
}

export interface IngestEvent {
  uri: string;
  did: string;
  collection: string; // full NSID
  rkey: string;
  operation: "create" | "update" | "delete";
  cid: string | null;
  record: string | null;
  /** Record/application time used by queries and feeds. */
  time_us: number;
  /** Local projection time. */
  indexed_at: number;
  /**
   * Authoritative source ordering metadata. Optional only for compatibility
   * with callers that constructed IngestEvent objects before 0.13.1; source
   * adapters and createIngestEvent always populate it.
   */
  source?: MutationSource;
}

// Validation

const SAFE_FIELD_NAME = /^[a-zA-Z0-9_.]+$/;
const SAFE_SHORT_NAME = /^[a-zA-Z][a-zA-Z0-9]*$/;

export function validateFieldName(field: string): string {
  if (!SAFE_FIELD_NAME.test(field)) {
    throw new Error(`Invalid field name: ${field}`);
  }
  return field;
}

function validateShortName(short: string): void {
  if (!SAFE_SHORT_NAME.test(short)) {
    throw new Error(
      `Invalid collection short name: "${short}". Must be alphanumeric, starting with a letter.`
    );
  }
}

export function validateConfig(config: ContrailConfig): void {
  for (const [short, colConfig] of Object.entries(config.collections)) {
    // NSID-keyed collections use the map key as the NSID (no short alias), so
    // the key legitimately contains dots and must skip short-name validation.
    const nsidKeyed =
      colConfig.collection === undefined || colConfig.collection === short;
    if (!nsidKeyed) validateShortName(short);

    const queryableFields = Object.keys(colConfig.queryable ?? {});
    const indexKey = (field: string) => field.replace(/[^a-zA-Z0-9]/g, "_");
    for (const field of queryableFields) {
      validateFieldName(field);
      if (!colConfig.queryable![field]!.actorIndex) continue;
      // Index names are derived from field names; `did_x` and the per-actor
      // index of `x` would be one name for two different indexes.
      const clash = queryableFields.find(
        (other) => indexKey(other) === `did_${indexKey(field)}`,
      );
      if (clash) {
        throw new Error(
          `Queryable field "${field}" in "${short}" cannot use actorIndex while "${clash}" is queryable: both would name their index idx_${indexKey(short)}_did_${indexKey(field)}`,
        );
      }
    }
    for (const [, rel] of Object.entries(colConfig.relations ?? {})) {
      if (rel.field) validateFieldName(rel.field);
      if (rel.groupBy) validateFieldName(rel.groupBy);
      if (rel.countDistinct) validateFieldName(rel.countDistinct);
      if (!config.collections[rel.collection]) {
        throw new Error(
          `Relation in "${short}" references unknown collection short name "${rel.collection}"`
        );
      }
    }
    for (const [, ref] of Object.entries(colConfig.references ?? {})) {
      validateFieldName(ref.field);
      if (!config.collections[ref.collection]) {
        throw new Error(
          `Reference in "${short}" references unknown collection short name "${ref.collection}"`
        );
      }
    }
    if (Array.isArray(colConfig.searchable)) {
      for (const field of colConfig.searchable) {
        validateFieldName(field);
      }
    }
  }

  if (config.graphs) {
    // `networkOf` and `graph` select a graph; a field filter of the same name
    // would make one request mean two things.
    for (const [short, colConfig] of Object.entries(config.collections)) {
      for (const [field, queryable] of Object.entries(colConfig.queryable ?? {})) {
        // A range field answers to `<name>Min` / `<name>Max`, never the bare name.
        if (queryable.type === "range") continue;
        const param = field.replace(/\.(\w)/g, (_, c: string) => c.toUpperCase());
        if ((GRAPH_QUERY_PARAMS as readonly string[]).includes(param)) {
          throw new Error(
            `Queryable field "${field}" in "${short}" collides with the "${param}" graph parameter; rename the field or disable graphs`,
          );
        }
      }
    }
  }

  if (config.feeds) {
    for (const [feedName, feed] of Object.entries(config.feeds)) {
      const followShort = feed.follow ?? DEFAULT_FOLLOW_SHORT;
      if (!config.collections[followShort]) {
        throw new Error(
          `Feed "${feedName}" references unknown follow collection "${followShort}"`
        );
      }
      for (const t of feed.targets) {
        const targetShort = normalizeFeedTarget(t).collection;
        if (!config.collections[targetShort]) {
          throw new Error(
            `Feed "${feedName}" references unknown target collection "${targetShort}"`
          );
        }
      }
    }
  }

  if ((config as { changes?: unknown }).changes !== undefined) {
    throw new Error(
      "config.changes has been removed from Contrail; remove the `changes` key from your configuration",
    );
  }
}

// Helpers

export function getNestedValue(obj: any, path: string): any {
  let current = obj;
  for (const key of path.split(".")) {
    if (current == null) return undefined;
    current = current[key];
  }
  return current;
}

const DEFAULT_RELATION_FIELD = "subject.uri";

export function getRelationField(rel: RelationConfig): string {
  return rel.field ?? DEFAULT_RELATION_FIELD;
}

/** Sanitize a short name for use in SQL identifiers (already-validated; kept for paranoia). */
function sanitizeIdentifier(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, "_");
}

/** Total-count column name for a relation targeting the given short name. */
export function countColumnName(childShortName: string): string {
  return "count_" + sanitizeIdentifier(childShortName);
}

/** Grouped-count column name: `count_<child-short>_<groupKey>`. */
export function groupedCountColumnName(
  childShortName: string,
  groupKey: string
): string {
  return `count_${sanitizeIdentifier(childShortName)}_${sanitizeIdentifier(groupKey)}`;
}

/** Table name for a collection's records. */
export function recordsTableName(shortName: string): string {
  return "records_" + sanitizeIdentifier(shortName);
}

/** All collection short names. */
export function getCollectionShortNames(config: ContrailConfig): string[] {
  return Object.keys(config.collections);
}

/** Alias: collection short names (same as getCollectionShortNames). */
export const getCollectionNames = getCollectionShortNames;

/** All indexed record NSIDs (what Jetstream filters on). For NSID-keyed
 *  collections (omitted `collection`), the map key is the NSID. */
export function getCollectionNsids(config: ContrailConfig): string[] {
  return Object.entries(config.collections).map(([short, c]) => c.collection ?? short);
}

export type CollectionAcquisition =
  | { mode: "discover" }
  | { mode: "known" }
  | { mode: "repos"; repos: readonly string[] };

/** One acquisition policy shared by transport, admission and historical reads. */
export function collectionAcquisition(collection: CollectionConfig): CollectionAcquisition {
  if (collection.repos !== undefined) return { mode: "repos", repos: collection.repos };
  return { mode: collection.discover === false ? "known" : "discover" };
}

/** Publisher scope, never a field such as a listitem's subject or list owner. */
export function repositoryAllowed(config: ContrailConfig, nsid: string, did: string): boolean {
  const key = resolveCollectionKey(config, nsid);
  if (!key) return false;
  const policy = collectionAcquisition(config.collections[key]);
  return policy.mode !== "repos" || policy.repos.includes(did);
}

export function getDependentShortNames(config: ContrailConfig): string[] {
  return Object.entries(config.collections)
    .filter(([, c]) => collectionAcquisition(c).mode === "known" && c.collection !== "tools.atmo.moderation.action")
    .map(([name]) => name);
}

export function getDiscoverableShortNames(config: ContrailConfig): string[] {
  return Object.entries(config.collections)
    .filter(([, c]) => collectionAcquisition(c).mode === "discover")
    .map(([name]) => name);
}

/** Aliases for readability elsewhere. These return short names (new semantic). */
export const getDependentCollections = getDependentShortNames;
export const getDiscoverableCollections = getDiscoverableShortNames;

/** Relay-discoverable collection NSIDs, excluding dependent and explicit scopes. */
export function getDiscoverableNsids(config: ContrailConfig): string[] {
  return Object.entries(config.collections)
    .filter(([, c]) => collectionAcquisition(c).mode === "discover")
    .map(([short, c]) => c.collection ?? short);
}

export function getDependentNsids(config: ContrailConfig): string[] {
  return Object.entries(config.collections)
    .filter(([, c]) => collectionAcquisition(c).mode === "known" && c.collection !== "tools.atmo.moderation.action")
    .map(([short, c]) => c.collection ?? short);
}

/** Short name for a record NSID, if known. */
export function shortNameForNsid(
  config: ContrailConfig,
  nsid: string
): string | undefined {
  const resolved = (config as ResolvedContrailConfig)._resolved;
  if (resolved?.nsidToShort) return resolved.nsidToShort[nsid];
  for (const [short, c] of Object.entries(config.collections)) {
    if ((c.collection ?? short) === nsid) return short;
  }
  return undefined;
}

/** The config key a collection's rows are stored under: its short alias when
 *  one exists, otherwise the NSID itself when the config is keyed directly by
 *  NSID. Returns null when the collection is unknown. */
export function resolveCollectionKey(
  config: ContrailConfig,
  nsid: string
): string | null {
  return (
    shortNameForNsid(config, nsid) ??
    (config.collections[nsid] ? nsid : null)
  );
}

/** Full NSID for a collection short name. For NSID-keyed collections (omitted
 *  `collection`), the short name is itself the NSID. */
export function nsidForShortName(
  config: ContrailConfig,
  short: string
): string | undefined {
  const c = config.collections[short];
  if (!c) return undefined;
  return c.collection ?? short;
}

/** The methods a collection should expose via XRPC. */
export function getCollectionMethods(cfg: CollectionConfig): CollectionMethod[] {
  return cfg.methods ?? DEFAULT_COLLECTION_METHODS;
}
