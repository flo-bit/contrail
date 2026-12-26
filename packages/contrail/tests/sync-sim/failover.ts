/**
 * Multi-instance Jetstream simulator. Test harness only, no network.
 *
 * One upstream history is witnessed by several fake Jetstream instances. Each
 * numbers events in its own seq namespace and stamps them with its own clock.
 * Hosts point at instances and can go down, stop delivering, or be repointed.
 * Contrail runs its real scheduled or persistent entry point against them
 * through the installed `@bsky/jetstream` client; only `fetch` and the socket
 * are replaced (see `simTransport` and `simFetch`).
 *
 * The fake follows `ResolveCursor` in bluesky-social/jetstream at d895b9d:
 * seq cursors are inclusive, one below the retention floor is a 400
 * CursorTooOld, one past the end starts at the tip after an #info
 * FutureCursor; timestamp cursors select by witnessed time, are clamped with
 * an #info OutdatedCursor when too old, and start at the tip without a word
 * when they are in the instance's future.
 */
import { create as createTid } from "@atcute/tid";
import { vi } from "vitest";
import {
  initSchema,
  resolveConfig,
  runPersistent,
  saveCursor,
  type Database,
  type Statement,
} from "../../src/index";
import { runIngestCycle } from "../scheduled-cycle";
import { runModerationCycle } from "../../src/core/moderation-sync";
import { createTestDb } from "../helpers";
import { EVENT_NSID, RSVP_NSID, rng } from "./sim";

export const S = 1_000_000;
export const MIN = 60 * S;
export const BASE = 1_788_000_000 * S;
const ACTION = "tools.atmo.moderation.action";
const NSID = "network.bsky.jetstream.subscribeEvents";
const MODERATOR = "did:plc:moderator";

// ------------------------------------------------------------------- the world

export interface Op {
  /** When it happened, microseconds since `BASE`. */
  at: number;
  kind: "commit" | "identity" | "account";
  did: string;
  collection?: string;
  rkey?: string;
  op?: "create" | "update" | "delete";
  record?: Record<string, unknown>;
  active?: boolean;
  handle?: string;
  /** Error of the origin's clock: commit revision or relay time. */
  originSkew?: number;
  missingOrigin?: boolean;
}

export interface Instance {
  seqBase: number;
  seqStep: number;
  /** Error of this instance's clock. */
  skew: number;
  /** Time from the event to this instance witnessing it. */
  delay: number;
  retention?: number;
  /** A fresh archive: holds nothing before this index of the history. */
  firstOp?: number;
  /** Compacted or never received operations, by history index. */
  omit?: number[];
  displaySkew?: number;
  /** Extra delay per actor, up to this: instances see actors in a different order. */
  jitter?: number;
  /** Older servers do not send `witnessedAt`. */
  noWitnessedAt?: boolean;
  /** Seqs sent with this value instead, or without one. */
  witnessedAtOf?: Record<number, string | null>;
  /** Connections stay open but nothing is witnessed; the backlog arrives at `to`. */
  stalls?: Array<{ from: number; to: number }>;
}

export interface HostState {
  from: number;
  /** Instance index, or how connecting fails. */
  to: number | "refused" | "unavailable" | "closes" | "hangs" | "mute";
}

export interface World {
  ops: Op[];
  instances: Instance[];
  /** By host name; each list is ordered by `from`. */
  hosts: Record<string, HostState[]>;
}

interface Row {
  seq: number;
  /** Real time the instance can deliver it, and the time it stamps on it. */
  arrival: number;
  witnessed: number;
  op: Op;
  index: number;
}

function rowsOf(world: World, instance: Instance): Row[] {
  const stamped = world.ops.map((op, index) => {
    let arrival = op.at + instance.delay;
    if (instance.jitter) {
      const actor = [...op.did].reduce((sum, char) => sum + char.charCodeAt(0), 0);
      arrival += Math.floor(rng(actor * 31 + instance.seqBase + instance.delay)() * instance.jitter);
    }
    for (const stall of instance.stalls ?? []) {
      if (arrival >= stall.from && arrival < stall.to) arrival = stall.to;
    }
    return { op, index, arrival };
  });
  stamped.sort((a, b) => a.arrival - b.arrival || a.index - b.index);
  const omitted = new Set(instance.omit);
  return stamped.filter((row) => row.index >= (instance.firstOp ?? 0) && !omitted.has(row.index)).map(({ op, index, arrival }, n) => {
    return { op, index, arrival, witnessed: arrival + instance.skew, seq: instance.seqBase + n * instance.seqStep };
  });
}

const iso = (us: number) => {
  const at = BASE + us;
  return `${new Date(Math.floor(at / 1000)).toISOString().slice(0, -1)}${String(at % 1000).padStart(3, "0")}Z`;
};
const uriOf = (op: Op) => `at://${op.did}/${op.collection}/${op.rkey}`;
const revOf = (op: Op) => createTid(BASE + op.at + (op.originSkew ?? 0), 1);

