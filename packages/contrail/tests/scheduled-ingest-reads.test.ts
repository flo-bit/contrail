import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A scheduled cycle has no fixed number of records. It reads at most 2,000
// candidates or 4 MiB at a time, saves them in parts, and reads again from the
// saved position while the read before was cut for its size. Time and requests
// are one budget for the whole cycle. These tests run whole cycles against a
// source that counts its connections, and look at what the database holds.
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
  runIngestCycle,
  type Database,
  type Statement,
} from "../src/index";
import { __resetPdsCachesForTests } from "../src/core/client";
import { jetstreamCheckpointStatements } from "../src/core/live-ingest";
import { assertJetstreamServiceCompatibility } from "../src/core/db";
import { DEFAULT_SCHEDULED_INGEST_REQUESTS, type ScheduledIngestOptions } from "../src/core/jetstream";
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
  const summaries = () =>
    lines
      .filter((line) => line.startsWith("[ingest] cycle summary "))
      .map((line) => JSON.parse(line.slice("[ingest] cycle summary ".length)));
  return { config, lines, summaries };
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
  requests: number;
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
  options: { budget?: ScheduledIngestOptions; pace?: Pace; fetches?: { fetches: number } } = {},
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
    requests: summary?.requests,
    dbCalls: tally.db,
    fetches: (options.fetches?.fetches ?? 0) - fetchesBefore,
    seconds: Math.round((Date.now() - startedAt) / 100) / 10,
    stop: summary?.stop_reason,
    skipped: summary?.identity_lookups_skipped,
    ...(error ? { error } : {}),
  };
}

