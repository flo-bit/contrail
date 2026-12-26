/** DID-to-DID graphs: an actor's outgoing relationships (follows and the
 * like), fetched from that actor's own repository and stored locally as
 * `graph_edges (actor, graph, subject)`. Reads filter records to authors the
 * actor points at; nothing is fanned out, copied or indexed network-wide.
 *
 * A read never touches the network. Membership is acquired only by
 * `syncGraph`, which the application calls for an actor it trusts (a signed-in
 * viewer). A listing is applied whole or not at all: a failed or cut-off sync
 * leaves the last complete membership in place. */
import type { Did } from "@atcute/lexicons";
import { isDid } from "@atcute/lexicons/syntax";
import { getPDS, validateExternalUrl } from "./client";
import { getDialect, isPostgresDialect } from "./dialect";
import { decideRepository } from "./exclusion";
import { ownRecordKey } from "./ingest";
import { isAccountHidden } from "./moderation";
import type { ContrailConfig, Database, RecordSource, ResolvedGraph } from "./types";
import { getDefaultGraph, getGraphs, getNestedValue } from "./types";

/** Marks that the graph tables exist. Kept out of the base schema so
 * deployments without `graphs` keep their fingerprint and init cost. */
export const GRAPH_TABLES_KEY = "graph_tables";

export function buildGraphSchema(bigintType: string): string[] {
  return [
    // The primary key is the read path: (actor, graph) → subjects, no duplicates.
    `CREATE TABLE IF NOT EXISTS graph_edges (
      actor TEXT NOT NULL, graph TEXT NOT NULL, subject TEXT NOT NULL,
      PRIMARY KEY (actor, graph, subject)
    )`,
    // One row per actor and graph. `synced_at` is set only by a complete sync.
    `CREATE TABLE IF NOT EXISTS graph_sync (
      actor TEXT NOT NULL, graph TEXT NOT NULL,
      source TEXT, synced_at ${bigintType}, subjects INTEGER,
      lease TEXT, started_at ${bigintType},
      attempted_at ${bigintType}, last_error TEXT,
      PRIMARY KEY (actor, graph)
    )`,
  ];
}

export async function ensureGraphTables(
  db: Database,
  config: ContrailConfig,
  marker: string | undefined,
  runDdl: (statement: string) => Promise<void>,
): Promise<void> {
  if (marker !== undefined || Object.keys(getGraphs(config)).length === 0) return;
  for (const statement of buildGraphSchema(getDialect(db).bigintType)) await runDdl(statement);
  await db
    .prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, 'v1') ON CONFLICT(key) DO NOTHING")
    .bind(GRAPH_TABLES_KEY)
    .run();
}

/** A graph selection that cannot be answered. `status` is the HTTP status the
 * router answers with; `error` is the XRPC error name. */
export class GraphQueryError extends Error {
  constructor(
    readonly error: "InvalidGraphQuery" | "GraphNotSynced",
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "GraphQueryError";
  }
}

const invalid = (message: string) => new GraphQueryError("InvalidGraphQuery", message);

/** Validate a graph selection: configured aliases, no duplicates, or the
 * default when none is named. Never falls back to "no filter". */
export function selectGraphs(config: ContrailConfig, requested?: readonly string[]): ResolvedGraph[] {
  const graphs = getGraphs(config);
  const aliases = Object.keys(graphs);
  if (aliases.length === 0) throw invalid("graphs are not configured");
  if (!requested || requested.length === 0) {
    const fallback = getDefaultGraph(config);
    if (!fallback) throw invalid(`graph is required: one of ${aliases.join(", ")}`);
    return [graphs[fallback]!];
  }
  const selected = [...new Set(requested)];
  // Not `graphs[alias]`: that would accept "constructor" and friends.
  const unknown = selected.find((alias) => !Object.hasOwn(graphs, alias));
  if (unknown !== undefined) throw invalid(`unknown graph: ${unknown.slice(0, 64)}`);
  return selected.map((alias) => graphs[alias]!);
}