function frame(instance: Instance, row: Row): string {
  const { op } = row;
  const time = iso(row.witnessed + (instance.displaySkew ?? 0));
  const override = instance.witnessedAtOf?.[row.seq];
  const witnessedAt = instance.noWitnessedAt || override === null ? undefined : (override ?? iso(row.witnessed));
  const body =
    op.kind === "commit"
      ? {
          rev: revOf(op),
          operation: op.op,
          collection: op.collection,
          rkey: op.rkey,
          ...(op.op === "delete" ? {} : { cid: `bafy${row.index}`, record: op.record }),
        }
      : op.kind === "identity"
        ? { identity: { did: op.did, handle: op.handle, time: iso(op.at + (op.originSkew ?? 0)) } }
        : {
            account: {
              did: op.did,
              active: op.active,
              ...(op.active ? {} : { status: "takendown" }),
              ...(op.missingOrigin ? {} : { time: iso(op.at + (op.originSkew ?? 0)) }),
            },
          };
  return JSON.stringify({
    $type: "message",
    payload: {
      $type: `${NSID}#${op.kind}`,
      seq: row.seq,
      did: op.did,
      time,
      ...(witnessedAt === undefined ? {} : { witnessedAt }),
      ...body,
    },
  });
}

// --------------------------------------------------------------- the fake wire

interface Running {
  world: World;
  rows: Row[][];
  /** Which instance last delivered a seq on a host. */
  delivered: Map<string, number>;
  connections: Array<{ host: string; at: number; cursor: number; instance: number | null }>;
  /** Database calls in flight. The clock stands still while there are any. */
  pending: number;
  deliveryMs?: number;
  slowClose?: boolean;
  redial?: Scenario["redial"];
  dialMs?: number;
  random: () => number;
}
let active: Running | null = null;
const now = () => Date.now() * 1000 - BASE;

function resolveHost(url: URL): HostState["to"] {
  const states = active!.world.hosts[url.hostname];
  if (!states) throw new Error(`unknown simulated host ${url.hostname}`);
  let current: HostState["to"] = states[0]!.to;
  for (const state of states) if (state.from <= now()) current = state.to;
  const { redial, connections } = active!;
  if (redial?.host === url.hostname && typeof current === "number") {
    if (connections.filter((c) => c.host === redial.host).length > redial.after) return redial.to;
  }
  return current;
}

/** Where a connection starts, or the pre-upgrade rejection. */
function resolveCursor(index: number, cursor: number) {
  const instance = active!.world.instances[index]!;
  const visible = active!.rows[index]!.filter((row) => row.arrival <= now());
  const next = visible.length ? visible.at(-1)!.seq + 1 : instance.seqBase;
  const oldest = now() - (instance.retention ?? 36 * 60 * MIN);
  const floor = visible.find((row) => row.witnessed >= oldest)?.seq ?? next;
  if (cursor < 1e15) {
    if (cursor === next) return { from: next };
    if (cursor > next) return { from: next, info: "FutureCursor" };
    if (cursor < floor) return { tooOld: `cursor ${cursor} below lookback floor ${floor}` };
    return { from: cursor };
  }
  const at = cursor - BASE;
  if (at > now() + instance.skew) return { from: next };
  const from = visible.find((row) => row.witnessed >= at)?.seq ?? next;
  // NoticeBeforeArchive: nothing says what an archive held before its start.
  if (instance.firstOp && visible.length && at <= visible[0]!.witnessed) return { from, info: "OutdatedCursor" };
  return from < floor ? { from: floor, info: "OutdatedCursor" } : { from, since: at };
}

export async function simFetch(input: URL | string, init?: RequestInit): Promise<Response> {
  if (active!.dialMs) await sleep(active!.dialMs, init?.signal ?? undefined);
  const url = new URL(String(input));
  const target = resolveHost(url);
  // Like a runtime whose fetch has no timeout of its own.
  if (target === "hangs") return new Promise<Response>(() => {});
  if (target === "refused") throw new TypeError("fetch failed");
  if (target === "unavailable") {
    return Response.json({ error: "ServiceUnavailable", message: "service not ready" }, { status: 503 });
  }
  if (target === "closes" || target === "mute") return new Response("Upgrade Required", { status: 426 });
  const start = resolveCursor(target, Number(url.searchParams.get("cursor")));
  return start.tooOld
    ? Response.json({ error: "CursorTooOld", message: start.tooOld }, { status: 400 })
    : new Response("Upgrade Required", { status: 426 });
}

/** Wait on the simulated clock. */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

/** Run `work` to its end, moving the clock to the next timer whenever nothing
 * else is left to do. */
async function drive(work: Promise<unknown>): Promise<void> {
  let settled = false;
  void work.finally(() => { settled = true; });
  while (!settled) {
    // Drain microtasks (including all continuations of a delivered packet)
    // before stepping to the next timer. Database work can span several turns.
    await new Promise((resolve) => setImmediate(resolve));
    if (settled || active!.pending > 0) continue;
    vi.advanceTimersToNextTimer();
  }
  await work;
}

const IDLE_TIMEOUT_MS = 60_000;

