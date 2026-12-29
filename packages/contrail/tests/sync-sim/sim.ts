/**
 * Deterministic synchronization correctness simulator.
 *
 * Test harness only. It generates a synthetic repository history (creates,
 * updates, deletes, re-creates), delivers it to real Contrail ingestion through
 * the supported entry points (`runPersistent` with a custom subscription, and
 * `ingestRecords`) with duplicates, replays, reordering, disconnects, restarts
 * and database transaction failures, and compares durable state against a
 * small independent reference.
 *
 * Protocol guarantees the reference relies on, and nothing more:
 *  - one repository's commits carry strictly increasing revisions;
 *  - a live connection resumed from cursor C delivers every event with
 *    seq > C in seq order (at least once), possibly preceded by older events;
 *  - out-of-band deliveries may arrive in any order and any number of times.
 *
 * So the expected final state of a URI is simply its last operation in
 * repository order, whatever the delivery schedule was.
 */
import {
  createIngestEvent,
  getLastCursor,
  ingestRecords,
  initSchema,
  queryRecords,
  resolveConfig,
  runPersistent,
} from "../../src/index";
import type {
  Database,
  ResolvedContrailConfig,
  Statement,
} from "../../src/index";
import { vi } from "vitest";
import { backfillUser } from "../../src/index";
import { createTestDb, TEST_POSTGRES } from "../helpers";

// ---------------------------------------------------------------- trace types

export const EVENT_NSID = "community.lexicon.calendar.event";
export const RSVP_NSID = "community.lexicon.calendar.rsvp";

export interface HistoryOp {
  seq: number;
  kind: "commit" | "identity";
  did: string;
  time_us: number;
  collection?: string;
  rkey?: string;
  op?: "create" | "update" | "delete";
  rev?: string;
  cid?: string;
  record?: Record<string, unknown>;
}

export type FaultKind = "before" | "after";

export interface SessionStep {
  t: "session";
  /** New events (seq > durable cursor) delivered before the connection ends. */
  deliver: number;
  /** Already checkpointed events re-delivered first (overlap replay). */
  replay: number;
  /** Deliver every n-th event twice in a row. 0 disables. */
  dupEvery: number;
  end: "close" | "error";
  batchSize: number;
  /** Reconnect inside the same process instead of restarting it. */
  keepProcess: boolean;
  /** Fail the n-th `db.batch` of this connection. */
  faults: Array<{ at: number; kind: FaultKind }>;
}

export interface OobStep {
  t: "oob";
  /** History seqs delivered straight to `ingestRecords`, in this order. */
  seqs: number[];
  fault: FaultKind | null;
}

/** A PDS backfill of one repository collection through `backfillUser`, with a
 * fake `listRecords` client. The simulated clock is set to the moment the
 * response arrives, which is the time backfill stamps the page with. */
export interface SnapshotStep {
  t: "snapshot";
  did: string;
  collection: string;
  /** How many operations the PDS is ahead of the furthest one delivered. */
  ahead: number;
  /** Operations the listing is behind live ingestion by when it commits (the
   * PDS read it, live ingestion then applied newer operations, and only then
   * did the page transaction run). 0 for a listing live has not overtaken. */
  stale: number;
  /** Operations committed on the PDS between its read of the listing and the
   * arrival of the response. Live ingestion delivers them afterwards, in
   * order. Absent or 0: the response arrives before the next operation. */
  lag?: number;
  /** Records per `listRecords` page. Absent: one page. */
  pageSize?: number;
  fault: FaultKind | null;
}

export type Step = SessionStep | OobStep | SnapshotStep;

export interface Trace {
  version: 1;
  seed: number;
  history: HistoryOp[];
  steps: Step[];
  /** Batch size of the final clean catch-up connection. */
  drainBatch: number;
}

/** Deliberate local faults, injected in the database wrapper only. */
export type Mutant =
  | "lost-delete"
  | "stale-counts"
  | "torn-checkpoint"
  | "stale-search";

export interface Coverage {
  [key: string]: number;
}

export interface SimResult {
  ok: boolean;
  violations: string[];
  coverage: Coverage;
}

// ------------------------------------------------------------------ generator

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const S32 = "234567abcdefghijklmnopqrstuvwxyz";
function tid(n: number): string {
  let out = "";
  for (let i = 0; i < 13; i++) {
    out = S32[n % 32] + out;
    n = Math.floor(n / 32);
  }
  return out;
}

function fakeCid(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x1b873593;
  for (let i = 0; i < text.length; i++) {
    h1 = Math.imul(h1 ^ text.charCodeAt(i), 16777619);
    h2 = Math.imul(h2 + text.charCodeAt(i), 0x85ebca6b) ^ (h2 >>> 13);
  }
  return `bafysim${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
}

const WORDS = ["alpha", "bravo", "cedar", "delta", "ember", "fjord"];
const MODES = ["online", "inperson", "hybrid"];
const STATUSES = ["going", "interested", "notgoing"].map(
  (s) => `${RSVP_NSID}#${s}`,
);
const BASE_US = 1_700_000_000_000_000;