export interface GraphSelection {
  /** DID whose outgoing relationships select the authors. */
  networkOf: string;
  /** Graph aliases to union. Default: the default graph. */
  graphs?: readonly string[];
}

/** A `RecordSource` whose condition and parameters are always present. */
export interface GraphSource {
  conditions: string[];
  params: (string | number)[];
}

/** Check a selection without touching the database. */
function checkSelection(config: ContrailConfig, selection: GraphSelection): ResolvedGraph[] {
  if (!isDid(selection.networkOf)) throw invalid("networkOf must be a DID");
  return selectGraphs(config, selection.graphs);
}

/** Membership condition for an actor whose graphs are complete; throws
 * `GraphNotSynced` otherwise. Does not look at moderation. */
async function membershipSource(
  db: Database,
  graphs: ResolvedGraph[],
  actor: string,
  alias: string,
): Promise<GraphSource> {
  const marks = graphs.map(() => "?").join(", ");
  const names = graphs.map((graph) => graph.alias);
  const rows = await db
    .prepare(`SELECT graph, source, synced_at FROM graph_sync WHERE actor = ? AND graph IN (${marks})`)
    .bind(actor, ...names)
    .all<{ graph: string; source: string | null; synced_at: number | null }>();
  const synced = new Map((rows.results ?? []).map((row) => [row.graph, row]));
  const missing = graphs.filter((graph) => {
    const row = synced.get(graph.alias);
    // A changed collection or subject field makes the stored membership
    // another graph's: not usable until the next sync.
    return !row || row.synced_at == null || row.source !== graph.source;
  });
  if (missing.length > 0) {
    throw new GraphQueryError(
      "GraphNotSynced",
      `no complete ${missing.map((graph) => graph.alias).join(", ")} graph for this actor yet; sync it first`,
    );
  }
  return {
    // IN over the primary key: scoped to the actor, and a subject reached
    // through two graphs still yields each record once.
    conditions: [
      `${alias}.did IN (SELECT ge.subject FROM graph_edges ge WHERE ge.actor = ? AND ge.graph IN (${marks}))`,
    ],
    params: [actor, ...names],
  };
}

/** The stable way to filter by local graph membership, for `pipelineQueries`
 * and custom SQL. Returns a parameterized condition on `<alias>.did`, after
 * checking that every selected graph has a complete membership for the actor.
 * Throws `GraphQueryError` otherwise: an unsynced actor is an error, never an
 * empty result. For an actor hidden by moderation the condition matches
 * nothing, as on the built-in routes. It never syncs. Membership is not
 * authorization. */