/** Stands in for `websocketTransport` of the installed client. */
export function simTransport(options: { onConnect?: () => void } = {}) {
  return {
    async *stream(getUrl: () => string, signal: AbortSignal) {
      const run = active!;
      const url = new URL(getUrl());
      const cursor = Number(url.searchParams.get("cursor"));
      const target = resolveHost(url);
      const index = typeof target === "number" ? target : null;
      run.connections.push({ host: url.hostname, at: now(), cursor, instance: index });
      if (run.dialMs) await sleep(run.dialMs, signal);
      // Opens the socket and never sends anything, not even history.
      if (target === "mute") options.onConnect?.();
      if (target === "mute" || target === "hangs") {
        await sleep(24 * 60 * 60_000, signal);
        return;
      }
      // A normal close: the client ends the stream without an error.
      if (target === "closes") return;
      if (index === null) throw new Error("connection refused");
      const start = resolveCursor(index, cursor);
      if (start.tooOld) throw new Error("Unexpected server response: 400");
      options.onConnect?.();
      if (start.info) {
        yield JSON.stringify({ $type: "message", payload: { $type: `${NSID}#info`, name: start.info } });
      }
      const collections = url.searchParams.getAll("collections");
      const kinds = url.searchParams.getAll("kinds");
      const rows = run.rows[index]!;
      let next = rows.findIndex((row) => row.seq >= start.from!);
      if (next < 0) next = rows.length;
      let quietMs = 0;
      try {
        while (!signal.aborted) {
          if (resolveHost(url) !== index) throw new Error("connection reset");
          const row = rows[next];
          if (row && row.arrival <= now()) {
            next++;
            if (start.since !== undefined && row.witnessed < start.since) continue;
            if (kinds.length && !kinds.includes(row.op.kind)) continue;
            if (row.op.kind === "commit" && collections.length && !collections.includes(row.op.collection!)) continue;
            quietMs = 0;
            run.delivered.set(`${url.hostname}|${row.seq}`, index);
            yield frame(run.world.instances[index]!, row);
            // Delivery takes time, so replay competes with the drain deadline.
            if (run.deliveryMs) await sleep(run.deliveryMs, signal);
            else if (run.random() < 0.05) await sleep(20, signal);
            continue;
          }
          if (quietMs >= IDLE_TIMEOUT_MS) {
            throw new Error("WebSocket idle timeout elapsed with no message");
          }
          const change = run.world.hosts[url.hostname]!.find((state) => state.from > now());
          const wake = Math.min(row?.arrival ?? Infinity, change?.from ?? Infinity);
          const waitMs = Math.min(IDLE_TIMEOUT_MS - quietMs, Math.ceil((wake - now()) / S) * 1_000);
          await sleep(waitMs, signal);
          quietMs += waitMs;
        }
      } finally {
        // The client settles its iteration only once the socket has closed.
        if (run.slowClose) await sleep(5_000);
      }
    },
  };
}

// ------------------------------------------------------------------ the driver

const quiet = { log() {}, warn() {}, error() {} };

export function failoverConfig(hosts: string[], rsvp = true) {
  return resolveConfig({
    namespace: "com.example",
    profiles: [],
    logger: quiet,
    jetstreams: hosts.map((host) => `https://${host}`),
    orderedSource: { source: "jetstream", epoch: "sim" },
    moderation: { moderators: [MODERATOR], reports: false },
    collections: {
      event: {
        collection: EVENT_NSID,
        ...(rsvp ? { relations: { rsvps: { collection: "rsvp" } } } : {}),
      },
      ...(rsvp
        ? {
            rsvp: {
              collection: RSVP_NSID,
              references: { event: { collection: "event", field: "subject.uri" } },
            },
          }
        : {}),
    },
  });
}

export interface Scenario {
  world: World;
  /** Configured `jetstreams`, in order. */
  pool: string[];
  mode: "scheduled" | "persistent";
  /** End of the run. The world must be healthy long enough before it. */
  until: number;
  /** Cron period. */
  every?: number;
  budget?: { maxDrainMs?: number; maxCandidates?: number; maxAccountUpdates?: number; maxSerializedBytes?: number };
  batchSize?: number;
  /** Fail the n-th transaction, before it runs or after it committed. */
  faults?: Array<{ at: number; kind: "before" | "after" }>;
  /** Times two ticks overlap (scheduled) or the process restarts (persistent). */
  overlaps?: number[];
  /** Do not require convergence; the caller asserts the outcome itself. */
  partial?: boolean;
  /** Services take five seconds to complete a closing handshake. */
  slowClose?: boolean;
  /** From the n-th connection to this host on, its name stands for another
   * instance: a change between the search for a service and its use. */
  redial?: { host: string; after: number; to: number };
  /** Simulated time for each HTTP preflight and each socket open. */
  dialMs?: number;
  /** The database rejects every write transaction in these windows. */
  writesDown?: Array<{ from: number; to: number }>;
  /** RSVP admission requires an already known actor. */
  dependentRsvp?: boolean;
  /** From then on runs are configured without the rsvp collection. */
  dropRsvpAt?: number;
  /** Where the saved starting time lies before the history. */
  startEarlier?: number;
  /** Start with an empty database instead of a saved starting time. */
  fresh?: boolean;
  /** Time each delivered event takes. */
  deliveryMs?: number;
  seed?: number;
}

export interface Durable {
  time_us: number;
  service: string;
  epoch: string | null;
  position: string | null;
}

export interface Outcome {
  violations: string[];
  errors: string[];
  warnings: string[];
  /** Every distinct durable checkpoint in commit order. */
  checkpoints: Durable[];
  /** Durable service after each change. */
  services: string[];
  /** Simulated time of each of those changes. */
  serviceTimes: number[];
  connections: Running["connections"];
  db: Database;
  /** Why the run could not reach the end, when no service could be verified any
   * more. The violations of the end state (F, N) are then the consequence. */
  stopped: string | null;
}

interface ProofRow {
  service: string;
  time_us: number;
  witnessed_seq: number | null;
  witnessed_us: number | null;
  saved_at: number | null;
  failing_since: number | null;
  namespace: string | null;
}

