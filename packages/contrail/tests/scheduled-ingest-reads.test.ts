import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A scheduled cycle has no fixed number of records. It reads at most 2,000
// candidates or 4 MiB at a time, saves them in batches of 50, and reads again
// from the saved position while the read before was cut for its size. Time is
// its only limit. These tests run whole cycles against a source that counts
// its connections, and look at what the database holds.
//
// Time is simulated where a test says so: only the clock moves. Database state
// and the numbers of calls are real, on a local database.

const source = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown> & { seq: number }>,
  /** The cursor every connection asked for. */
  connections: [] as number[],
  /** Throw instead of sending, from this connection on (1 is the first). */
  failFrom: null as number | null,
  /** Events a connection sends before it waits for the end of its read. */
  liveAfter: null as number | null,
  /** Clock time one sent event takes. */
  eventMs: 0,
}));

vi.mock("../src/core/jetstream-live", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/jetstream-live")>();
  class MockJetstreamSubscription {
    cursor: number;
    private readonly start: number;
    private readonly inclusive: boolean;
    private readonly signal?: AbortSignal;
    constructor(options: { cursor?: number; signal?: AbortSignal; verify?: unknown }) {
      this.start = options.cursor ?? 0;
      this.cursor = this.start;
      // A connection that has to prove where it starts sends that event again.
      this.inclusive = options.verify !== undefined;
      this.signal = options.signal;
      source.connections.push(this.start);
    }
    async *[Symbol.asyncIterator]() {
      if (source.failFrom !== null && source.connections.length >= source.failFrom) {
        throw new Error("socket dropped");
      }
      let sent = 0;
      for (const event of source.events) {
        if (this.inclusive ? event.seq < this.start : event.seq <= this.start) continue;
        if (source.liveAfter !== null && sent >= source.liveAfter) break;
        sent++;
        if (source.eventMs) vi.setSystemTime(Date.now() + source.eventMs);
        this.cursor = event.seq;
        yield event;
      }
      if (source.liveAfter === null) return;
      // The live edge: the socket stays open and nothing more arrives.
      await new Promise<void>((resolve) => this.signal?.addEventListener("abort", () => resolve()));
    }
  }
  return { ...actual, JetstreamLiveSubscription: MockJetstreamSubscription };
});

import {
  createIngestState,
  getLastCursor,
  initSchema,
  resolveConfig,
  type Database,
  type Statement,
} from "../src/index";
import { runIngestCycle } from "./scheduled-cycle";
import { __resetPdsCachesForTests } from "../src/core/client";
import { jetstreamCheckpointStatements } from "../src/core/live-ingest";
import { assertJetstreamServiceCompatibility } from "../src/core/db";
import { runIngestCycle as publicCycle } from "../src/index";
import type { TestCycle } from "./scheduled-cycle";
import { TEST_POSTGRES, createTestDb } from "./helpers";

const EVENT = "com.example.event";
const FOLLOW = "app.bsky.graph.follow";
const T0 = Date.parse("2026-12-25T00:00:00Z");
const LIMIT_ERROR = "Too many API requests by single worker invocation.";

function setup(
  options: { dependent?: boolean; feeds?: boolean; jetstreams?: string[]; directory?: { asked: number }; excludePds?: boolean } = {},
) {
  const lines: string[] = [];
  const push = (...values: unknown[]) => void lines.push(values.map(String).join(" "));
  const config = resolveConfig({
    namespace: "com.example",
    profiles: [],
    constellation: options.feeds ? { enabled: true } : false,
    orderedSource: { source: "jetstream", epoch: "reads" },
    collections: options.dependent || options.feeds
      ? { event: { collection: EVENT }, follow: { collection: FOLLOW, discover: false } }
      : { event: { collection: EVENT } },
    ...(options.feeds ? { feeds: { home: { targets: ["event"] } } } : {}),
    ...(options.jetstreams ? { jetstreams: options.jetstreams } : {}),
    ...(options.excludePds ? { excludeRepos: { pds: ["other.test"] } } : {}),
    // The fallback to the PLC directory uses the real `fetch`. Nothing here may
    // reach the network; the guard of the test setup would refuse it too.
    networkOverrides: {
      resolver: {
        resolve: async (did: `did:${string}:${string}`) => {
          if (!options.directory) throw new Error("no network in tests");
          // The directory, asked when the resolver has no answer.
          options.directory.asked++;
          await new Promise((resolve) => setImmediate(resolve));
          return {
            id: did,
            service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.test" }],
          };
        },
      },
    },
    logger: { log: push, warn: push, error: push },
  });
  const warnings = () => lines.filter((line) => line.startsWith("[ingest] ") && line.includes("ignored"));
  const summaries = () =>
    lines
      .filter((line) => line.startsWith("[ingest] cycle summary "))
      .map((line) => JSON.parse(line.slice("[ingest] cycle summary ".length)));
  return { config, lines, summaries, warnings };
}