export interface GenOptions {
  /** Upper bound on history length. */
  size?: number;
  /** Generate backfill pages that commit after live ingestion overtook them
   * (repros/stale-backfill-page-*). Default true. */
  staleSnapshots?: boolean;
  /** Generate backfill responses that arrive after later operations were
   * committed on the PDS (repros/arrival-stamp-*). Default true. */
  arrivalLag?: boolean;
}

export function generateTrace(seed: number, options: GenOptions = {}): Trace {
  const r = rng(seed);
  const int = (n: number) => Math.floor(r() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const size = options.size ?? 60;
  const length = 8 + int(Math.max(1, size - 8));
  const dids = Array.from({ length: 2 + int(3) }, (_, i) => `did:plc:sim${i}`);
  const eventKeys = Array.from({ length: 2 + int(4) }, (_, i) => `ev${i}`);
  const rsvpKeys = Array.from({ length: 2 + int(5) }, (_, i) => `rs${i}`);
  const eventUris = dids.flatMap((did) =>
    eventKeys.map((k) => `at://${did}/${EVENT_NSID}/${k}`),
  );

  const live = new Set<string>();
  const revs = new Map<string, number>();
  const history: HistoryOp[] = [];
  for (let i = 0; i < length; i++) {
    const seq = (i + 1) * 10;
    const time_us = BASE_US + seq * 1000;
    const did = pick(dids);
    if (r() < 0.06) {
      history.push({ seq, kind: "identity", did, time_us });
      continue;
    }
    const isEvent = r() < 0.4;
    const collection = isEvent ? EVENT_NSID : RSVP_NSID;
    const rkey = pick(isEvent ? eventKeys : rsvpKeys);
    const uri = `at://${did}/${collection}/${rkey}`;
    const rev = (revs.get(did) ?? 0) + 1 + int(3);
    revs.set(did, rev);
    const exists = live.has(uri);
    // Mostly well-formed histories, with a few protocol-legal oddities: a
    // delete of a record this index never saw, an update without a create.
    const roll = r();
    const op: HistoryOp["op"] = exists
      ? roll < 0.4
        ? "delete"
        : "update"
      : roll < 0.08
        ? "delete"
        : roll < 0.16
          ? "update"
          : "create";
    if (op === "delete") {
      live.delete(uri);
      history.push({ seq, kind: "commit", did, time_us, collection, rkey, op, rev: tid(rev) });
      continue;
    }
    live.add(uri);
    const record: Record<string, unknown> = isEvent
      ? {
          $type: EVENT_NSID,
          name: `${pick(WORDS)} ${pick(WORDS)}`,
          mode: pick(MODES),
          startsAt: new Date(Date.UTC(2026, int(12), 1 + int(27), int(24))).toISOString(),
        }
      : {
          $type: RSVP_NSID,
          subject: { uri: pick(eventUris) },
          status: pick(STATUSES),
        };
    if (r() < 0.3) {
      // Application time, sometimes in the future (must clamp to source time).
      record.createdAt = new Date((time_us + (int(3) - 1) * 3_600_000_000) / 1000).toISOString();
    }
    history.push({
      seq, kind: "commit", did, time_us, collection, rkey, op,
      rev: tid(rev), record, cid: fakeCid(JSON.stringify(record)),
    });
  }

  const steps: Step[] = [];
  const stepCount = 1 + int(7);
  for (let i = 0; i < stepCount; i++) {
    if (r() < 0.2) {
      steps.push({
        t: "snapshot",
        did: pick(dids),
        collection: pick([EVENT_NSID, RSVP_NSID]),
        ahead: int(6),
        stale: options.staleSnapshots !== false && r() < 0.5 ? 1 + int(6) : 0,
        fault: r() < 0.2 ? pick(["before", "after"] as const) : null,
      });
      // Derived without drawing, so seeds keep producing the same schedules.
      const added = steps[steps.length - 1] as SnapshotStep;
      added.pageSize = [1, 2, 100][(added.ahead + i) % 3]!;
      if (options.arrivalLag !== false && r() < 0.6) added.lag = 1 + int(4);
      continue;
    }
    if (r() < 0.3) {
      const count = 1 + int(Math.min(12, history.length));
      const seqs = Array.from({ length: count }, () => pick(history).seq);
      steps.push({ t: "oob", seqs, fault: r() < 0.2 ? pick(["before", "after"] as const) : null });
      continue;
    }
    const faults: SessionStep["faults"] = [];
    const faultCount = r() < 0.45 ? 1 + int(2) : 0;
    for (let f = 0; f < faultCount; f++) {
      faults.push({ at: int(5), kind: pick(["before", "after"] as const) });
    }
    steps.push({
      t: "session",
      deliver: 1 + int(Math.max(2, Math.ceil(length / 2))),
      replay: r() < 0.4 ? 1 + int(8) : 0,
      dupEvery: r() < 0.3 ? 1 + int(4) : 0,
      end: r() < 0.5 ? "close" : "error",
      batchSize: pick([1, 2, 3, 5, 8, 50]),
      keepProcess: r() < 0.4,
      faults,
    });
  }
  return { version: 1, seed, history, steps, drainBatch: pick([1, 3, 7, 50]) };
}

// ------------------------------------------------------------------ reference

const uriOf = (op: HistoryOp) => `at://${op.did}/${op.collection}/${op.rkey}`;

/** Record/application time: `createdAt` when valid and not in the future of
 * the source observation, else the source observation time. */
function expectedTimeUs(op: HistoryOp, observedUs = op.time_us): number {
  const raw = op.record?.createdAt;
  if (typeof raw !== "string") return observedUs;
  const us = Date.parse(raw) * 1000;
  return Number.isFinite(us) && us > 0 && us <= observedUs ? us : observedUs;
}

/** Last operation per URI in repository order. */
function lastOps(history: HistoryOp[], upToSeq = Infinity): Map<string, HistoryOp> {
  const last = new Map<string, HistoryOp>();
  for (const op of history) {
    if (op.kind !== "commit" || op.seq > upToSeq) continue;
    last.set(uriOf(op), op);
  }
  return last;
}

interface Row {
  uri: string;
  did: string;
  rkey: string;
  cid: string | null;
  record: string | null;
  time_us: number;
  [count: string]: unknown;
}

interface VersionRow {
  uri: string;
  operation: string;
  cid: string | null;
  source_revision: string | null;
  source_cursor: string | null;
  source_time_us: number;
}

interface Snapshot {
  events: Row[];
  rsvps: Row[];
  versions: VersionRow[];
  cursor: number | null;
}

async function snapshot(db: Database): Promise<Snapshot> {
  const all = async <T>(sql: string) => (await db.prepare(sql).all<T>()).results ?? [];
  return {
    events: await all<Row>(
      "SELECT uri, did, rkey, cid, record, time_us, count_rsvp, count_rsvp_going, count_rsvp_interested, count_rsvp_notgoing FROM records_event ORDER BY uri",
    ),
    rsvps: await all<Row>(
      "SELECT uri, did, rkey, cid, record, time_us FROM records_rsvp ORDER BY uri",
    ),
    versions: await all<VersionRow>(
      "SELECT uri, operation, cid, source_revision, source_cursor, source_time_us FROM record_versions ORDER BY uri",
    ),
    cursor: await getLastCursor(db),
  };
}

const parse = (row: Row): any =>
  typeof row.record === "string" ? JSON.parse(row.record) : row.record;

/** Key-order independent JSON (PostgreSQL JSONB does not keep key order). */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}