async function readDurable(db: Database): Promise<Durable | null> {
  return db
    .prepare(
      `SELECT c.time_us,
        (SELECT value FROM _contrail_meta WHERE key = 'jetstream_v2_service') AS service,
        (SELECT epoch FROM source_position WHERE id = 1) AS epoch,
        (SELECT cursor FROM source_position WHERE id = 1) AS position
       FROM cursor c WHERE c.id = 1`,
    )
    .first<Durable>();
}

/** Last operation per key among `ops`, in the order given. */
function latest(ops: Op[], kind: Op["kind"], key: (op: Op) => string): Map<string, Op> {
  const last = new Map<string, Op>();
  for (const op of ops) {
    if (op.kind !== kind) continue;
    const prior = last.get(key(op));
    if (!prior || prior.at < op.at) last.set(key(op), op);
  }
  return last;
}

/** The checkpoint never runs ahead of data: every operation its instance holds
 * at or below the durable seq is stored, or something newer is. */
async function checkCheckpoint(db: Database, run: Running, durable: Durable, out: string[]) {
  if (durable.time_us >= 1e15) return;
  const host = new URL(durable.service).hostname;
  const index = run.delivered.get(`${host}|${durable.time_us}`);
  if (index === undefined) {
    out.push(`C0 cursor ${durable.time_us} was never delivered by ${host}`);
    return;
  }
  const covered = run.rows[index]!.filter((row) => row.seq <= durable.time_us).map((row) => row.op);
  const versions = new Map(
    (await db.prepare("SELECT uri, source_revision FROM record_versions").all<{ uri: string; source_revision: string }>())
      .results.map((row) => [row.uri, row.source_revision]),
  );
  const accounts = new Map((await db.prepare("SELECT did, active, cursor, epoch, inactive_us FROM account_state").all<{
    did: string; active: number; cursor: number; epoch: string; inactive_us: number | null;
  }>()).results.map((row) => [row.did, row]));
  for (const [did, op] of latest(covered, "account", (event) => event.did)) {
    const state = accounts.get(did);
    const seq = run.rows[index]!.find((row) => row.op === op)!.seq;
    if (!state || (state.epoch === durable.epoch && state.cursor < seq &&
      !(op.active && !state.active && Number(state.inactive_us) >= BASE + op.at + (op.originSkew ?? 0)))) {
      out.push(`C3 ${host} cursor=${durable.time_us} missing account event for ${did} at ${seq}`);
    }
  }
  for (const [uri, op] of latest(covered, "commit", uriOf)) {
    if (op.collection === "app.bsky.actor.profile") continue;
    const held = versions.get(uri);
    if (held === undefined || held < revOf(op)) {
      out.push(`C1 ${host} cursor=${durable.time_us} but ${uri} is at ${held ?? "<none>"}, missing op at ${op.at / S}s`);
    }
  }
}

/** Judged by what the services really send at the end, not by what Contrail says.
 * Null when the current one still has the saved position, or another one could be
 * verified: then there is no excuse for not having reached the end. */
async function whyStopped(db: Database, run: Running, scenario: Scenario): Promise<string | null> {
  const saved = await db
    .prepare(`SELECT witnessed_seq, witnessed_us, anchors,
      (SELECT value FROM _contrail_meta WHERE key = 'jetstream_v2_service') AS service FROM cursor WHERE id = 1`)
    .first<{ witnessed_seq: number; witnessed_us: number; anchors: string; service: string }>();
  if (!saved?.anchors) return null;
  const lastUs = Number(saved.witnessed_us) - BASE;
  const anchors = JSON.parse(saved.anchors) as Array<{ did: string; collection: string; rkey: string; rev: string; witnessedUs: number }>;
  const reasons: string[] = [];
  for (const host of scenario.pool) {
    const target = run.world.hosts[host]!.at(-1)!.to;
    if (typeof target !== "number") {
      reasons.push("down");
      continue;
    }
    const instance = run.world.instances[target]!;
    const rows = run.rows[target]!;
    const stamped = (row?: Row) => row !== undefined && !instance.noWitnessedAt && instance.witnessedAtOf?.[row.seq] === undefined;
    if (
      saved.service === `https://${host}` &&
      rows.some((row) => row.seq === Number(saved.witnessed_seq) && row.witnessed === lastUs && stamped(row))
    ) {
      return null;
    }
    const from = (us: number) => rows.findIndex((row) => row.witnessed >= us);
    let reason = "no saved commit with a witnessedAt";
    for (const { witnessedUs, ...anchor } of anchors) {
      const row = rows.find(({ op }) =>
        op.kind === "commit" && op.did === anchor.did && op.collection === anchor.collection && op.rkey === anchor.rkey && revOf(op) === anchor.rev);
      if (!stamped(row)) continue;
      const offset = row!.witnessed - (witnessedUs - BASE);
      const next = from(lastUs + offset);
      if (!stamped(rows[next])) reason = "no witnessedAt right after the saved position";
      else if (!rows.slice(next).some((later) => stamped(later) &&
        (later.witnessed - offset > lastUs || (later.witnessed - offset === lastUs &&
          later.seq > row!.seq && later.op.kind === "commit" && later.op.did === anchor.did &&
          revOf(later.op) === anchor.rev)))) reason = "no stamped event after the saved position";
      else if (!stamped(rows[from(row!.witnessed - 70 * S)])) reason = "no witnessedAt where the read up to the shared commit starts";
      else return null;
    }
    reasons.push(reason);
  }
  return [...new Set(reasons)].sort().join("; ");
}