const AUTHORS = 7;
const author = (n: number) => `did:plc:${String(n).padStart(24, "a")}`;

function commit(
  seq: number,
  extra: { did?: string; collection?: string; rkey?: string; operation?: "create" | "update" | "delete"; pad?: number; witnessed?: boolean } = {},
) {
  const rkey = extra.rkey ?? `r${seq}`;
  const collection = extra.collection ?? EVENT;
  const operation = extra.operation ?? "create";
  return {
    kind: "commit" as const,
    seq,
    time_us: seq,
    did: extra.did ?? author(seq % AUTHORS),
    ...(extra.witnessed ? { witnessed_us: 1_700_000_000_000_000 + seq } : {}),
    commit: {
      rev: String(seq).padStart(13, "0"),
      collection,
      operation,
      rkey,
      ...(operation === "delete"
        ? {}
        : {
            cid: `bafy-${rkey}-${seq}`,
            record: { $type: collection, value: seq, ...(extra.pad ? { pad: "x".repeat(extra.pad) } : {}) },
          }),
    },
  };
}
const account = (seq: number, did: string, active: boolean) => ({
  kind: "account" as const,
  seq,
  time_us: seq,
  did,
  account: { did, active, ...(active ? {} : { status: "deactivated" }) },
});
const identity = (seq: number, did: string, handle: string) => ({
  kind: "identity" as const,
  seq,
  time_us: seq,
  did,
  identity: { did, handle },
});
const backlog = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => commit(from + index));

/** The seven authors of `backlog` have a fresh identity: no lookups. And so
 * have `followers` of those Constellation names. */
async function knownAuthors(db: Database, followers = 0) {
  const dids = [
    ...Array.from({ length: AUTHORS }, (_, n) => author(n)),
    ...Array.from({ length: followers }, (_, n) => follower(n)),
  ];
  for (const [n, did] of dids.entries()) {
    await db
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at, attempted_at) VALUES (?, ?, ?, ?, ?)")
      .bind(did, `known${n}.test`, "https://pds.test", Date.now(), Date.now())
      .run();
  }
}

interface Pace {
  /** Clock time of one database call. */
  dbMs?: number;
  /** Database calls after which every further one fails. */
  dbLimit?: number;
  /** Reject the n-th transaction that stores records, before it runs. */
  failRecordBatch?: number;
}

/** Count every database call, let it take its time, or fail it. */
function metered(inner: Database, pace: Pace, tally: { db: number }): Database {
  const raw = new WeakMap<object, Statement>();
  const sqlOf = new WeakMap<object, string>();
  let recordBatches = 0;
  const call = () => {
    if (++tally.db > (pace.dbLimit ?? Infinity)) throw new Error(LIMIT_ERROR);
    if (pace.dbMs) vi.setSystemTime(Date.now() + pace.dbMs);
  };
  const wrap = (statement: Statement, sql: string): Statement => {
    const wrapped: Statement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      run: async () => (call(), statement.run()),
      all: async <T,>() => (call(), statement.all<T>()),
      first: async <T,>() => (call(), statement.first<T>()),
    };
    raw.set(wrapped, statement);
    sqlOf.set(wrapped, sql);
    return wrapped;
  };
  return {
    dialect: inner.dialect,
    prepare: (sql) => wrap(inner.prepare(sql), sql),
    async batch(statements) {
      if (
        statements.some((s) => /INTO records_/.test(sqlOf.get(s) ?? "")) &&
        ++recordBatches === pace.failRecordBatch
      ) {
        throw new Error("injected: failed before commit");
      }
      call();
      return inner.batch(statements.map((s) => raw.get(s)!));
    },
  };
}