/** Invariants that must hold at every quiescent point, mid-run included. */
function checkConsistency(trace: Trace, snap: Snapshot, served: Served, out: string[]): void {
  const resolve = versionResolver(trace, served);
  const rows = new Map([...snap.events, ...snap.rsvps].map((row) => [row.uri, row]));
  const versions = new Map(snap.versions.map((v) => [v.uri, v]));

  // V1: every stored version is a real repository operation (no invention).
  // V2: the visible row agrees with its version (no orphan or missing row).
  for (const version of snap.versions) {
    const op = resolve(version);
    if (!op) {
      out.push(`V1 version of ${version.uri} rev=${version.source_revision} is not in the repository history`);
      continue;
    }
    if (version.source_revision !== null && op.op !== version.operation) {
      out.push(`V1 version of ${version.uri} has operation ${version.operation}, source said ${op.op}`);
    }
    const row = rows.get(version.uri);
    if (op.op === "delete") {
      if (row) out.push(`V2 deleted ${version.uri} still has a visible row`);
      continue;
    }
    if (!row) {
      out.push(`V2 live ${version.uri} (rev ${op.rev}) has no visible row`);
      continue;
    }
    if (row.cid !== op.cid || version.cid !== op.cid) {
      out.push(`V2 ${version.uri} cid row=${row.cid} version=${version.cid} expected=${op.cid}`);
    }
    if (canonical(parse(row)) !== canonical(op.record)) {
      out.push(`V2 ${version.uri} stored record differs from rev ${op.rev}`);
    }
    // A listed record's time is clamped to the arrival of its response.
    const observedUs =
      version.source_revision !== null
        ? Number(version.source_time_us)
        : served.get(`${version.uri}\0${Number(version.source_time_us)}`)!.arrivedUs;
    const wantTime = expectedTimeUs(op, observedUs);
    if (Number(row.time_us) !== wantTime) {
      out.push(`V2 ${version.uri} time_us=${row.time_us} expected=${wantTime}`);
    }
    const [, , did, , rkey] = version.uri.split("/");
    if (row.did !== did || row.rkey !== rkey) {
      out.push(`V2 ${version.uri} row did/rkey ${row.did}/${row.rkey}`);
    }
  }
  for (const uri of rows.keys()) {
    if (!versions.has(uri)) out.push(`V2 visible row ${uri} has no version`);
  }

  // C1: the checkpoint never runs ahead of data. Everything at or below the
  // durable cursor is reflected (or already superseded by something newer).
  if (snap.cursor !== null) {
    for (const [uri, op] of lastOps(trace.history, snap.cursor)) {
      const version = versions.get(uri);
      const held = version ? resolve(version) : undefined;
      if (!held || held.seq < op.seq) {
        out.push(
          `C1 cursor=${snap.cursor} but ${uri} is at rev ${held?.rev ?? "<none>"}, ` +
            `older than checkpointed seq ${op.seq} rev ${op.rev} (${op.op})`,
        );
      }
    }
  }

  // N1: relation counts equal a recount of the visible children.
  for (const event of snap.events) {
    const want = { count_rsvp: 0, count_rsvp_going: 0, count_rsvp_interested: 0, count_rsvp_notgoing: 0 };
    for (const rsvp of snap.rsvps) {
      const record = parse(rsvp);
      if (record?.subject?.uri !== event.uri) continue;
      want.count_rsvp++;
      const group = String(record.status ?? "").split("#")[1];
      const key = `count_rsvp_${group}` as keyof typeof want;
      if (key in want) want[key]++;
    }
    for (const [key, value] of Object.entries(want)) {
      if (Number(event[key] ?? 0) !== value) {
        out.push(`N1 ${event.uri} ${key}=${event[key]} expected=${value}`);
      }
    }
  }
}