async function checkFinal(db: Database, world: World, config: ReturnType<typeof failoverConfig>, lostHandles: Set<string>, out: string[]) {
  const all = async <T>(sql: string) => (await db.prepare(sql).all<T>()).results;
  for (let pass = 0; pass < 20; pass++) await runModerationCycle(db, config, Date.now() + 10_000);

  const last = latest(world.ops.filter((op) => op.collection !== "app.bsky.actor.profile"), "commit", uriOf);
  const live = new Map([...last].filter(([, op]) => op.op !== "delete"));
  const accounts = latest(world.ops, "account", (op) => op.did);
  const hidden = new Set<string>();
  for (const [did, op] of accounts) if (!op.active) hidden.add(did);
  for (const op of live.values()) if (op.collection === ACTION) hidden.add(String(op.record!.subject));

  const rows = [
    ...(await all<any>("SELECT uri, did, record, count_rsvp FROM records_event ORDER BY uri")),
    ...(await all<any>("SELECT uri, did, record FROM records_rsvp ORDER BY uri")),
  ];
  const parse = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value) as any;
  const wantUris = [...live].filter(([, op]) => op.collection !== ACTION).map(([uri]) => uri).sort();
  const haveUris = rows.map((row) => row.uri).sort();
  if (JSON.stringify(wantUris) !== JSON.stringify(haveUris)) {
    const missing = wantUris.filter((uri) => !haveUris.includes(uri));
    const extra = haveUris.filter((uri) => !wantUris.includes(uri));
    out.push(`F1 records missing=${JSON.stringify(missing)} extra=${JSON.stringify(extra)}`);
  }
  for (const row of rows) {
    const op = live.get(row.uri);
    if (op && parse(row.record).n !== op.record!.n) out.push(`F2 ${row.uri} is not at its last revision`);
  }
  for (const [did, op] of accounts) {
    const state = await db.prepare("SELECT active FROM account_state WHERE did = ?").bind(did).first<{ active: number }>();
    if (!state || Boolean(Number(state.active)) !== op.active) {
      out.push(`F3 account ${did} active=${state?.active} expected ${op.active}`);
    }
  }
  const have = new Set((await all<{ subject: string }>("SELECT DISTINCT subject FROM moderation_hidden")).map((r) => r.subject));
  if (JSON.stringify([...have].sort()) !== JSON.stringify([...hidden].sort())) {
    out.push(`F4 hidden ${JSON.stringify([...have].sort())} expected ${JSON.stringify([...hidden].sort())}`);
  }
  for (const [did, op] of latest(world.ops, "identity", (o) => o.did)) {
    if (lostHandles.has(did)) continue;
    const row = await db.prepare("SELECT handle FROM identities WHERE did = ?").bind(did).first<{ handle: string }>();
    if (row?.handle !== op.handle) out.push(`F5 handle of ${did} is ${row?.handle}, expected ${op.handle}`);
  }
  for (const row of rows) {
    if (row.count_rsvp === undefined) continue;
    const want = rows.filter((child) =>
      parse(child.record).subject?.uri === row.uri && !hidden.has(child.did) && !hidden.has(child.uri)).length;
    if (Number(row.count_rsvp ?? 0) !== want) out.push(`N1 ${row.uri} count_rsvp=${row.count_rsvp} expected ${want}`);
  }
}