export async function graphSource(
  db: Database,
  config: ContrailConfig,
  selection: GraphSelection,
  alias = "r",
): Promise<GraphSource> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`);
  const graphs = checkSelection(config, selection);
  if (await isAccountHidden(db, selection.networkOf)) return { conditions: ["1 = 0"], params: [] };
  return membershipSource(db, graphs, selection.networkOf, alias);
}

/** `graphSource` for a built-in read: syncs first when the verified viewer
 * asks for their own network. `"hidden"`: answer empty, nothing was fetched. */
export async function viewerGraphSource(
  db: Database,
  config: ContrailConfig,
  selection: GraphSelection,
  auth: GraphViewer = {},
): Promise<GraphSource | "hidden"> {
  const graphs = checkSelection(config, selection);
  if (await isAccountHidden(db, selection.networkOf)) return "hidden";
  await ensureOwnGraphs(db, config, selection, auth);
  return membershipSource(db, graphs, selection.networkOf, "r");
}

/** Who a read is for, as established by the caller, and how to keep work
 * alive after the response. Never derive `viewer` from `networkOf`. */
export interface GraphViewer {
  /** DID the caller has authenticated for this request. Graphs are synced
   *  automatically only when `networkOf` is exactly this DID. */
  viewer?: string;
  /** Keeps a background refresh alive after the answer, e.g. a Worker's
   *  `ctx.waitUntil`. Without it the refresh runs detached. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** Read `networkOf` / `graph` from a request. `undefined`: no graph filter
 * asked for. `"hidden"`: the actor is hidden by moderation, answer empty. */
export async function graphSourceFromParams(
  db: Database,
  config: ContrailConfig,
  params: URLSearchParams,
  /** With graphs off, whether `networkOf` means something else here: a
   *  field filter of that name, or a custom handler's own parameter. */
  ownsNetworkOf = false,
): Promise<GraphSource | "hidden" | undefined> {
  const actors = params.getAll("networkOf");
  if (Object.keys(getGraphs(config)).length === 0) {
    // Graphs are off: `networkOf` must not quietly return everyone's records.
    if (actors.length > 0 && !ownsNetworkOf) throw invalid("graphs are not configured");
    return undefined;
  }
  const requested = params.getAll("graph");
  if (actors.length === 0) {
    if (requested.length > 0) throw invalid("graph requires networkOf");
    return undefined;
  }
  if (actors.length > 1) throw invalid("networkOf takes one DID");
  // No viewer: an HTTP read is anonymous and only uses what is stored.
  return viewerGraphSource(db, config, { networkOf: actors[0]!, graphs: requested });
}

/** Combine a pipeline query's own source with the graph filter. Each of its
 * conditions is grouped, so an `OR` inside one cannot escape the graph,
 * visibility or cursor conditions it is joined to with `AND`. */
export function mergeSources(first: RecordSource | undefined, second: RecordSource): RecordSource {
  if (!first) return second;
  return {
    joins: [first.joins, second.joins].filter(Boolean).join(" ") || undefined,
    conditions: [...(first.conditions ?? []).map((condition) => `(${condition})`), ...(second.conditions ?? [])],
    params: [...(first.params ?? []), ...(second.params ?? [])],
  };
}

// ---------------------------------------------------------------------------
// Acquisition
// ---------------------------------------------------------------------------

const PAGE_SIZE = 100;
const DEFAULT_MAX_AGE_MS = 10 * 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Another sync of the same actor and graph is left alone for this long. */
const LEASE_MS = 2 * 60_000;
/** A failed attempt is not repeated within this window (unless `maxAgeMs: 0`). */
const FAILURE_PAUSE_MS = 30_000;
/** Bytes of DIDs per `json_each(?)` bind; D1 caps a bound value at 1 MB. */
const CHUNK_BYTES = 200 * 1024;
/** About 8 MB of DIDs: far above 10,000 ordinary ones (under 400 KB). */
const MAX_CHUNKS = 40;

export interface SyncGraphOptions {
  /** Graph aliases to sync. Default: every configured graph. */
  graphs?: readonly string[];
  /** Reuse a complete membership younger than this (default 10 minutes).
   *  `0` always fetches. */
  maxAgeMs?: number;
  /** Overall budget for this call (default 30 seconds). A listing that does
   *  not finish in time fails; it is never applied in part. */
  timeoutMs?: number;
}

export interface GraphSyncState {
  graph: string;
  /** `fresh`: reused, no request made. `synced`: fetched and applied now.
   *  `stale`: the refresh failed (or is running elsewhere, or was paused after
   *  a failure) and the last complete membership is still served.
   *  `unavailable`: no complete membership exists; reads answer GraphNotSynced. */
  status: "fresh" | "synced" | "stale" | "unavailable";
  /** When the membership served now was read from the PDS (epoch ms). */
  syncedAt: number | null;
  /** Distinct target DIDs in that membership. */
  subjects: number | null;
  error?: string;
}

interface SyncRow {
  source: string | null;
  synced_at: number | null;
  subjects: number | null;
  lease: string | null;
  started_at: number | null;
  attempted_at: number | null;
  last_error: string | null;
}

async function readSyncRow(db: Database, actor: string, graph: string): Promise<SyncRow | null> {
  const row = await db
    .prepare(
      "SELECT source, synced_at, subjects, lease, started_at, attempted_at, last_error FROM graph_sync WHERE actor = ? AND graph = ?",
    )
    .bind(actor, graph)
    .first<SyncRow>();
  if (!row) return null;
  // PostgreSQL drivers return BIGINT as text.
  const number = (value: unknown) => (value == null ? null : Number(value));
  return { ...row, synced_at: number(row.synced_at), subjects: number(row.subjects), started_at: number(row.started_at), attempted_at: number(row.attempted_at) };
}

function usable(row: SyncRow | null, graph: ResolvedGraph): row is SyncRow & { synced_at: number } {
  return !!row && row.synced_at != null && row.source === graph.source;
}

/** Whether a stored set can be served without wanting a refresh: young
 * enough, and no refresh has failed since it was read. */
function current(row: SyncRow & { synced_at: number }, maxAgeMs: number, now: number): boolean {
  return !row.last_error && now - row.synced_at < maxAgeMs;
}

/** What is still served when no fetch happened or one failed. */
function held(row: SyncRow | null, graph: ResolvedGraph, error?: string): GraphSyncState {
  const ok = usable(row, graph);
  return {
    graph: graph.alias,
    status: ok ? "stale" : "unavailable",
    syncedAt: ok ? row.synced_at : null,
    subjects: ok ? row.subjects : null,
    ...(error ? { error } : {}),
  };
}

/** Stored state of an actor's graphs, without any request. `fresh` means
 * synced within the default age (ten minutes) with no failed refresh since;
 * an older set, or one whose last refresh failed, is `stale`. */
export async function getGraphStatus(
  db: Database,
  config: ContrailConfig,
  actor: string,
  graphs?: readonly string[],
): Promise<GraphSyncState[]> {
  const selected = graphs?.length ? selectGraphs(config, graphs) : Object.values(getGraphs(config));
  if (selected.length === 0) throw invalid("graphs are not configured");
  const now = Date.now();
  const states: GraphSyncState[] = [];
  for (const graph of selected) {
    const row = await readSyncRow(db, actor, graph.alias);
    const state = held(row, graph, row?.last_error ?? undefined);
    states.push(usable(row, graph) && current(row, DEFAULT_MAX_AGE_MS, now) ? { ...state, status: "fresh" } : state);
  }
  return states;
}

/** Fetch every page of `did`'s records in the graph's collection and return
 * the distinct target DIDs. Throws on anything short of a complete listing. */
async function fetchSubjects(
  pds: string,
  did: string,
  graph: ResolvedGraph,
  deadline: number,
): Promise<Set<string>> {
  const subjects = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let records = 0;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("graph sync timed out before the listing was complete");
    const url = new URL("/xrpc/com.atproto.repo.listRecords", pds);
    url.searchParams.set("repo", did);
    url.searchParams.set("collection", graph.collection);
    url.searchParams.set("limit", String(PAGE_SIZE));
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetch(url, {
      // A redirect could lead anywhere; the PDS URL is the only vetted one.
      // "manual" rather than "error": workerd does not accept the latter. The
      // unfollowed 3xx is then refused below as a failed page.
      redirect: "manual",
      signal: AbortSignal.timeout(Math.min(remaining, REQUEST_TIMEOUT_MS)),
    });
    if (!response.ok) throw new Error(`listRecords HTTP ${response.status}`);
    const data = (await response.json()) as { records?: unknown; cursor?: unknown };
    if (!Array.isArray(data?.records) || data.records.length > PAGE_SIZE) {
      throw new Error("invalid listRecords response");
    }
    for (const record of data.records as Array<{ uri?: unknown; value?: unknown } | null>) {
      // A listing must not speak for another repository or collection.
      if (ownRecordKey(record?.uri, did, graph.collection) === null) {
        throw new Error("listRecords returned a foreign record");
      }
      // A record without a body is a broken listing, not "no target".
      const value = record!.value;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("listRecords returned a record without a value");
      }
      // A well-formed record whose target is not a DID is simply not an edge.
      const subject = getNestedValue(value, graph.subject);
      if (typeof subject === "string" && isDid(subject)) subjects.add(subject);
    }
    records += data.records.length;
    if (records > graph.maxRecords) {
      throw new Error(`more than ${graph.maxRecords} ${graph.collection} records; not applied in part`);
    }
    // The listing ends only where the PDS gives no continuation.
    if (data.cursor === undefined || data.cursor === null) {
      // The last page may have arrived after the budget ran out.
      if (Date.now() > deadline) throw new Error("graph sync timed out before the listing was complete");
      return subjects;
    }
    if (typeof data.cursor !== "string" || !data.cursor || cursors.has(data.cursor)) {
      throw new Error("invalid listRecords cursor");
    }
    // An empty page that still points onward is no progress: what follows is unknown.
    if (data.records.length === 0) throw new Error("listRecords returned an empty page with a cursor");
    cursor = data.cursor;
    cursors.add(cursor);
  }
}

function chunkJson(values: Iterable<string>): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let bytes = 0;
  for (const value of values) {
    // DIDs are ASCII, so length is bytes; +3 for quotes and comma.
    if (bytes + value.length + 3 > CHUNK_BYTES && current.length) {
      chunks.push(JSON.stringify(current));
      current = [];
      bytes = 0;
    }
    current.push(value);
    bytes += value.length + 3;
  }
  chunks.push(JSON.stringify(current));
  return chunks;
}

const LEASE_HELD = "EXISTS (SELECT 1 FROM graph_sync s WHERE s.actor = ? AND s.graph = ? AND s.lease = ?)";

/** Replace the actor's membership in one transaction, only while this sync
 * still holds the lease. Rows that did not change are not rewritten. */
async function applySubjects(
  db: Database,
  actor: string,
  graph: ResolvedGraph,
  lease: string,
  subjects: Set<string>,
  readAt: number,
): Promise<void> {
  const dialect = getDialect(db);
  const each = isPostgresDialect(dialect)
    ? "jsonb_array_elements_text(CAST(? AS jsonb)) AS j(value)"
    : "json_each(?) AS j";
  const chunks = chunkJson(subjects);
  // Every chunk is one bind of the DELETE; D1 allows 100 per statement.
  if (chunks.length > MAX_CHUNKS) throw new Error("graph too large to store; not applied in part");
  const owner = [actor, graph.alias, lease];
  await db.batch([
    // PostgreSQL: hold the row so a takeover cannot commit between the
    // statements below. SQLite and D1 already run the batch alone.
    ...(isPostgresDialect(dialect)
      ? [db.prepare("UPDATE graph_sync SET lease = lease WHERE actor = ? AND graph = ? AND lease = ?").bind(...owner)]
      : []),
    db
      .prepare(
        `DELETE FROM graph_edges WHERE actor = ? AND graph = ? AND ${LEASE_HELD}
          ${chunks.map(() => `AND subject NOT IN (SELECT j.value FROM ${each})`).join(" ")}`,
      )
      .bind(actor, graph.alias, ...owner, ...chunks),
    ...chunks.map((chunk) =>
      db
        .prepare(
          dialect.insertOrIgnore(
            `INSERT INTO graph_edges (actor, graph, subject)
             SELECT CAST(? AS TEXT), CAST(? AS TEXT), j.value FROM ${each} WHERE ${LEASE_HELD}`,
          ),
        )
        .bind(actor, graph.alias, chunk, ...owner),
    ),
    db
      .prepare(
        `UPDATE graph_sync SET source = ?, synced_at = ?, subjects = ?, attempted_at = ?,
           last_error = NULL, lease = NULL, started_at = NULL
         WHERE actor = ? AND graph = ? AND lease = ?`,
      )
      .bind(graph.source, readAt, subjects.size, readAt, ...owner),
  ]);
}

async function syncOne(
  db: Database,
  config: ContrailConfig,
  actor: string,
  graph: ResolvedGraph,
  maxAgeMs: number,
  deadline: number,
  resolvePds: () => Promise<string>,
): Promise<GraphSyncState> {
  const now = Date.now();
  const before = await readSyncRow(db, actor, graph.alias);
  // A set whose last refresh failed is retried after the pause below, even
  // when it is still young: the caller that forced it wanted newer data.
  if (usable(before, graph) && current(before, maxAgeMs, now)) {
    return { graph: graph.alias, status: "fresh", syncedAt: before.synced_at, subjects: before.subjects };
  }
  if (
    before?.last_error && before.attempted_at != null &&
    now - before.attempted_at < Math.min(maxAgeMs, FAILURE_PAUSE_MS)
  ) {
    return held(before, graph, before.last_error);
  }

  // Claim the row. A concurrent sync of the same actor and graph keeps its
  // lease; a crashed one is taken over after LEASE_MS.
  const lease = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO graph_sync (actor, graph, lease, started_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(actor, graph) DO UPDATE SET lease = excluded.lease, started_at = excluded.started_at
       WHERE graph_sync.lease IS NULL OR graph_sync.started_at IS NULL OR graph_sync.started_at < ?`,
    )
    .bind(actor, graph.alias, lease, now, now - LEASE_MS)
    .run();
  const claimed = await readSyncRow(db, actor, graph.alias);
  if (claimed?.lease !== lease) return held(claimed, graph, RUNNING_ELSEWHERE);

  try {
    const pds = await resolvePds();
    const subjects = await fetchSubjects(pds, actor, graph, deadline);
    await applySubjects(db, actor, graph, lease, subjects, now);
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).slice(0, 300);
    // Only the bookkeeping changes: the last complete membership stays.
    await db
      .prepare(
        "UPDATE graph_sync SET lease = NULL, started_at = NULL, attempted_at = ?, last_error = ? WHERE actor = ? AND graph = ? AND lease = ?",
      )
      .bind(Date.now(), message, actor, graph.alias, lease)
      .run();
    return held(await readSyncRow(db, actor, graph.alias), graph, message);
  }
  const after = await readSyncRow(db, actor, graph.alias);
  // A sync that outlived its lease applied nothing; report what is stored.
  if (!usable(after, graph) || after.synced_at !== now) return held(after, graph, "sync superseded");
  return { graph: graph.alias, status: "synced", syncedAt: after.synced_at, subjects: after.subjects };
}