/** What the PDS listings actually contained: `uri\0stamp` to the operation a
 * served record came from and when the response arrived. Recorded by the fake
 * PDS, not read from Contrail. */
export type Served = Map<string, { op: HistoryOp; arrivedUs: number }>;

/** Map a stored version back to the repository operation it observed: by
 * revision for live commits, by listing for a PDS page. */
function versionResolver(trace: Trace, served: Served): (version: VersionRow) => HistoryOp | undefined {
  const byRev = new Map<string, HistoryOp>();
  for (const op of trace.history) {
    if (op.kind === "commit") byRev.set(`${uriOf(op)}\0${op.rev}`, op);
  }
  return (version) =>
    version.source_revision !== null
      ? byRev.get(`${version.uri}\0${version.source_revision}`)
      : served.get(`${version.uri}\0${Number(version.source_time_us)}`)?.op;
}

/** Final convergence: durable state equals the repositories' own state. */
function checkFinal(trace: Trace, snap: Snapshot, served: Served, out: string[]): void {
  const last = lastOps(trace.history);
  const resolve = versionResolver(trace, served);
  const versions = new Map(snap.versions.map((v) => [v.uri, v]));
  for (const [uri, op] of last) {
    const version = versions.get(uri);
    if (!version) {
      out.push(`F1 ${uri} has no version, expected ${op.op} rev ${op.rev}`);
    } else if (resolve(version)?.seq !== op.seq) {
      out.push(`F1 ${uri} ended at rev ${resolve(version)?.rev ?? version.source_revision} (${version.operation}), expected ${op.op} rev ${op.rev}`);
    } else if (version.source_revision !== null && version.source_cursor !== String(op.seq)) {
      out.push(`F1 ${uri} version cursor ${version.source_cursor}, expected ${op.seq}`);
    }
  }
  for (const uri of versions.keys()) {
    if (!last.has(uri)) out.push(`F1 unexpected version for ${uri}`);
  }
  const wantLive = [...last].filter(([, op]) => op.op !== "delete").map(([uri]) => uri).sort();
  const haveLive = [...snap.events, ...snap.rsvps].map((row) => row.uri).sort();
  if (JSON.stringify(wantLive) !== JSON.stringify(haveLive)) {
    out.push(`F2 live rows ${JSON.stringify(haveLive)} expected ${JSON.stringify(wantLive)}`);
  }
  const maxSeq = trace.history.reduce((max, op) => Math.max(max, op.seq), 0);
  if ((snap.cursor ?? 0) !== maxSeq) {
    out.push(`F3 final cursor ${snap.cursor}, expected ${maxSeq}`);
  }
}

/** Read paths: listing, equality index, range index and full-text search. */
async function checkIndexes(
  db: Database,
  config: ResolvedContrailConfig,
  trace: Trace,
  out: string[],
): Promise<void> {
  const liveEvents = [...lastOps(trace.history)]
    .filter(([, op]) => op.op !== "delete" && op.collection === EVENT_NSID);
  const list = async (options: Record<string, unknown>) => {
    const uris: string[] = [];
    let cursor: string | undefined;
    let previous = Infinity;
    do {
      const page = await queryRecords(db, config, { collection: "event", limit: 7, cursor, ...options });
      for (const record of page.records) {
        uris.push(record.uri);
        if (!options.search && Number(record.time_us) > previous) out.push(`Q0 listing not ordered by time at ${record.uri}`);
        previous = Number(record.time_us);
      }
      cursor = page.cursor;
    } while (cursor && uris.length < 10_000);
    return uris.sort();
  };
  const expect = async (label: string, options: Record<string, unknown>, keep: (record: any) => boolean) => {
    const want = liveEvents.filter(([, op]) => keep(op.record)).map(([uri]) => uri).sort();
    const have = await list(options);
    if (JSON.stringify(want) !== JSON.stringify(have)) {
      out.push(`${label} returned ${JSON.stringify(have)} expected ${JSON.stringify(want)}`);
    }
  };
  await expect("Q1 listing", {}, () => true);
  for (const mode of MODES) {
    await expect(`Q2 filter mode=${mode}`, { filters: { mode } }, (record) => record.mode === mode);
  }
  const min = "2026-06-15T00:00:00.000Z";
  await expect("Q3 range startsAt", { rangeFilters: { startsAt: { min } } }, (record) => record.startsAt >= min);
  for (const word of WORDS) {
    await expect(`Q4 search ${word}`, { search: word }, (record) => String(record.name).split(" ").includes(word));
  }
  if (!TEST_POSTGRES) {
    const row = await db.prepare("SELECT COUNT(*) AS n FROM fts_event_rows").first<{ n: number }>();
    if (Number(row?.n) !== liveEvents.length) {
      out.push(`Q5 search index holds ${row?.n} rows for ${liveEvents.length} live events`);
    }
  }
}