export async function runScenario(scenario: Scenario, inner: Database = createTestDb()): Promise<Outcome> {
  const { world } = scenario;
  const logged = { ...quiet, warn: (...parts: unknown[]) => { outcome.warnings.push(parts.join(" ")); }, error: (...parts: unknown[]) => { outcome.errors.push(parts.join(" ")); } };
  const config = { ...failoverConfig(scenario.pool), logger: logged };
  if (scenario.dependentRsvp) config.collections.rsvp!.discover = false;
  const random = rng(scenario.seed ?? 1);
  const run: Running = {
    world,
    rows: world.instances.map((instance) => rowsOf(world, instance)),
    delivered: new Map(),
    connections: [],
    pending: 0,
    deliveryMs: scenario.deliveryMs,
    slowClose: scenario.slowClose,
    redial: scenario.redial,
    dialMs: scenario.dialMs,
    random,
  };
  const outcome: Outcome = {
    violations: [], errors: [], warnings: [], checkpoints: [], services: [], serviceTimes: [], connections: run.connections, db: inner, stopped: null,
  };

  let armed = false;
  let batches = 0;
  let previous: Durable | null = null;
  const seenEpochs = new Map<string, number>();
  // Latest origin time of a deactivation that readers have seen, per actor.
  const takenDown = new Map<string, number>();
  const visible = new Map<string, boolean>();
  const checkAccounts = async () => {
    const { results } = await inner
      .prepare(
        `SELECT did, active, origin_us, inactive_us,
           (SELECT COUNT(*) FROM moderation_hidden h WHERE h.subject = account_state.did AND h.kind = 'account') AS hides
         FROM account_state`,
      )
      .all<{ did: string; active: number; origin_us: number; inactive_us: number; hides: number }>();
    for (const row of results) {
      const known = takenDown.get(row.did) ?? -1;
      const mark = Math.max(known, Number(row.inactive_us ?? -1));
      const active = Boolean(Number(row.active));
      // An older activation of an actor that is visible anyway changes nothing.
      // A takedown and an activation within one transaction do count.
      const shown = active && (visible.get(row.did) === false || mark > known);
      takenDown.set(row.did, mark);
      visible.set(row.did, active);
      if (shown && Number(row.origin_us) <= mark) outcome.violations.push(`A1 ${row.did} is shown again by an activation older than its takedown`);
      if (Boolean(Number(row.active)) === Number(row.hides) > 0) outcome.violations.push(`A2 ${row.did} active=${row.active} but hides=${row.hides}`);
    }
  };
  const observe = async () => {
    const durable = await readDurable(inner);
    if (!durable || JSON.stringify(durable) === JSON.stringify(previous)) return;
    outcome.checkpoints.push(durable);
    if (previous && previous.time_us < 1e15) {
      if (durable.time_us >= 1e15) outcome.violations.push("C2 a seq cursor went back to a timestamp");
      if (durable.service === previous.service && durable.epoch === previous.epoch && durable.time_us < previous.time_us) {
        outcome.violations.push(`C2 cursor moved back from ${previous.time_us} to ${durable.time_us}`);
      }
      if (durable.service !== previous.service && durable.epoch === previous.epoch) {
        outcome.violations.push("P1 the service changed but the served epoch did not");
      }
    }
    if (durable.service && outcome.services.at(-1) !== durable.service) {
      outcome.services.push(durable.service);
      outcome.serviceTimes.push(now());
    }
    if (durable.epoch !== null && durable.time_us < 1e15) {
      // Within one epoch clients may compare positions, so they only go up.
      const highest = seenEpochs.get(durable.epoch) ?? -1;
      if (Number(durable.position) < highest) outcome.violations.push(`P2 position moved back within epoch ${durable.epoch}`);
      seenEpochs.set(durable.epoch, Number(durable.position));
      if (Number(durable.position) !== durable.time_us) outcome.violations.push("P3 served position differs from the cursor");
    }
    previous = durable;
    await checkCheckpoint(inner, run, durable, outcome.violations);
  };
  const readProof = () =>
    inner.prepare(`SELECT time_us, witnessed_seq, witnessed_us, saved_at, failing_since, namespace,
      (SELECT value FROM _contrail_meta WHERE key = 'jetstream_v2_service') AS service FROM cursor WHERE id = 1`).first<ProofRow>();
  const checkProof = (before: ProofRow | null, after: ProofRow | null) => {
    if (!after || after.witnessed_seq === null || Number(after.time_us) >= 1e15) return;
    const [number, proof] = [Number(after.time_us), Number(after.witnessed_seq)];
    if (before?.namespace === after.namespace && before.service === after.service &&
      Number(before.time_us) === number && Number(before.witnessed_seq) === proof &&
      before.witnessed_us === after.witnessed_us) return;
    if (proof > number) outcome.violations.push(`W1 the proof ${proof} is after the saved number ${number}`);
    const host = new URL(after.service).hostname;
    const index = run.delivered.get(`${host}|${number}`);
    const sent = index !== undefined && !world.instances[index]!.noWitnessedAt &&
      world.instances[index]!.witnessedAtOf?.[proof] === undefined &&
      run.delivered.get(`${host}|${proof}`) === index &&
      run.rows[index]!.some((row) => row.seq === proof && BASE + row.witnessed === Number(after.witnessed_us));
    if (!sent) outcome.violations.push(`W2 ${host} did not send ${proof} with the saved witnessed time`);
    if (
      scenario.pool.length > 1 && before?.namespace === after.namespace && Number(before.witnessed_seq ?? -1) === proof &&
      (before.saved_at !== after.saved_at || before.failing_since !== after.failing_since)
    ) {
      outcome.violations.push(`W3 saving ${number} past the proof ${proof} counted as progress`);
    }
  };
  const tracked = async <T>(work: () => Promise<T>): Promise<T> => {
    run.pending++;
    try {
      return await work();
    } finally {
      run.pending--;
    }
  };
  // Model one serial writer. Include observations in its turn, including on
  // asynchronous PGlite. Competing ticks still read and prepare concurrently.
  let writing = Promise.resolve();
  function write<T>(work: () => Promise<T>) {
    const result = writing.then(work);
    writing = result.then(() => {}, () => {});
    return result;
  }
  const originals = new WeakMap<object, Statement>();
  // Handles are written best effort in their own batches: one that fails loses
  // them, with one service as with several. Nothing else may.
  const lostHandles = new Set<string>();
  const handleOf = new WeakMap<object, string>();
  const wrap = (statement: Statement, sql: string): Statement => {
    const wrapped: Statement = {
      bind: (...values: any[]) => {
        const bound = wrap(statement.bind(...values), sql);
        if (sql.startsWith("UPDATE identities SET handle")) handleOf.set(originals.get(bound)!, values[3]);
        return bound;
      },
      run: () => tracked(() => write(() => statement.run())),
      all: <T,>() => tracked(() => statement.all<T>()),
      first: <T,>() => tracked(() => statement.first<T>()),
    };
    originals.set(wrapped, statement);
    return wrapped;
  };
  const db: Database = {
    dialect: inner.dialect,
    prepare: (sql) => wrap(inner.prepare(sql), sql),
    batch: (statements) => tracked(() => write(() => commit(statements.map((statement) => originals.get(statement)!)))),
  };
  async function commit(statements: Statement[]) {
      const fault = armed ? scenario.faults?.find((f) => f.at === batches) : undefined;
      if (armed) batches++;
      const down = armed && scenario.writesDown?.some((w) => now() >= w.from && now() < w.to);
      const failsBefore = down || fault?.kind === "before";
      for (const statement of statements) {
        const did = handleOf.get(statement);
        if (did !== undefined) lostHandles[failsBefore ? "add" : "delete"](did);
      }
      if (failsBefore) throw new Error("injected: failed before commit");
      const before = await readProof();
      const result = await inner.batch(statements);
      const after = await readProof();
      checkProof(before, after);
      await observe();
      await checkAccounts();
      if (fault) throw new Error("injected: connection lost after commit");
      return result;
  }

  vi.useFakeTimers({
    now: BASE / 1000,
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  active = run;
  try {
    await initSchema(inner, config);
    if (!scenario.fresh) await saveCursor(inner, BASE - (scenario.startEarlier ?? 0), config.orderedSource);
    for (const did of new Set(world.ops.filter((op) => op.collection !== "app.bsky.actor.profile").map((op) => op.did))) {
      await inner
        .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, 'initial', NULL, ?)")
        .bind(did, Date.now())
        .run();
    }
    armed = true;
    const failed = (error: unknown) => {
      outcome.errors.push(`${Math.round(now() / S)}s ${error instanceof Error ? `${error.name}: ${error.message}` : error}`);
    };
    const narrowed = { ...failoverConfig(scenario.pool, false), logger: logged };
    const current = () => (now() >= (scenario.dropRsvpAt ?? Infinity) ? narrowed : config);
    if (scenario.mode === "scheduled") {
      const every = scenario.every ?? MIN;
      const tick = () =>
        runIngestCycle(db, current(), { maxDrainMs: 25_000, ...scenario.budget }).catch(failed);
      await drive((async () => {
        for (let at = every; at < scenario.until; at += every) {
          if (now() < at) await sleep((at - now()) / 1000);
          const overlapping = scenario.overlaps?.some((time) => time >= at && time < at + every);
          await Promise.all([tick(), ...(overlapping ? [sleep(700).then(tick)] : [])]);
        }
      })());
    } else {
      const logger = { ...logged, error: (...parts: unknown[]) => failed(parts.join(" ")) };
      const ends = [...(scenario.overlaps ?? []).filter((time) => time < scenario.until), scenario.until].sort((a, b) => a - b);
      for (const end of ends) {
        if (now() >= end) continue;
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), (end - now()) / 1000);
        await drive(
          runPersistent(db, current(), {
            signal: stop.signal,
            batchSize: scenario.batchSize ?? 5,
            flushIntervalMs: 5_000,
            logger,
          }).catch(failed),
        );
        clearTimeout(timer);
      }
    }
    armed = false;
    await observe();
    if (!scenario.partial) {
      const unfinished: string[] = [];
      await checkFinal(inner, world, config, lostHandles, unfinished);
      if (unfinished.length) outcome.stopped = await whyStopped(inner, run, scenario);
      outcome.violations.push(...unfinished);
    }
  } catch (error) {
    outcome.violations.push(`X1 ${error instanceof Error ? error.stack : error}`);
  } finally {
    active = null;
    vi.useRealTimers();
  }
  return outcome;
}