/** Fetch an actor's outgoing relationship records from their PDS and store the
 * target DIDs, for each selected graph. Call it for an actor you trust to be
 * present (after sign-in, on a session refresh); it is the only code path that
 * makes requests or writes graph rows. Safe to call on every request: a
 * membership younger than `maxAgeMs` costs one local read per graph.
 *
 * Never throws for a failed sync: each graph reports its own state, and a
 * failure keeps the last complete membership. Throws `GraphQueryError` only
 * for a selection that can never work (not a DID, unknown graph). */
export async function syncGraph(
  db: Database,
  config: ContrailConfig,
  actor: string,
  options: SyncGraphOptions = {},
): Promise<GraphSyncState[]> {
  if (!isDid(actor)) throw invalid("actor must be a DID");
  const graphs = options.graphs?.length ? selectGraphs(config, options.graphs) : Object.values(getGraphs(config));
  if (graphs.length === 0) throw invalid("graphs are not configured");
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  // The same admission decision as for records (`excludeRepos`), made before
  // any row is claimed or anything is fetched. It uses the newest known host,
  // which a cached identity may predate. An undecided host is admitted, as in
  // ingest; the PDS actually fetched from is still checked by `getPDS`.
  const admission = await decideRepository(db, config, actor, {
    deadline: Math.min(deadline, Date.now() + REQUEST_TIMEOUT_MS),
  });
  if (admission === "excluded") throw invalid("actor is excluded from this index");

  // Resolved once, and only if some graph actually needs a fetch.
  let pds: Promise<string> | undefined;
  const resolvePds = () =>
    (pds ??= (async () => {
      const resolved = await getPDS(
        actor as Did,
        db,
        config,
        AbortSignal.timeout(Math.max(1, Math.min(deadline - Date.now(), REQUEST_TIMEOUT_MS))),
      );
      // Also covers a PDS read back from the identities table.
      if (!resolved || !validateExternalUrl(resolved, config.networkOverrides?.additionalAllowedHosts)) {
        throw new Error("PDS not found");
      }
      return resolved;
    })());

  const states: GraphSyncState[] = [];
  for (const graph of graphs) {
    states.push(await syncOne(db, config, actor, graph, maxAgeMs, deadline, resolvePds));
  }
  return states;
}