// --------------------------------------------------------------------- driver

const quiet = { log() {}, warn() {}, error() {} };

export const SIM_CONFIG: ResolvedContrailConfig = resolveConfig({
  namespace: "com.example",
  logger: quiet,
  collections: {
    event: {
      collection: EVENT_NSID,
      queryable: { mode: {}, name: {}, startsAt: { type: "range" } },
      searchable: ["name"],
      relations: {
        rsvps: {
          collection: "rsvp",
          groupBy: "status",
          groups: {
            interested: `${RSVP_NSID}#interested`,
            going: `${RSVP_NSID}#going`,
            notgoing: `${RSVP_NSID}#notgoing`,
          },
        },
      },
    },
    rsvp: {
      collection: RSVP_NSID,
      references: { event: { collection: "event", field: "subject.uri" } },
    },
  },
});

class InjectedFault extends Error {}

interface FaultyDb extends Database {
  /** Arm faults for the next `db.batch` calls, counted from zero. */
  arm(faults: Array<{ at: number; kind: FaultKind }>): void;
  disarm(): void;
}

/** Database wrapper that fails chosen transactions, either before they run
 * (rolled back) or after they commit (ambiguous commit: the caller sees an
 * error for a write that is durable). Mutants live here too. */
function faultyDatabase(inner: Database, coverage: Coverage, mutant?: Mutant): FaultyDb {
  const sqlOf = new WeakMap<object, string>();
  const wrap = (statement: Statement, sql: string): Statement => {
    sqlOf.set(statement, sql);
    const bind = statement.bind.bind(statement);
    statement.bind = (...values: any[]) => wrap(bind(...values), sql);
    return statement;
  };
  let armed = new Map<number, FaultKind>();
  let calls = 0;
  const dropped: Record<string, RegExp> = {
    "lost-delete": /^DELETE FROM records_rsvp/,
    "stale-counts": /^UPDATE records_event SET count_/,
    "stale-search": /^DELETE FROM fts_event/,
  };
  return {
    dialect: inner.dialect,
    prepare: (sql) => wrap(inner.prepare(sql), sql.trim()),
    ...(inner.readBatch ? { readBatch: inner.readBatch.bind(inner) } : {}),
    arm(faults) {
      armed = new Map(faults.map((fault) => [fault.at, fault.kind]));
      calls = 0;
    },
    disarm() {
      armed = new Map();
    },
    async batch(statements) {
      const fault = armed.get(calls++);
      const drop = mutant ? dropped[mutant] : undefined;
      if (drop) statements = statements.filter((s) => !drop.test(sqlOf.get(s) ?? ""));
      if (fault === "before") {
        coverage.faultBefore = (coverage.faultBefore ?? 0) + 1;
        if (mutant === "torn-checkpoint") {
          // Non-atomic checkpoint: the cursor survives its rolled-back data.
          const cursor = statements.filter((s) => /^INSERT INTO cursor/.test(sqlOf.get(s) ?? ""));
          if (cursor.length) await inner.batch(cursor);
        }
        throw new InjectedFault("injected: transaction failed before commit");
      }
      const result = await inner.batch(statements);
      if (fault === "after") {
        coverage.faultAfter = (coverage.faultAfter ?? 0) + 1;
        throw new InjectedFault("injected: connection lost after commit");
      }
      return result;
    },
  };
}

function toLiveEvent(op: HistoryOp): any {
  if (op.kind === "identity") {
    return { kind: "identity", did: op.did, time_us: op.time_us, seq: op.seq, identity: { handle: `${op.did.slice(8)}.test` } };
  }
  return {
    kind: "commit",
    did: op.did,
    time_us: op.time_us,
    seq: op.seq,
    commit: {
      rev: op.rev,
      operation: op.op,
      collection: op.collection,
      rkey: op.rkey,
      ...(op.op === "delete" ? {} : { record: op.record, cid: op.cid }),
    },
  };
}

function toIngestEvent(op: HistoryOp) {
  return createIngestEvent({
    did: op.did,
    collection: op.collection!,
    rkey: op.rkey!,
    operation: op.op!,
    cid: op.op === "delete" ? null : op.cid,
    value: op.record,
    timeUs: op.op === "delete" ? op.time_us : expectedTimeUs(op),
    source: { id: "jetstream", time_us: op.time_us, revision: op.rev, cursor: String(op.seq) },
  });
}