// ------------------------------------------------------------------ generators

/** A steady history: every actor keeps one event for good, so account events
 * always concern a known actor, then a mix of everything. */
export function history(seed: number, length: number, spacing: number): Op[] {
  const r = rng(seed);
  const int = (n: number) => Math.floor(r() * n);
  const dids = ["did:plc:a", "did:plc:b", "did:plc:c", "did:plc:d"];
  const ops: Op[] = dids.map((did, n) => ({
    at: (n + 1) * S, kind: "commit", did, collection: EVENT_NSID, rkey: "keep", op: "create",
    record: { $type: EVENT_NSID, name: "keep", n: -1 - n },
  }));
  const live = new Set<string>();
  const activeNow = new Map(dids.map((did) => [did, true]));
  for (let n = 0; n < length; n++) {
    const at = 10 * S + Math.round((n + r() * 0.9) * spacing);
    const did = dids[int(dids.length)]!;
    const roll = r();
    if (roll < 0.12) {
      ops.push({ at, kind: "identity", did, handle: `h${n}.test` });
    } else if (roll < 0.22) {
      activeNow.set(did, !activeNow.get(did));
      ops.push({ at, kind: "account", did, active: activeNow.get(did) });
    } else {
      const collection = roll < 0.32 ? ACTION : roll < 0.6 ? EVENT_NSID : RSVP_NSID;
      const author = collection === ACTION ? MODERATOR : did;
      const rkey = `k${int(5)}`;
      const uri = `at://${author}/${collection}/${rkey}`;
      const op = live.has(uri) ? (r() < 0.45 ? "delete" : "update") : r() < 0.1 ? "delete" : "create";
      if (op === "delete") live.delete(uri);
      else live.add(uri);
      const subject = `at://${dids[int(dids.length)]}/${EVENT_NSID}/${r() < 0.4 ? "keep" : `k${int(5)}`}`;
      ops.push({
        at, kind: "commit", did: author, collection, rkey, op,
        ...(op === "delete" ? {} : {
          record:
            collection === EVENT_NSID ? { $type: EVENT_NSID, name: `event ${n}`, n }
            : collection === RSVP_NSID ? { $type: RSVP_NSID, subject: { uri: subject }, n }
            : { $type: ACTION, subject, action: "!hide", createdAt: iso(at) },
        }),
      });
    }
  }
  return ops;
}