const measured: Record<string, unknown> = {};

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
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      source.events = backlog(20_000);
      return { config, summaries, inner };
    };

    it("is read well beyond 2,000 in one cycle, until the requests are used up", async () => {
      const { config, summaries, inner } = await start();
      const first = await cycle(inner, config, summaries);
      measured["20,000 cheap, default"] = first;
      expect(first.error).toBeUndefined();
      // Seven reads, each from where the one before was saved.
      expect(first.stored).toBeGreaterThan(12_000);
      expect(first.reads).toBe(7);
      expect(first.connections).toBe(first.reads);
      expect(source.connections.slice(0, 4)).toEqual([0, 2_000, 4_000, 6_000]);
      expect(first).toMatchObject({ cursor: first.stored, stop: "requests" });
      // The budget is one for all reads. What is counted is what was made: the
      // database calls, and two for each connection.
      expect(first.requests).toBeLessThanOrEqual(DEFAULT_SCHEDULED_INGEST_REQUESTS);
      expect(first.requests).toBe(first.dbCalls + 2 * first.connections);

      const second = await cycle(inner, config, summaries);
      expect(second).toMatchObject({ cursor: 20_000, stored: 20_000, stop: "idle" });
      expect(summaries().every((summary) => summary.candidates_superseded === 0)).toBe(true);
    });

    it("is read whole in one cycle when the requests allow it", async () => {
      const { config, summaries, inner } = await start();
      const only = await cycle(inner, config, summaries, { budget: { maxRequests: 2_000 } });
      measured["20,000 cheap, 2,000 requests"] = only;
      // Ten reads of 2,000, and one that finds the source at its end.
      expect(only).toMatchObject({ cursor: 20_000, stored: 20_000, reads: 11, connections: 11, stop: "idle" });
      expect(source.connections).toEqual(Array.from({ length: 11 }, (_, read) => read * 2_000));
    });

    it("is read less of with fewer requests, a slower database, or new authors", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const run = async (name: string, options: Parameters<typeof cycle>[3], authors?: "new") => {
        const { config, summaries, inner } = await start();
        if (authors) {
          source.events = Array.from({ length: 20_000 }, (_, index) => commit(index + 1, { did: author(100 + index) }));
        }
        source.connections = [];
        vi.setSystemTime(T0);
        const result = await cycle(inner, config, summaries, { ...options, fetches: resolver(100) });
        measured[`20,000 ${name}`] = result;
        expect(result.error).toBeUndefined();
        expect(result.cursor).toBe(result.stored);
        return result;
      };
      const roomy = await run("cheap, 5,000 requests, database call 5 ms", { budget: { maxRequests: 5_000 }, pace: { dbMs: 5 } });
      const fewer = await run("cheap, 100 requests", { budget: { maxRequests: 100 }, pace: { dbMs: 5 } });
      const slower = await run("cheap, 5,000 requests, database call 250 ms", { budget: { maxRequests: 5_000 }, pace: { dbMs: 250 } });
      const strangers = await run("new authors, default, lookup 100 ms", { pace: { dbMs: 5 } }, "new");

      expect(roomy).toMatchObject({ stored: 20_000, stop: "idle" });
      // Requests end it: one read, and of that what 100 requests store.
      expect(fewer).toMatchObject({ reads: 1, stop: "requests" });
      expect(fewer.requests).toBeLessThanOrEqual(100);
      expect(fewer.stored).toBeLessThan(2_000);
      // Time ends it: the first read is saved after the 25 s in which a cycle
      // may read, so no other follows.
      expect(slower).toMatchObject({ reads: 1, stored: 2_000, stop: "drain-time" });
      expect(slower.seconds).toBeGreaterThan(25);
      expect(slower.seconds).toBeLessThan(55);
      // Every new author costs a lookup and a write, so requests end it early.
      expect(strangers).toMatchObject({ reads: 1, stop: "requests" });
      expect(strangers.stored).toBeLessThan(400);
      expect(strangers.requests).toBeLessThanOrEqual(DEFAULT_SCHEDULED_INGEST_REQUESTS);
      expect(strangers.requests).toBe(strangers.dbCalls + strangers.fetches + 2 * strangers.connections);
    });
  });

  describe("limits the caller set hold for the whole cycle", () => {
    const start = async () => {
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      return { config, summaries, inner };
    };

    it.each([
      [250, [0]],
      [2_000, [0]],
      // Two reads: 2,000, then the 500 that are left of the limit.
      [2_500, [0, 2_000]],
    ])("maxCandidates %i is what a cycle stores, across its reads", async (maxCandidates, connections) => {
      const { config, summaries, inner } = await start();
      source.events = backlog(12_000);
      // As the apps set it.
      const first = await cycle(inner, config, summaries, { budget: { maxDrainMs: 20_000, maxCandidates } });
      expect(first).toMatchObject({ cursor: maxCandidates, stored: maxCandidates, stop: "count" });
      expect(source.connections).toEqual(connections);
      expect(summaries()[0]).toMatchObject({ max_candidates: maxCandidates, retained_candidates: maxCandidates });

      const second = await cycle(inner, config, summaries, { budget: { maxDrainMs: 20_000, maxCandidates } });
      expect(second).toMatchObject({ cursor: 2 * maxCandidates, stored: 2 * maxCandidates });
    });

    it("maxSerializedBytes is the sum over the reads, not what each may hold", async () => {
      const { config, summaries, inner } = await start();
      // 200 KB a record: a read holds 20 of them in its 4 MiB.
      source.events = Array.from({ length: 100 }, (_, index) => commit(index + 1, { pad: 200_000 }));
      const sixMiB = 6 * 1024 * 1024;
      const only = await cycle(inner, config, summaries, { budget: { maxSerializedBytes: sixMiB } });
      const [summary] = summaries();
      expect(only).toMatchObject({ reads: 2, stop: "bytes" });
      // The record that reaches a limit is kept, as before: one a read at most.
      expect(summary!.serialized_candidate_bytes).toBeGreaterThanOrEqual(sixMiB);
      expect(summary!.serialized_candidate_bytes).toBeLessThan(sixMiB + 2 * 201_000);
      expect(only.stored).toBe(summary!.retained_candidates);
      expect(summary).toMatchObject({ max_serialized_bytes: sixMiB, max_candidates: null });
    });

    it("only maxDrainMs set leaves the number of records open", async () => {
      const { config, summaries, inner } = await start();
      source.events = backlog(5_000);
      const only = await cycle(inner, config, summaries, { budget: { maxDrainMs: 15_000 } });
      expect(only).toMatchObject({ cursor: 5_000, stored: 5_000, reads: 3 });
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
      // parts of 50.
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

      const only = await cycle(inner, config, summaries, { budget: { maxRequests: 5_000 } });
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

    it("a transaction that fails in a later read costs that part, and the next cycle goes on there", async () => {
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      source.events = backlog(5_000);

      // The 45th transaction is the fifth part of the second read.
      const first = await cycle(inner, config, summaries, { pace: { failRecordBatch: 45 } });
      expect(first.error).toContain("injected");
      expect(first).toMatchObject({ cursor: 2_200, stored: 2_200, connections: 2 });

      source.connections = [];
      const second = await cycle(inner, config, summaries);
      expect(source.connections).toEqual([2_200, 4_200]);
      expect(second).toMatchObject({ cursor: 5_000, stored: 5_000, stop: "idle" });
      expect(summaries().at(-1)).toMatchObject({ retained_candidates: 2_800, candidates_superseded: 0 });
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

    it("at the live edge the second read waits out the time to read, and that is all", async () => {
      const { config, summaries, inner } = await start();
      source.events = backlog(2_500);
      // 500 more after the first read, then the socket stays open and silent.
      source.liveAfter = 2_000;
      const startedAt = Date.now();
      const only = await cycle(inner, config, summaries, { budget: { maxDrainMs: 600 } });
      expect(only).toMatchObject({ stored: 2_500, reads: 2, connections: 2, stop: "drain-time" });
      // Real time: the cycle read for its 600 ms, not for 600 ms a read.
      expect(Date.now() - startedAt).toBeLessThan(1_100);
    });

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

  describe("one budget for the whole cycle", () => {
    it("the time to read is counted from the start of the cycle, not per read", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      source.events = backlog(12_000);
      // 5 ms an event: a read of 2,000 takes 10 s of the 25 s.
      source.eventMs = 5;
      const only = await cycle(inner, config, summaries, { budget: { maxRequests: 5_000 } });
      measured["12,000 cheap, 5 ms an event"] = only;
      // Two reads of 10 s, and a third that gets the 5 s that are left.
      expect(only).toMatchObject({ reads: 3, stored: 5_000, stop: "drain-time" });
      expect(only.seconds).toBeGreaterThanOrEqual(25);
      expect(only.seconds).toBeLessThan(26);
    });

    it("the requests of every read, part and lookup are counted together", async () => {
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      // 3,000 by known authors, then authors nobody has looked up.
      source.events = [
        ...backlog(3_000),
        ...Array.from({ length: 2_000 }, (_, index) => commit(3_001 + index, { did: author(100 + index) })),
      ];
      const fetches = resolver();
      const only = await cycle(inner, config, summaries, { fetches });
      measured["3,000 cheap then new authors"] = only;
      // The cheap records left requests for some of the lookups, not for all.
      expect(only).toMatchObject({ reads: 2, stop: "requests" });
      expect(only.stored).toBeGreaterThan(3_000);
      expect(only.stored).toBeLessThan(3_350);
      expect(only.requests).toBeLessThanOrEqual(DEFAULT_SCHEDULED_INGEST_REQUESTS);
      expect(only.requests).toBe(only.dbCalls + only.fetches + 2 * only.connections);
      // Whoever was saved was looked up.
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities WHERE handle LIKE 'h%'")).toBe(
        only.stored - 3_000,
      );
    });

    // Found in review: a part started if one like the last fitted. After
    // thousands of records by known authors that was three requests, and the
    // next part held 50 new authors: their lookups were skipped, and with
    // feeds the cycle went 19% over its requests. A first fix kept five
    // requests for a new actor with feeds, measured with follows that were
    // dropped for their key: with a follower that is known here it is nine.
    const CHEAP = [0, 6_000, 8_250, 10_500, 12_000, 12_650];
    describe.each([
      { name: "without feeds", cheap: CHEAP },
      { name: "without feeds, the directory is asked", directory: true, cheap: CHEAP },
      { name: "without feeds, excludeRepos.pds", excludePds: true, cheap: CHEAP },
      { name: "feeds, no follower known", feeds: true, known: 0, cheap: CHEAP },
      { name: "feeds, 1 follower known", feeds: true, known: 1, cheap: CHEAP },
      { name: "feeds, 10 followers known", feeds: true, known: 10, cheap: CHEAP },
      { name: "feeds, 100 followers known", feeds: true, known: 100, cheap: CHEAP },
      { name: "feeds, 10 followers known, the directory is asked", feeds: true, known: 10, directory: true, cheap: CHEAP },
      { name: "feeds, 10 followers known, excludeRepos.pds", feeds: true, known: 10, excludePds: true, cheap: CHEAP },
    ])("records by known authors, then only new ones, $name", ({ name, feeds, known = 0, directory, excludePds, cheap: cheapCounts }) => {
      it.each(cheapCounts)("%i known first: no lookup is skipped, and the requests hold", async (cheap) => {
        const asked = { asked: 0 };
        const { config, summaries } = setup({ feeds, excludePds, ...(directory ? { directory: asked } : {}) });
        const inner = createTestDb();
        await initSchema(inner, config);
        await knownAuthors(inner, known);
        source.events = [
          ...backlog(cheap),
          ...Array.from({ length: 2_000 }, (_, index) => commit(cheap + 1 + index, { did: author(100 + index) })),
        ];
        const fetches = resolver(0, { unresolved: directory });
        const identities = () => count(inner, "SELECT COUNT(*) AS n FROM identities WHERE handle IS NULL OR handle NOT LIKE 'known%'");
        const follows = () => count(inner, "SELECT COUNT(*) AS n FROM records_follow");
        const first = await cycle(inner, config, summaries, { fetches });
        const real = first.dbCalls + first.fetches + asked.asked + 2 * first.connections;
        ((measured[`known then new, ${name}`] ??= []) as unknown[]).push({
          cheap, ...first, real, constellation: fetches.constellation, follows: feeds ? await follows() : 0,
        });
        expect(first.error).toBeUndefined();
        // With feeds a cycle may end among the records by known authors.
        const saved = Math.max(0, first.stored - cheap);
        expect(first).toMatchObject({ cursor: first.stored, skipped: 0, stop: "requests" });
        // Within the requests. What was counted is what was made; the lookups
        // for `excludeRepos.pds` are counted as two each, whatever they took.
        expect(first.requests).toBeLessThanOrEqual(DEFAULT_SCHEDULED_INGEST_REQUESTS);
        if (excludePds) expect(real).toBeLessThanOrEqual(first.requests);
        else expect(first.requests).toBe(real);
        // Every new author that was saved was looked up, and with feeds got
        // its followers: a follow is stored for each that is known here.
        expect(await identities()).toBe(saved);
        expect(fetches.constellation).toBe(feeds ? saved : 0);
        if (feeds) expect(await follows()).toBe(saved * known);
        // The budget is not left unused: the last part is as small as it
        // takes, down to one record, whose author may cost this much.
        expect(first.requests).toBeGreaterThan(DEFAULT_SCHEDULED_INGEST_REQUESTS - 8 - (feeds ? 12 + 16 : 6));
        if (cheap <= 10_500) expect(saved).toBeGreaterThan(0);

        // The next cycle goes on at the saved position, with its first part.
        source.connections = [];
        const second = await cycle(inner, config, summaries, { fetches });
        expect(second.error).toBeUndefined();
        expect(source.connections[0]).toBe(first.cursor);
        expect(second.stored).toBeGreaterThanOrEqual(first.stored + 50);
        expect(second.skipped).toBe(0);
        expect(second.requests).toBeLessThanOrEqual(DEFAULT_SCHEDULED_INGEST_REQUESTS);
        expect(summaries().at(-1)).toMatchObject({ candidates_superseded: 0 });
        expect(await identities()).toBe(second.stored - cheap);
        if (feeds) expect(await follows()).toBe((second.stored - cheap) * known);
      });
    });

    // The price of the reserve: an author that was not looked at in this cycle
    // may be new, so requests are kept for each, also when all turn out to be
    // known. Parts get smaller towards the end instead of being left out.
    it.each([
      ["without feeds", false, 7_000],
      ["with feeds", true, 3_500],
    ] as const)("20,000 records by 5,000 known authors, %s: fewer than by a few authors, none skipped", async (name, feeds, atLeast) => {
      const { config, summaries } = setup({ feeds });
      const inner = createTestDb();
      await initSchema(inner, config);
      for (let n = 0; n < 5_000; n++) {
        await inner
          .prepare("INSERT INTO identities (did, handle, pds, resolved_at, attempted_at) VALUES (?, ?, ?, ?, ?)")
          .bind(author(100 + n), `known${n}.test`, "https://pds.test", Date.now(), Date.now())
          .run();
      }
      source.events = Array.from({ length: 20_000 }, (_, index) => commit(index + 1, { did: author(100 + (index % 5_000)) }));
      const fetches = resolver();
      const result = await cycle(inner, config, summaries, { fetches });
      measured[`20,000 by 5,000 known authors, ${name}`] = result;
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ cursor: result.stored, skipped: 0, fetches: 0, stop: "requests" });
      expect(result.requests).toBeLessThanOrEqual(DEFAULT_SCHEDULED_INGEST_REQUESTS);
      expect(result.stored).toBeGreaterThan(atLeast);
    });

    it.each([
      [1, 50, 0],
      [60, 50, 24],
      [100, 50, 44],
    ])("a budget of %i requests and only new authors: one part a cycle, and the summary says what was left out", async (maxRequests, perCycle, lookups) => {
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      source.events = Array.from({ length: 2_000 }, (_, index) => commit(index + 1, { did: author(100 + index) }));
      const fetches = resolver();
      // The first part of a cycle is saved whatever it costs. Its lookups stop
      // at the requests.
      for (let run = 1; run <= 3; run++) {
        const result = await cycle(inner, config, summaries, { budget: { maxRequests }, fetches });
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({ cursor: perCycle * run, stored: perCycle * run, stop: "requests" });
        expect(summaries().at(-1)!.identity_lookups).toBeGreaterThanOrEqual(lookups);
        expect(summaries().at(-1)!.identity_lookups + result.skipped).toBe(50);
      }
    });

    it("a small budget still reads on through records by known authors", async () => {
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      source.events = backlog(5_000);
      const result = await cycle(inner, config, summaries, { budget: { maxRequests: 100 } });
      measured["5,000 cheap, 100 requests"] = result;
      expect(result).toMatchObject({ stop: "requests", skipped: 0 });
      expect(result.requests).toBeLessThanOrEqual(100);
      expect(result.stored).toBeGreaterThan(1_000);
    });

    it("a database that refuses calls beyond a limit fails the cycle visibly, with its parts saved", async () => {
      const { config, summaries } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      await knownAuthors(inner);
      source.events = backlog(12_000);
      // The platform allows fewer calls than the cycle was told it may make.
      const first = await cycle(inner, config, summaries, { pace: { dbLimit: 200 } });
      expect(first.error).toContain(LIMIT_ERROR);
      expect(first.stored).toBeGreaterThan(2_000);
      expect(first.cursor).toBe(first.stored);
      // Told the limit, it stays under it and ends in order.
      const second = await cycle(inner, config, summaries, { budget: { maxRequests: 200 }, pace: { dbLimit: 200 } });
      expect(second.error).toBeUndefined();
      expect(second).toMatchObject({ stop: "requests" });
      expect(second.stored).toBeGreaterThan(first.stored + 2_000);
    });
  });
});