export interface RunOptions {
  mutant?: Mutant;
  /** Database to run against. Defaults to a fresh test database. */
  db?: Database;
}

/** Run one trace against a fresh database and report every violation. */
export async function runTrace(trace: Trace, options: RunOptions = {}): Promise<SimResult> {
  const coverage: Coverage = {};
  const bump = (key: string, by = 1) => {
    coverage[key] = (coverage[key] ?? 0) + by;
  };
  const violations: string[] = [];
  const config = SIM_CONFIG;
  const db = faultyDatabase(options.db ?? createTestDb(), coverage, options.mutant);
  const history = [...trace.history].sort((a, b) => a.seq - b.seq);
  const bySeq = new Map(history.map((op) => [op.seq, op]));

  const seen = new Set<string>();
  const liveNow = new Set<string>();
  for (const op of history) {
    bump(op.kind === "identity" ? "identity" : `op_${op.op}`);
    if (op.kind !== "commit") continue;
    const uri = uriOf(op);
    if (op.op !== "delete" && seen.has(uri) && !liveNow.has(uri)) bump("recreateAfterDelete");
    if (op.op === "delete" && !seen.has(uri)) bump("deleteUnseen");
    if (op.collection === RSVP_NSID && op.op !== "delete" && !liveNow.has((op.record as any).subject.uri)) {
      bump("childWithoutParent");
    }
    seen.add(uri);
    if (op.op === "delete") liveNow.delete(uri);
    else liveNow.add(uri);
  }

  // Furthest operation handed to Contrail so far. A PDS is never behind it.
  let furthest = 0;
  const handed = (ops: HistoryOp[]) => {
    for (const op of ops) furthest = Math.max(furthest, op.seq);
  };

  // Simulated wall clock (only `Date` is faked). It follows the furthest
  // operation handed over, so nothing is ever stamped before data it has seen.
  let nowMs = BASE_US / 1000;
  const clock = (ms: number) => {
    nowMs = Math.max(nowMs, ms);
    vi.setSystemTime(nowMs);
  };
  const afterOp = (op: HistoryOp) => op.time_us / 1000 + 5;
  vi.useFakeTimers({ toFake: ["Date"] });
  clock(nowMs);

  const served: Served = new Map();
  let lastCursor = -1;
  const quiescent = async (label: string) => {
    const snap = await snapshot(db);
    const found: string[] = [];
    checkConsistency(trace, snap, served, found);
    if ((snap.cursor ?? -1) < lastCursor) {
      found.push(`C2 cursor moved backwards from ${lastCursor} to ${snap.cursor}`);
    }
    lastCursor = snap.cursor ?? -1;
    for (const violation of found) violations.push(`[${label}] ${violation}`);
    return snap;
  };

  const subscription = (step: SessionStep, cursor: number | null, stop: AbortController | null) => {
    const from = cursor ?? 0;
    const older = history.filter((op) => op.seq <= from).slice(-step.replay || history.length);
    const newer = history.filter((op) => op.seq > from).slice(0, step.deliver);
    const queue: HistoryOp[] = [];
    [...(step.replay > 0 ? older : []), ...newer].forEach((op, index) => {
      queue.push(op);
      if (step.dupEvery > 0 && index % step.dupEvery === 0) {
        queue.push(op);
        bump("duplicate");
      }
    });
    if (step.replay > 0) bump("replayed", older.length);
    bump("delivered", newer.length);
    db.arm(step.faults);
    handed(queue);
    let index = 0;
    return {
      cursor: from,
      [Symbol.asyncIterator]() {
        return {
          next: async (): Promise<IteratorResult<any>> => {
            if (index < queue.length) {
              // Each event is received just after it happened.
              clock(afterOp(queue[index]!));
              return { value: toLiveEvent(queue[index++]!), done: false };
            }
            stop?.abort();
            if (step.end === "error") {
              bump("disconnectError");
              throw new Error("simulated connection reset");
            }
            bump("disconnectClose");
            return { value: undefined, done: true };
          },
          return: async () => ({ value: undefined, done: true as const }),
        };
      },
    };
  };

  /** One process lifetime: consecutive `keepProcess` sessions reconnect
   * in-process, the last one ends with an abort (shutdown or crash). The
   * process has one batch size, the first session's. */
  const live = async (steps: SessionStep[]) => {
    const stop = new AbortController();
    let next = 0;
    bump("process");
    await runPersistent(db, config, {
      signal: stop.signal,
      logger: quiet,
      batchSize: steps[0]!.batchSize,
      flushIntervalMs: 1_000_000_000,
      createSubscription: (cursor) => {
        const step = steps[next++];
        if (!step) {
          stop.abort();
          return subscription({ ...steps[0]!, deliver: 0, replay: 0, faults: [] }, cursor, stop);
        }
        if (next > 1) bump("reconnect");
        return subscription(step, cursor, next === steps.length ? stop : null);
      },
    });
    db.disarm();
  };

  try {
    await initSchema(db, config);
    const steps = trace.steps;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      if (step.t === "snapshot") {
        const position = history.filter((op) => op.seq <= furthest).length - 1;
        const at = step.stale > 0
          ? position - step.stale
          : Math.min(history.length - 1, position + step.ahead);
        if (at < 0) continue;
        // The PDS reads the listing just after operation `at`. The response
        // arrives later: never before what live ingestion already applied, and
        // after `lag` further operations when the response is slow.
        const arrival = step.stale > 0 ? position : Math.min(history.length - 1, at + (step.lag ?? 0));
        const listingAt = (index: number) =>
          [...lastOps(history, history[index]!.seq)]
            .filter(([, op]) => op.op !== "delete" && op.did === step.did && op.collection === step.collection)
            .map(([uri, op]) => ({ uri, cid: op.cid, value: op.record, rkey: op.rkey!, op }))
            .sort((a, b) => (a.rkey < b.rkey ? -1 : 1));
        const size = step.pageSize ?? 100;
        let fetches = 0;
        // Newest operation any page of this backfill was read after.
        let readUpTo = at;
        const client = {
          get: async (_nsid: string, request: { params: { cursor?: string } }) => {
            // Each page is its own request. The first is read just after
            // operation `at`. A later page is requested once the previous
            // response has arrived, and a PDS never answers from a state older
            // than the request: it has every operation made before the send.
            if (fetches > 0) {
              const sentMs = Date.now();
              readUpTo = Math.max(arrival, history.filter((op) => op.time_us / 1000 <= sentMs).length - 1);
            }
            const listing = listingAt(readUpTo);
            fetches++;
            const rest = listing.filter((record) => !request.params.cursor || record.rkey > request.params.cursor);
            const records = rest.slice(0, size);
            bump("snapshotRecords", records.length);
            // Backfill stamps a page with the time its request was sent.
            const sentUs = Date.now() * 1000;
            clock(afterOp(history[Math.max(arrival, readUpTo)]!));
            for (const record of records) {
              served.set(`${record.uri}\0${sentUs}`, { op: record.op, arrivedUs: Date.now() * 1000 });
            }
            return {
              ok: true,
              status: 200,
              data: {
                records: records.map(({ uri, cid, value }) => ({ uri, cid, value })),
                ...(rest.length > size ? { cursor: records[records.length - 1]!.rkey } : {}),
              },
            };
          },
        };
        if (step.stale === 0) handed(history.slice(0, at + 1));
        if (step.fault) db.arm([{ at: 0, kind: step.fault }]);
        // The request leaves just before the PDS reads, between operation `at`
        // and the next one. For a stale page that is earlier than the live
        // deliveries already simulated, so the wall clock steps back for the
        // send; `clock` moves it forward again on arrival.
        vi.setSystemTime(Math.max(BASE_US / 1000, afterOp(history[at]!) + 1));
        await backfillUser(db, step.did, step.collection, Infinity, config, { client: client as any, maxRetries: 0 });
        db.disarm();
        clock(afterOp(history[arrival]!));
        // Backfill records its own failures instead of throwing them.
        const status = await db
          .prepare("SELECT last_error FROM backfills WHERE did = ? AND collection = ?")
          .bind(step.did, step.collection)
          .first<{ last_error: string | null }>();
        if (status?.last_error && !status.last_error.includes("injected:")) {
          violations.push(`[step ${i} snapshot] X1 backfill failed: ${status.last_error}`);
        }
        // Later pages showed Contrail the PDS state they were read from.
        if (fetches > 1) handed(history.slice(0, readUpTo + 1));
        if (fetches === 0) bump("snapshotAlreadyComplete");
        else bump(step.stale > 0 ? "snapshotStale" : arrival > at ? "snapshotLagged" : "snapshot");
        if (fetches > 1) bump("snapshotMultiPage");
        await quiescent(`step ${i} snapshot`);
        continue;
      }
      if (step.t === "oob") {
        const ops = step.seqs.map((seq) => bySeq.get(seq)).filter((op) => op?.kind === "commit") as HistoryOp[];
        bump("oobBatch");
        bump("oobEvents", ops.length);
        handed(ops);
        // Received now, so no earlier than the newest of them happened.
        for (const op of ops) clock(afterOp(op));
        if (step.fault) db.arm([{ at: 0, kind: step.fault }]);
        try {
          if (ops.length) await ingestRecords(db, ops.map(toIngestEvent), config);
        } catch (error) {
          if (!(error instanceof InjectedFault)) throw error;
        }
        db.disarm();
        await quiescent(`step ${i} oob`);
        continue;
      }
      const group = [step];
      while (group[group.length - 1]!.keepProcess && steps[i + 1]?.t === "session") {
        group.push(steps[++i] as SessionStep);
      }
      await live(group);
      await quiescent(`step ${i} session`);
    }

    // Drain: one clean connection from the durable cursor to the end.
    await live([{ t: "session", deliver: Infinity, replay: 0, dupEvery: 0, end: "close", batchSize: trace.drainBatch ?? 7, keepProcess: false, faults: [] }]);
    const drained = await quiescent("drain");
    checkFinal(trace, drained, served, violations);
    await checkIndexes(db, config, trace, violations);

    // Idempotence: the whole history again, newest first, changes nothing.
    const commits = history.filter((op) => op.kind === "commit").reverse();
    if (commits.length) await ingestRecords(db, commits.map(toIngestEvent), config);
    const replayed = await quiescent("full replay");
    if (canonical(replayed) !== canonical(drained)) {
      violations.push("I1 replaying the full history in reverse changed durable state");
    }
    const diagnostics = await db
      .prepare("SELECT total FROM ingest_diagnostics WHERE category = 'superseded'")
      .first<{ total: number }>();
    bump("superseded", Number(diagnostics?.total ?? 0));
    bump("tombstones", replayed.versions.filter((v) => v.operation === "delete").length);
  } catch (error) {
    violations.push(`X1 unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : error}`);
  } finally {
    vi.useRealTimers();
  }
  return { ok: violations.length === 0, violations, coverage };
}