const TID_CHARS = "234567abcdefghijklmnopqrstuvwxyz";
/** A valid record key for a follow, another for every number. */
const tid = (n: number) =>
  "3lmb45" + Array.from({ length: 5 }, (_, k) => TID_CHARS[Math.floor(n / 32 ** (4 - k)) % 32]).join("") + "22";
const follower = (n: number) => author(800_000 + n);

/** The resolver, answering after `fetchMs` on the clock. Requests that are open
 * at the same time overlap. With `unresolved` it has no answer, so the
 * directory is asked. Constellation answers with one full page of followers,
 * each follow with its own key. */
function resolver(fetchMs = 0, options: { unresolved?: boolean } = {}) {
  const seen = { fetches: 0, constellation: 0 };
  vi.stubGlobal("fetch", async (input: unknown) => {
    seen.fetches++;
    const due = Date.now() + fetchMs;
    await new Promise((resolve) => setImmediate(resolve));
    if (fetchMs) vi.setSystemTime(Math.max(Date.now(), due));
    const params = new URL(String(input)).searchParams;
    const did = params.get("identifier");
    if (did) {
      return options.unresolved
        ? new Response("{}", { status: 404 })
        : Response.json({ did, handle: `h${did.slice(-6)}.test`, pds: "https://pds.test" });
    }
    seen.constellation++;
    const subject = Number(params.get("subject")!.replace(/\D/g, "")) || 0;
    return Response.json({
      links: Array.from({ length: 100 }, (_, n) => ({ did: follower(n), rkey: tid(subject * 100 + n) })),
    });
  });
  return seen;
}

const count = async (db: Database, sql: string) =>
  Number((await db.prepare(sql).first<{ n: number }>())!.n);
const stored = (db: Database) => count(db, "SELECT COUNT(*) AS n FROM records_event");
const fresh = () => ({ ...createIngestState(), schemaInitialized: true });

interface Cycle {
  cursor: number;
  stored: number;
  reads: number;
  connections: number;
  dbCalls: number;
  fetches: number;
  seconds: number;
  stop: string;
  error?: string;
}

/** One cycle, and what it did. */
async function cycle(
  inner: Database,
  config: Parameters<typeof runIngestCycle>[1],
  summaries: () => Array<Record<string, any>>,
  options: { budget?: TestCycle; pace?: Pace; fetches?: { fetches: number } } = {},
): Promise<Cycle & { skipped: number }> {
  const tally = { db: 0 };
  const connectionsBefore = source.connections.length;
  const fetchesBefore = options.fetches?.fetches ?? 0;
  const summariesBefore = summaries().length;
  const startedAt = Date.now();
  const error = await runIngestCycle(metered(inner, options.pace ?? {}, tally), config, options.budget, fresh())
    .then(() => undefined, (reason) => String(reason));
  const summary = summaries().length > summariesBefore ? summaries().at(-1)! : undefined;
  return {
    cursor: Number(await getLastCursor(inner)),
    stored: await stored(inner),
    reads: summary?.reads,
    connections: source.connections.length - connectionsBefore,
    dbCalls: tally.db,
    fetches: (options.fetches?.fetches ?? 0) - fetchesBefore,
    seconds: Math.round((Date.now() - startedAt) / 100) / 10,
    stop: summary?.stop_reason,
    skipped: summary?.identity_lookups_skipped,
    ...(error ? { error } : {}),
  };
}

const measured: Record<string, unknown> = {};