/** A random incident with the pool `east`, `west` and sometimes `north`. */
export function generateScenario(seed: number, mode: Scenario["mode"]): Scenario {
  const r = rng(seed * 7919 + (mode === "scheduled" ? 1 : 2));
  const int = (n: number) => Math.floor(r() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const spacing = pick([2 * S, 6 * S, 20 * S, 90 * S]);
  const length = Math.min(240, Math.floor((50 * MIN) / spacing));
  const instance = (): Instance => ({
    // Namespaces overlap: some far apart, some interleaved with each other.
    seqBase: pick([1, 90, 100, 5_000, 25_304_000_000]),
    seqStep: pick([1, 1, 3, 10]),
    skew: int(4 * S) - 2 * S,
    delay: 50_000 + int(3 * S),
  });
  const instances = [instance(), instance(), instance(), instance()];
  const hosts: World["hosts"] = {
    east: [{ from: 0, to: 0 }],
    west: [{ from: 0, to: 1 }],
    north: [{ from: 0, to: 2 }],
  };
  const incident = (host: string, own: number, from: number, to: number) => {
    const kind = pick(["refused", "unavailable", "stall", "repoint", "quiet"] as const);
    if (kind === "quiet") return;
    if (kind === "stall") (instances[own]!.stalls ??= []).push({ from, to });
    else {
      hosts[host]!.push(
        { from, to: kind === "repoint" ? 3 : kind },
        ...(kind === "repoint" && r() < 0.5 ? [] : [{ from: to, to: own }]),
      );
    }
  };
  const first = (4 + int(10)) * MIN;
  const firstEnd = first + (1 + int(25)) * MIN;
  incident("east", 0, first, firstEnd);
  // Later trouble elsewhere, so services are also returned to.
  if (r() < 0.6) incident("west", 1, firstEnd + int(5) * MIN, firstEnd + (6 + int(12)) * MIN);
  if (r() < 0.2) instances[2]!.noWitnessedAt = true;
  // The network never goes quiet for good. A stall is only recognized by later
  // events, so without them the last minute before it would stay missing.
  const ops = history(seed, length, spacing);
  for (let at = ops.at(-1)!.at + 40 * S, n = 0; at < 110 * MIN; at += 70 * S, n++) {
    ops.push({ at, kind: "identity", did: "did:plc:a", handle: `later${n}.test` });
  }
  // Drawn in this order so that a seed keeps its incident.
  const pool = r() < 0.5 ? ["east", "west"] : ["east", "west", "north"];
  const every = pick([MIN, MIN, 2 * MIN]);
  const maxCandidates = pick([4, 10, 250]);
  return {
    world: { ops, instances, hosts },
    pool,
    mode,
    // Four records every two minutes need longer to get through the history.
    until: (maxCandidates === 4 && every > MIN ? 220 : 120) * MIN,
    every,
    budget: { maxCandidates, maxAccountUpdates: pick([5, 500]) },
    batchSize: pick([1, 5, 50]),
    faults: Array.from({ length: int(4) }, () => ({ at: int(60), kind: pick(["before", "after"] as const) })),
    overlaps: Array.from({ length: int(4) }, () => int(90) * MIN),
    seed,
  };
}

/** The same incidents made harder: actors in a different order on each instance,
 * clocks minutes apart, small drains, and a host name that changes its instance
 * while a move is under way. */
export function generateHardScenario(seed: number, mode: Scenario["mode"]): Scenario {
  const scenario = generateScenario(seed, mode);
  const r = rng(seed * 104_729 + (mode === "scheduled" ? 1 : 2));
  const int = (n: number) => Math.floor(r() * n);
  for (const instance of scenario.world.instances) {
    instance.jitter = 1 + int(25 * S);
    instance.skew = int(8 * MIN) - 4 * MIN;
    if (r() < 0.3) instance.delay += int(3 * MIN);
  }
  if (r() < 0.5) {
    scenario.redial = { host: r() < 0.7 ? "west" : "east", after: 1 + int(8), to: 3 };
  }
  scenario.budget = { ...scenario.budget, maxDrainMs: [2_000, 5_000, 25_000][int(3)]! };
  scenario.dialMs = int(40);
  // A start by time depends on the clock of the first service, also without moves.
  scenario.startEarlier = 5 * MIN;
  scenario.until = Math.max(scenario.until, 180 * MIN);
  return scenario;
}

/** The same incidents on a first service, and an instance its name may be repointed
 * to, that send stretches of events without a `witnessedAt`. Some end where no
 * service can be verified any more, see `Outcome.stopped`. */
export function generateGapScenario(seed: number, mode: Scenario["mode"]): Scenario {
  const scenario = generateScenario(seed, mode);
  const r = rng(seed * 15_485_863 + (mode === "scheduled" ? 1 : 2));
  const int = (n: number) => Math.floor(r() * n);
  const { instances, ops } = scenario.world;
  for (const instance of [instances[0]!, instances[3]!]) {
    instance.witnessedAtOf = {};
    for (let gaps = 1 + int(3); gaps > 0; gaps--) {
      const first = 1 + int(ops.length);
      for (let n = first + int(300); n >= first; n--) instance.witnessedAtOf[instance.seqBase + n * instance.seqStep] = null;
    }
  }
  if (mode === "persistent") scenario.deliveryMs = [0, 200, 300][int(3)]!;
  scenario.until = Math.max(scenario.until, 180 * MIN);
  return scenario;
}