// ------------------------------------------------------------------ shrinking

/** Delta-debug a failing trace: drop steps, drop history, then simplify what
 * is left, keeping only changes that still fail. Deterministic. */
export async function shrink(
  trace: Trace,
  fails: (candidate: Trace) => Promise<boolean>,
  budget = 600,
): Promise<{ trace: Trace; runs: number }> {
  let best = trace;
  let runs = 0;
  const attempt = async (candidate: Trace) => {
    if (runs >= budget) return false;
    runs++;
    if (!(await fails(candidate))) return false;
    best = candidate;
    return true;
  };
  const reduceList = async <T>(get: (t: Trace) => T[], set: (t: Trace, list: T[]) => Trace) => {
    for (let chunk = Math.ceil(get(best).length / 2); chunk >= 1; chunk = Math.floor(chunk / 2)) {
      for (let start = 0; start < get(best).length; ) {
        const list = get(best);
        const candidate = set(best, [...list.slice(0, start), ...list.slice(start + chunk)]);
        if (!(await attempt(candidate))) start += chunk;
      }
      if (chunk === 1) break;
    }
  };
  let progress = true;
  while (progress && runs < budget) {
    const before = JSON.stringify(best);
    await reduceList((t) => t.steps, (t, steps) => ({ ...t, steps }));
    await reduceList((t) => t.history, (t, history) => ({ ...t, history }));
    for (let i = 0; i < best.steps.length; i++) {
      const step = best.steps[i]!;
      const variants: Step[] =
        step.t === "snapshot"
          ? [
              { ...step, fault: null },
              { ...step, ahead: 0 },
              { ...step, pageSize: 100 },
              ...(step.stale > 1 ? [{ ...step, stale: step.stale - 1 }] : []),
              ...((step.lag ?? 0) > 1 ? [{ ...step, lag: step.lag! - 1 }] : []),
            ]
          : step.t === "oob"
          ? [
              { ...step, fault: null },
              ...step.seqs.map((_, at) => ({ ...step, seqs: step.seqs.filter((__, j) => j !== at) })),
            ]
          : [
              { ...step, faults: [] },
              ...step.faults.map((_, at) => ({ ...step, faults: step.faults.filter((__, j) => j !== at) })),
              { ...step, replay: 0 },
              { ...step, dupEvery: 0 },
              { ...step, keepProcess: false },
              { ...step, end: "close" },
              { ...step, batchSize: 50 },
              { ...step, batchSize: 1 },
              // Preserve adjacent failures across the flush and its retry
              // while moving both to the end of a shorter history.
              ...(step.faults.length > 1 ? [{ ...step, batchSize: 50, deliver: 1,
                faults: step.faults.map(fault => ({ ...fault, at: fault.at - Math.min(...step.faults.map(f => f.at)) + 1 })) }] : []),
              // An earlier failing transaction needs fewer operations before it.
              ...(step.faults.some((fault) => fault.at > 0)
                ? [{ ...step, faults: step.faults.map((fault) => ({ ...fault, at: Math.max(0, fault.at - 1) })) }]
                : []),
              { ...step, deliver: Math.max(1, Math.floor(step.deliver / 2)) },
            ];
      for (const variant of variants) {
        if (JSON.stringify(variant) === JSON.stringify(best.steps[i])) continue;
        await attempt({ ...best, steps: best.steps.map((s, j) => (j === i ? variant : s)) });
      }
    }
    if (best.drainBatch !== 1) await attempt({ ...best, drainBatch: 1 });
    progress = JSON.stringify(best) !== before;
  }
  return { trace: best, runs };
}

/** The invariant code of a violation line: `[step 3 oob] V2 ...` is `V2`. */
export function violationCode(violation: string): string {
  return violation.replace(/^\[[^\]]*\] /, "").split(/[ :]/)[0]!;
}

export function mergeCoverage(into: Coverage, from: Coverage): void {
  for (const [key, value] of Object.entries(from)) into[key] = (into[key] ?? 0) + value;
}