// ---------------------------------------------------------------------------
// Automatic sync for a verified viewer's own graphs
// ---------------------------------------------------------------------------

/** Budget for the awaited first sync inside a read. */
const AUTO_SYNC_TIMEOUT_MS = 20_000;
const RUNNING_ELSEWHERE = "sync already running";
const POLL_MS = 250;

/** One sync per database, actor and graph in this process. */
const inflight = new WeakMap<Database, Map<string, Promise<GraphSyncState>>>();

/** Sync one graph, joining a sync of it that is already running here. With
 * `wait`, also wait out one running in another process (it holds the lease). */
function joinSync(
  db: Database,
  config: ContrailConfig,
  actor: string,
  graph: ResolvedGraph,
  deadline: number,
  wait: boolean,
): Promise<GraphSyncState> {
  let running = inflight.get(db);
  if (!running) inflight.set(db, (running = new Map()));
  const key = `${actor}\0${graph.alias}\0${graph.source}`;
  const existing = running.get(key);
  if (existing) return existing;
  const attempt = () =>
    syncGraph(db, config, actor, {
      graphs: [graph.alias],
      timeoutMs: Math.max(1, deadline - Date.now()),
    }).then((states) => states[0]!);
  const task = (async () => {
    let state = await attempt();
    while (wait && state.error === RUNNING_ELSEWHERE && Date.now() + POLL_MS < deadline) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      state = await attempt();
    }
    return state;
  })().finally(() => running.delete(key));
  running.set(key, task);
  return task;
}