// Whole cycles over 20,000 records on the real clock: seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(TEST_POSTGRES)("reads of one scheduled cycle", () => {
  beforeEach(() => {
    source.events = [];
    source.connections = [];
    source.failFrom = null;
    source.liveAfter = null;
    source.eventMs = 0;
    __resetPdsCachesForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  afterAll(() => {
    process.stdout.write(`[scheduled-ingest-reads] ${JSON.stringify(measured)}\n`);
  });

  describe("a cheap backlog: 20,000 records by authors that are known", () => {
    const start = async () => {
      const { config, summaries, warnings } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      source.events = backlog(20_000);
      return { config, summaries, warnings, inner };
    };

    it("is read whole in one cycle, each read from where the one before was saved", async () => {
      const { config, summaries, warnings, inner } = await start();
      const only = await cycle(inner, config, summaries);
      measured["20,000 cheap, default"] = only;
      expect(only.error).toBeUndefined();
      // Ten reads of 2,000, and one that finds the source at its end.
      expect(only).toMatchObject({ cursor: 20_000, stored: 20_000, reads: 11, connections: 11, stop: "idle", fetches: 0 });
      expect(source.connections).toEqual(Array.from({ length: 11 }, (_, read) => read * 2_000));
      expect(summaries()[0]).toMatchObject({
        candidates_superseded: 0, candidates_deferred: 0, deadline_ms: 50_000, max_drain_ms: 25_000,
        database_sub_batches_committed: 400, max_candidates: 2_000,
      });
      expect(warnings()).toEqual([]);
      // What a batch costs, with nothing beside it: three calls and a bit.
      expect(only.dbCalls).toBeLessThan(400 * 3.3);
    });

    it("time is the only limit: a slow database ends the cycle in order, and the next one goes on", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const { config, summaries, inner } = await start();
      // A second a database call: a batch takes about three.
      const first = await cycle(inner, config, summaries, { pace: { dbMs: 1_000 } });
      measured["20,000 cheap, database call 1 s"] = first;
      expect(first.error).toBeUndefined();
      // No batch is started after 40 s of the 50, and what was read and not
      // saved is read again.
      expect(first).toMatchObject({ reads: 1, stop: "save-time", cursor: first.stored });
      expect(first.stored).toBeGreaterThanOrEqual(500);
      expect(first.stored).toBeLessThan(1_000);
      expect(first.seconds).toBeGreaterThanOrEqual(40);
      expect(first.seconds).toBeLessThan(46);
      expect(summaries()[0].candidates_deferred).toBe(2_000 - first.stored);

      source.connections = [];
      vi.setSystemTime(T0 + 60_000);
      const second = await cycle(inner, config, summaries, { pace: { dbMs: 5 } });
      expect(source.connections[0]).toBe(first.cursor);
      expect(second).toMatchObject({ cursor: 20_000, stored: 20_000, stop: "idle" });
      expect(summaries().every((summary) => summary.candidates_superseded === 0)).toBe(true);
    });

    it("the time to read is counted from the start of the cycle, not per read", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const { config, summaries, inner } = await start();
      // 5 ms an event: a read of 2,000 takes 10 s of the 25 s.
      source.eventMs = 5;
      const only = await cycle(inner, config, summaries);
      measured["20,000 cheap, 5 ms an event"] = only;
      // Two reads of 10 s, and a third that gets the 5 s that are left.
      expect(only).toMatchObject({ reads: 3, stored: 5_000, cursor: 5_000, stop: "drain-time" });
      expect(only.seconds).toBeGreaterThanOrEqual(25);
      expect(only.seconds).toBeLessThan(26);
    });
  });

  describe("new authors do not hold records up", () => {
    it("20,000 records by 20,000 new authors, lookup 100 ms: all stored, lookups as far as the time goes", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      source.events = Array.from({ length: 20_000 }, (_, index) => commit(index + 1, { did: author(100 + index) }));
      const fetches = resolver(100);
      const first = await cycle(inner, config, summaries, { pace: { dbMs: 5 }, fetches });
      measured["20,000 new authors, lookup 100 ms, database call 5 ms"] = { ...first, lookups: summaries()[0].identity_lookups };
      expect(first.error).toBeUndefined();
      expect(first).toMatchObject({ cursor: 20_000, stored: 20_000, stop: "idle" });
      // Every author has its identity row from the transaction of its record.
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities")).toBe(20_000);
      // Handles are looked up in the time that is left, four at a time.
      const [summary] = summaries();
      expect(summary.identity_lookups + summary.identity_lookups_skipped).toBe(20_000);
      expect(summary.identity_lookups).toBeGreaterThan(500);
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities WHERE handle IS NOT NULL")).toBe(summary.identity_lookups);
      expect(first.seconds).toBeLessThanOrEqual(50.2);
    });
  });

  describe("options of earlier releases", () => {
    const start = async () => {
      const { config, summaries, warnings } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      source.events = backlog(5_000);
      return { config, summaries, warnings, inner };
    };

    // As applications call it. There is one scheduled path: what they passed
    // changes nothing, and is named in a warning.
    it.each([
      ["as atmo-rsvp sets them", { maxDrainMs: 20_000, maxCandidates: 2_000 }, "maxDrainMs, maxCandidates"],
      ["a cap of 250", { maxCandidates: 250 }, "maxCandidates"],
      ["a byte limit above what a read holds", { maxSerializedBytes: 64 * 1024 * 1024 }, "maxSerializedBytes"],
      // Of an unreleased build. Not in the type any more, so only from JavaScript.
      ["an option that was never released", { maxRequests: 100 }, "maxRequests"],
      ["a time as a number", 15_000, "a time as a number"],
    ] as const)("%s: the cycle is the same, and says what it ignored", async (_name, options, named) => {
      const { config, summaries, warnings, inner } = await start();
      const state = fresh();
      await publicCycle(inner, config, options as never, state);
      expect(await getLastCursor(inner)).toBe(5_000);
      expect(await stored(inner)).toBe(5_000);
      expect(source.connections).toEqual([0, 2_000, 4_000]);
      // The bounds of a read and the deadline are the fixed ones.
      expect(summaries()[0]).toMatchObject({
        reads: 3, deadline_ms: 50_000, max_drain_ms: 25_000, max_candidates: 2_000,
        max_serialized_bytes: 4 * 1024 * 1024, max_account_updates: 500, max_actor_lookups: 20,
        max_identity_updates: 250,
      });
      expect(warnings()).toEqual([
        `[ingest] scheduled ingestion takes no options any more; ignored: ${named}. ` +
          "A cycle reads on through a backlog within a fixed deadline of 50 s and has no record limit. Remove the options",
      ]);

      // Once for a state that is kept, and again for a call without one.
      await publicCycle(inner, config, options as never, state);
      expect(warnings()).toHaveLength(1);
      await publicCycle(inner, config, options as never);
      expect(warnings()).toHaveLength(2);
    });

    it("the seam that shapes a cycle is not part of the package's API", async () => {
      const api = await import("../src/index");
      for (const name of ["ingestWithin", "runScheduledIngest", "scheduledIngestReadMs", "ignoredScheduledIngestOptions"]) {
        expect(api).not.toHaveProperty(name);
      }
      expect(api.Contrail.prototype).not.toHaveProperty("ingestWithin");
      // `ingest` and `runIngestCycle` take nothing that shapes one: see above.
      expect(api.runIngestCycle.length).toBe(4);
    });

    it("no options, or empty ones: no warning", async () => {
      for (const options of [undefined, {}]) {
        const { config, summaries, warnings, inner } = await start();
        source.connections = [];
        await publicCycle(inner, config, options, fresh());
        expect(await getLastCursor(inner)).toBe(5_000);
        expect(summaries()[0]).toMatchObject({ reads: 3 });
        expect(warnings()).toEqual([]);
      }
    });

    it("through Contrail.ingest and the Worker's scheduledIngest as well", async () => {
      const { Contrail } = await import("../src/contrail");
      const { createWorker } = await import("../src/worker/index");
      for (const how of ["ingest", "worker"] as const) {
        const { config, summaries, warnings, inner } = await start();
        source.connections = [];
        const options = { maxDrainMs: 20_000, maxCandidates: 250 };
        if (how === "ingest") {
          await new Contrail({ ...config, db: inner }).ingest(options);
        } else {
          let pending: Promise<unknown> = Promise.resolve();
          const worker = createWorker(config, { scheduledIngest: options, backfillRetries: false });
          await worker.scheduled({} as never, { DB: inner }, { waitUntil: (work: Promise<unknown>) => void (pending = work) } as never);
          await pending;
        }
        expect(await getLastCursor(inner)).toBe(5_000);
        expect(summaries()[0]).toMatchObject({ reads: 3, max_candidates: 2_000 });
        expect(warnings()).toEqual([expect.stringContaining("ignored: maxDrainMs, maxCandidates.")]);
      }
    });
  });

  describe("nothing is skipped or stored twice where a read ends", () => {
    it("records, deletes, account events, handles and dependent records across four reads", async () => {
      const { config, summaries } = setup({ dependent: true });
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      // 60 KB a record, so a read is cut for its bytes after about 70 of them
      // (a delete carries none), at places that have nothing to do with the
      // batches of 50.
      const events: typeof source.events = [];
      const live = new Map<string, number>();
      let seq = 0;
      const put = (did: string, rkey: string, operation: "create" | "update" | "delete") => {
        events.push(commit(++seq, { did, rkey, operation, pad: 60_000 }));
        if (operation === "delete") live.delete(`${did}/${rkey}`);
        else live.set(`${did}/${rkey}`, seq);
      };
      const NEW = author(50);
      const follows: number[] = [];
      // Follows of actors that are not known when they arrive are no candidates.
      let unknownFollows = 0;
      for (let n = 0; n < 300; n++) {
        const did = author(n % AUTHORS);
        if (n % 9 === 8) put(did, `k${(n - 8) % 40}`, "delete");
        else if (n % 9 === 4) put(did, `k${(n - 4) % 40}`, "update");
        else put(did, `k${n % 40}`, "create");
        if (n === 100) put(NEW, "first", "create");
        if (n % 31 === 30) {
          // A follow by an actor that an earlier read made known, and one by a stranger.
          events.push(commit(++seq, { did: NEW, collection: FOLLOW, rkey: `f${n}` }));
          if (n > 100) follows.push(seq);
          else unknownFollows++;
          events.push(commit(++seq, { did: author(900 + n), collection: FOLLOW, rkey: `f${n}` }));
          unknownFollows++;
        }
        if (n % 40 === 39) {
          // Activated at 79, 159 and 239, deactivated at 39, 119, 199 and at last at 279.
          events.push(account(++seq, author(1), n % 80 === 39 ? false : true));
          events.push(identity(++seq, author(2), `handle${n}.test`));
        }
      }
      source.events = events;
      resolver();

      const only = await cycle(inner, config, summaries);
      measured["mixed stream cut for bytes"] = only;
      expect(only.error).toBeUndefined();
      expect(only).toMatchObject({ cursor: seq, stop: "idle" });
      expect(only.reads).toBe(4);
      // Every read starts where the one before was saved: no gap, no overlap.
      expect([...source.connections].sort((a, b) => a - b)).toEqual(source.connections);
      expect(new Set(source.connections).size).toBe(source.connections.length);
      const [summary] = summaries();
      // Each commit was a candidate once, and none was read again.
      const commits = events.filter((event) => event.kind === "commit").length;
      expect(summary).toMatchObject({
        observed_source_items: events.length,
        retained_candidates: commits - unknownFollows,
        candidates_superseded: 0,
        candidates_deferred: 0,
      });

      // What the database holds is what the stream ends with.
      const rows = (
        await inner.prepare("SELECT did, rkey, cid FROM records_event").all<{ did: string; rkey: string; cid: string }>()
      ).results;
      const expected = [...live].map(([key, at]) => `${key} bafy-${key.split("/")[1]}-${at}`).sort();
      expect(rows.map((row) => `${row.did}/${row.rkey} ${row.cid}`).sort()).toEqual(expected);
      expect(
        (await inner.prepare("SELECT cid FROM records_follow ORDER BY time_us").all<{ cid: string }>()).results.map(
          (row) => Number(row.cid.split("-").at(-1)),
        ),
      ).toEqual(follows);
      expect(
        await inner.prepare("SELECT active, cursor FROM account_state WHERE did = ?").bind(author(1)).first(),
      ).toMatchObject({ active: 0 });
      expect(
        await inner.prepare("SELECT handle FROM identities WHERE did = ?").bind(author(2)).first(),
      ).toEqual({ handle: "handle279.test" });
    });

    it("a transaction that fails in a later read costs that batch, and the next cycle goes on there", async () => {
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      source.events = backlog(5_000);

      // The 45th transaction is the fifth batch of the second read.
      const first = await cycle(inner, config, summaries, { pace: { failRecordBatch: 45 } });
      expect(first.error).toContain("injected");
      expect(first).toMatchObject({ cursor: 2_200, stored: 2_200, connections: 2 });

      source.connections = [];
      const second = await cycle(inner, config, summaries);
      expect(source.connections).toEqual([2_200, 4_200]);
      expect(second).toMatchObject({ cursor: 5_000, stored: 5_000, stop: "idle" });
      expect(summaries().at(-1)).toMatchObject({ retained_candidates: 2_800, candidates_superseded: 0 });
    });

    it("a database that refuses calls beyond a limit fails the cycle visibly, with its batches saved", async () => {
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      source.events = backlog(12_000);
      let before = 0;
      for (let run = 0; run < 3; run++) {
        const result = await cycle(inner, config, summaries, { pace: { dbLimit: 200 } });
        expect(result.error).toContain(LIMIT_ERROR);
        // Nothing is lost and nothing is ahead: the position is what is stored.
        expect(result.cursor).toBe(result.stored);
        expect(result.stored).toBeGreaterThan(before + 2_000);
        before = result.stored;
      }
      measured["12,000 cheap, 200 database calls allowed a cycle"] = { stored_after_3_cycles: before };
    });
  });

  describe("another read only when it is worth a connection", () => {
    const start = async (options: Parameters<typeof setup>[0] = {}) => {
      const { config, summaries, lines } = setup(options);
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      return { config, summaries, lines, inner };
    };

    it("none after a read that was not cut for its size", async () => {
      const { config, summaries, inner } = await start();
      source.events = backlog(1_999);
      const only = await cycle(inner, config, summaries);
      expect(only).toMatchObject({ stored: 1_999, reads: 1, connections: 1, stop: "idle" });
      // And none in a cycle that finds nothing.
      const idle = await cycle(inner, config, summaries);
      expect(idle).toMatchObject({ stored: 1_999, reads: 1, connections: 1, stop: "idle" });
    });

    it("one after a read that was, and no more once the source has nothing new", async () => {
      const { config, summaries, inner } = await start();
      source.events = backlog(2_000);
      const only = await cycle(inner, config, summaries);
      expect(only).toMatchObject({ stored: 2_000, reads: 2, connections: 2, stop: "idle" });
      expect(source.connections).toEqual([0, 2_000]);
    });

    it("at the live edge a further read ends two seconds after the last event, not with the time to read", async () => {
      const { config, summaries, inner } = await start();
      source.events = backlog(2_500);
      // 500 more after the first read, then the socket stays open and silent.
      source.liveAfter = 2_000;
      const startedAt = Date.now();
      const only = await cycle(inner, config, summaries);
      expect(only).toMatchObject({ stored: 2_500, reads: 2, connections: 2, stop: "caught-up" });
      // Real time.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_000);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    }, 15_000);

    it("and not later than the time to read", async () => {
      const { config, summaries, inner } = await start();
      source.events = backlog(2_500);
      source.liveAfter = 2_000;
      const startedAt = Date.now();
      const only = await cycle(inner, config, summaries, { budget: { maxDrainMs: 600 } });
      expect(only).toMatchObject({ stored: 2_500, reads: 2, connections: 2, stop: "drain-time" });
      // The cycle read for its 600 ms in all, not for 600 ms a read.
      expect(Date.now() - startedAt).toBeLessThan(1_100);
    });

    it("a first read at the live edge reads for its whole time, as before", async () => {
      const { config, summaries, inner } = await start();
      source.events = backlog(100);
      source.liveAfter = 100;
      const startedAt = Date.now();
      const only = await cycle(inner, config, summaries, { budget: { maxDrainMs: 3_000 } });
      expect(only).toMatchObject({ stored: 100, reads: 1, stop: "drain-time" });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_900);
    }, 15_000);

    it("the first read gets what is left of the time to read, not a full one after setting up", async () => {
      const { config, summaries, inner } = await start();
      source.events = backlog(100);
      source.liveAfter = 100;
      // Every database call before the first connection takes 400 ms, real time.
      const raw = new WeakMap<object, Statement>();
      let setupCalls = 0;
      const wait = () =>
        source.connections.length === 0
          ? (setupCalls++, new Promise((resolve) => setTimeout(resolve, 400)))
          : undefined;
      const wrap = (statement: Statement): Statement => {
        const wrapped: Statement = {
          bind: (...values: unknown[]) => wrap(statement.bind(...values)),
          run: async () => (await wait(), statement.run()),
          all: async <T,>() => (await wait(), statement.all<T>()),
          first: async <T,>() => (await wait(), statement.first<T>()),
        };
        raw.set(wrapped, statement);
        return wrapped;
      };
      const slowStart: Database = {
        dialect: inner.dialect,
        prepare: (sql) => wrap(inner.prepare(sql)),
        batch: async (statements) => (await wait(), inner.batch(statements.map((s) => raw.get(s)!))),
      };
      // A cycle that reads until 4 s after its start.
      await runIngestCycle(slowStart, config, { maxDrainMs: 4_000 }, fresh());
      const [summary] = summaries();
      expect(summary).toMatchObject({ stop_reason: "drain-time", reads: 1 });
      expect(await stored(inner)).toBe(100);
      // Setting up took `setupMs`. The read ended 4 s after the start of the
      // cycle all the same: on 04f510d it ended 4 s after the setup.
      const setupMs = setupCalls * 400;
      expect(setupCalls).toBeGreaterThanOrEqual(2);
      expect(summary.wall_ms).toBeGreaterThanOrEqual(4_000);
      expect(summary.wall_ms).toBeLessThan(4_000 + setupMs / 2);
    }, 30_000);

    it("none when the source fails the further read: the cycle ends with what it saved", async () => {
      const { config, summaries, inner } = await start();
      source.events = backlog(5_000);
      source.failFrom = 2;
      const first = await cycle(inner, config, summaries);
      expect(first.error).toBeUndefined();
      expect(first).toMatchObject({ cursor: 2_000, stored: 2_000, reads: 1, connections: 2 });
      expect(summaries()[0].diagnostic_samples).toEqual([
        expect.stringContaining("a further read failed: Error: socket dropped"),
      ]);

      // The next cycle meets the failure as its first read, and fails as before.
      source.failFrom = 3;
      const second = await cycle(inner, config, summaries);
      expect(second.error).toContain("socket dropped");
      expect(second).toMatchObject({ cursor: 2_000, connections: 1 });
    });

    it("none after events without a witnessedAt, which the next read would start over", async () => {
      const services = ["https://east.test", "https://west.test"];
      const { config, summaries, inner } = await start({ jetstreams: services });
      await assertJetstreamServiceCompatibility(inner, services);
      await inner.batch(
        jetstreamCheckpointStatements(
          inner, config, 100,
          { witnessedSeq: 100, witnessedUs: 1_700_000_000_000_100, anchors: [] },
          { namespace: null },
        ),
      );
      resolver();
      source.events = [commit(100, { witnessed: true }), ...backlog(4_000, 101)];
      const first = await cycle(inner, config, summaries);
      // Cut for its size, saved, and the position moved, but only unproven.
      expect(first).toMatchObject({ cursor: 2_100, stored: 2_000, reads: 1, connections: 1, stop: "count" });
      expect(
        await inner.prepare("SELECT witnessed_seq FROM cursor WHERE id = 1").first(),
      ).toEqual({ witnessed_seq: 100 });

      // With a witnessed time the same backlog is read on in one cycle.
      const proven = await start({ jetstreams: services });
      await assertJetstreamServiceCompatibility(proven.inner, services);
      await proven.inner.batch(
        jetstreamCheckpointStatements(
          proven.inner, proven.config, 100,
          { witnessedSeq: 100, witnessedUs: 1_700_000_000_000_100, anchors: [] },
          { namespace: null },
        ),
      );
      source.connections = [];
      source.events = Array.from({ length: 4_001 }, (_, index) => commit(100 + index, { witnessed: true }));
      const whole = await cycle(proven.inner, proven.config, proven.summaries);
      expect(whole).toMatchObject({ cursor: 4_100, stored: 4_000, reads: 3, stop: "idle" });
      expect(source.connections).toEqual([100, 2_100, 4_100]);
    });
  });
});