/** Make the selected graphs usable for a read by their own verified viewer.
 * Does nothing unless `auth.viewer` is exactly `networkOf`: an anonymous read,
 * or a read of someone else's network, never starts a sync. Callers answer a
 * hidden actor before calling this.
 *
 * - No complete membership: fetch it now, within a bounded time. If that
 *   fails, throw `GraphNotSynced` (status 503); never answer empty.
 * - Older than ten minutes, or its last refresh failed: answer from it and
 *   refresh in the background.
 * - Otherwise: nothing, no request. */
export async function ensureOwnGraphs(
  db: Database,
  config: ContrailConfig,
  selection: GraphSelection,
  auth: GraphViewer,
): Promise<void> {
  if (auth.viewer === undefined || auth.viewer !== selection.networkOf) return;
  const graphs = checkSelection(config, selection);
  const actor = selection.networkOf;

  const now = Date.now();
  const cold: ResolvedGraph[] = [];
  const stale: ResolvedGraph[] = [];
  for (const graph of graphs) {
    const row = await readSyncRow(db, actor, graph.alias);
    if (!usable(row, graph)) cold.push(graph);
    else if (!current(row, DEFAULT_MAX_AGE_MS, now)) stale.push(graph);
  }

  const deadline = now + AUTO_SYNC_TIMEOUT_MS;
  if (stale.length > 0) {
    const refresh = Promise.all(stale.map((graph) => joinSync(db, config, actor, graph, deadline, false)))
      .catch((error) => (config.logger ?? console).warn(`[graphs] background refresh failed: ${error}`));
    try {
      auth.waitUntil?.(refresh);
    } catch {
      // No usable lifetime hook: the refresh still runs detached.
    }
  }
  if (cold.length > 0) {
    const states = await Promise.all(cold.map((graph) => joinSync(db, config, actor, graph, deadline, true)));
    const failed = states.filter((state) => state.status === "unavailable");
    if (failed.length > 0) {
      throw new GraphQueryError(
        "GraphNotSynced",
        `could not sync ${failed.map((state) => `${state.graph} (${state.error ?? "unknown error"})`).join(", ")}; try again`,
        503,
      );
    }
  }
}
