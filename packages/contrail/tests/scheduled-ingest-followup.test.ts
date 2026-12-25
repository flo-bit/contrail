import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What a scheduled cycle does for the authors of its records, beside storing
// them: an identity lookup for each author it has none for, and with feeds a
// Constellation request for each newly known actor. This file runs the real
// lookup code against a mocked `fetch`. Time is simulated: only the clock
// moves, by a chosen latency for every fetch and database call. Requests that
// are open at the same time overlap. Database state and the numbers of calls
// are real, on a local database.

const source = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown> & { seq: number }>,
}));

vi.mock("../src/core/jetstream-live", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/jetstream-live")>();
  class MockJetstreamSubscription {
    cursor: number;
    private readonly start: number;
    constructor(options: { cursor?: number }) {
      this.start = options.cursor ?? 0;
      this.cursor = this.start;
    }
    async *[Symbol.asyncIterator]() {
      for (const event of source.events) {
        if (event.seq <= this.start) continue;
        this.cursor = event.seq;
        yield event;
      }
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
import { refreshStaleIdentities } from "../src/core/identity";
import { DEFAULT_SCHEDULED_INGEST_REQUESTS } from "../src/core/jetstream";
import { TEST_POSTGRES, createTestDb } from "./helpers";

const EVENT = "com.example.event";
const FOLLOW = "app.bsky.graph.follow";
const T0 = Date.parse("2026-12-25T00:00:00Z");
const LIMIT_ERROR = "Too many API requests by single worker invocation.";

function setup(feeds: boolean) {
  const lines: string[] = [];
  const push = (...values: unknown[]) => void lines.push(values.map(String).join(" "));
  const config = resolveConfig({
    namespace: "com.example",
    profiles: [],
    constellation: feeds ? { enabled: true } : false,
    collections: feeds
      ? { event: { collection: EVENT }, follow: { collection: FOLLOW, discover: false } }
      : { event: { collection: EVENT } },
    ...(feeds ? { feeds: { home: { targets: ["event"] } } } : {}),
    // The fallback to the PLC directory uses the real `fetch`, whatever the
    // tests stub. Nothing here may reach the network.
    networkOverrides: {
      resolver: {
        resolve: async () => {
          throw new Error("no network in tests");
        },
      },
    },
    logger: { log: push, warn: push, error: push },
  });
  const summary = () => {
    const line = lines.filter((entry) => entry.startsWith("[ingest] cycle summary ")).at(-1);
    return line ? JSON.parse(line.slice(line.indexOf("{"))) : undefined;
  };
  return { config, lines, summary };
}

const author = (n: number) => `did:plc:${String(n).padStart(24, "a")}`;
const commit = (seq: number, did: string) => ({
  kind: "commit" as const,
  seq,
  time_us: seq,
  did,
  commit: {
    rev: String(seq).padStart(13, "0"),
    collection: EVENT,
    operation: "create" as const,
    rkey: `r${seq}`,
    cid: `bafy-${seq}`,
    record: { $type: EVENT, value: seq },
  },
});
/** `count` records, each by another author nobody has looked up yet. */
const byNewAuthors = (count: number) =>
  Array.from({ length: count }, (_, index) => commit(index + 1, author(index)));

interface Pace {
  /** Clock time of one database call. */
  dbMs?: number;
  /** Database calls after which every further one fails, per cycle. */
  dbLimit?: number;
}

/** Count every database call, let it take its time, or fail it over a limit. */
function metered(inner: Database, pace: Pace, tally: { db: number; identitySelects: number }): Database {
  const raw = new WeakMap<object, Statement>();
  const call = () => {
    if (++tally.db > (pace.dbLimit ?? Infinity)) throw new Error(LIMIT_ERROR);
    vi.setSystemTime(Date.now() + (pace.dbMs ?? 0));
  };
  const wrap = (statement: Statement, sql: string): Statement => {
    const refresh = sql.startsWith("SELECT did, handle, pds, resolved_at, attempted_at FROM identities WHERE did IN");
    const wrapped: Statement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      run: async () => (call(), statement.run()),
      all: async <T,>() => {
        call();
        if (refresh) tally.identitySelects++;
        return statement.all<T>();
      },
      first: async <T,>() => (call(), statement.first<T>()),
    };
    raw.set(wrapped, statement);
    return wrapped;
  };
  return {
    dialect: inner.dialect,
    prepare: (sql) => wrap(inner.prepare(sql), sql),
    batch: async (statements) => (call(), inner.batch(statements.map((s) => raw.get(s)!))),
  };
}

/** The resolver and Constellation, answering after `fetchMs` on the clock. */
function network(options: { fetchMs?: number } = {}) {
  const seen = { fetches: 0, identity: 0, constellation: 0 };
  vi.stubGlobal("fetch", async (input: unknown) => {
    seen.fetches++;
    // A request takes its latency from when it starts, so requests that are
    // open at the same time overlap instead of adding up.
    const due = Date.now() + (options.fetchMs ?? 0);
    await new Promise((resolve) => setImmediate(resolve));
    vi.setSystemTime(Math.max(Date.now(), due));
    const url = new URL(String((input as { url?: string })?.url ?? input));
    const did = url.searchParams.get("identifier");
    if (did) {
      seen.identity++;
      return Response.json({ did, handle: `h${did.slice(-6)}.test`, pds: "https://pds.test" });
    }
    seen.constellation++;
    return Response.json({ links: [] });
  });
  return seen;
}

const count = async (db: Database, sql: string) =>
  Number((await db.prepare(sql).first<{ n: number }>())!.n);

interface Tick {
  cursor: number;
  stored: number;
  identities: number;
  dbCalls: number;
  identitySelects: number;
  fetches: number;
  seconds: number;
  stop?: string;
  lookups?: number;
  skipped?: number;
  /** What the cycle counted against its budget of requests. */
  requests?: number;
  error?: string;
}

/** One cycle a minute until the stream is stored. */
async function cycles(options: {
  feeds?: boolean;
  events: typeof source.events;
  pace?: Pace;
  fetchMs?: number;
  budget?: Parameters<typeof runIngestCycle>[2];
  inner?: Database;
  max?: number;
}) {
  const { config, summary } = setup(options.feeds ?? false);
  const inner = options.inner ?? createTestDb();
  await initSchema(inner, config);
  source.events = options.events;
  const end = options.events.at(-1)!.seq;
  const seen = network({ fetchMs: options.fetchMs });
  const ticks: Tick[] = [];
  for (let run = 0; run < (options.max ?? 60); run++) {
    const start = Math.max(Date.now(), T0 + run * 60_000);
    vi.setSystemTime(start);
    const tally = { db: 0, identitySelects: 0 };
    const fetchesBefore = seen.fetches;
    const before = summary();
    const error = await runIngestCycle(metered(inner, options.pace ?? {}, tally), config, options.budget, {
      ...createIngestState(),
      schemaInitialized: true,
    }).then(() => undefined, (reason) => String(reason));
    const logged = summary() === before ? undefined : summary();
    ticks.push({
      cursor: Number(await getLastCursor(inner)),
      stored: await count(inner, "SELECT COUNT(*) AS n FROM records_event"),
      identities: await count(inner, "SELECT COUNT(*) AS n FROM identities WHERE handle IS NOT NULL"),
      dbCalls: tally.db,
      identitySelects: tally.identitySelects,
      fetches: seen.fetches - fetchesBefore,
      seconds: Math.round((Date.now() - start) / 100) / 10,
      stop: logged?.stop_reason,
      lookups: logged?.identity_lookups,
      skipped: logged?.identity_lookups_skipped,
      requests: logged?.requests,
      ...(error ? { error } : {}),
    });
    if (ticks.at(-1)!.cursor === end) break;
  }
  return { ticks, inner, config };
}

const evidence: Record<string, unknown> = {};
const report = (name: string, ticks: Tick[]) => {
  evidence[name] = ticks.length > 3 ? [ticks[0], ticks[1], `... ${ticks.length} cycles`, ticks.at(-1)] : ticks;
};

describe.skipIf(TEST_POSTGRES)("follow-up work of a scheduled cycle", () => {
  beforeEach(() => {
    source.events = [];
    __resetPdsCachesForTests();
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe.each([
    ["feeds off", false],
    ["feeds on", true],
  ] as const)("2,000 records by 2,000 new authors, %s", (name, feeds) => {
    it("a lookup of 100 ms: the requests bound a cycle, and everyone saved is looked up", async () => {
      const { ticks } = await cycles({ feeds, events: byNewAuthors(2_000), fetchMs: 100, pace: { dbMs: 5 } });
      report(`new authors, ${name}, fetch 100 ms, database call 5 ms`, ticks);
      // A new author costs a bit over two requests, with feeds and no follower
      // a bit over three. A cycle goes on, in the end with a smaller part,
      // while its 800 cover the next author at what one may cost: 3, and 13
      // with feeds, where 12 more are kept for pruning the feeds.
      const perCycle = feeds ? [230, 235] : [370, 376];
      expect(ticks).toHaveLength(feeds ? 9 : 6);
      let before = 0;
      for (const tick of ticks) {
        expect(tick.error).toBeUndefined();
        const cursor = tick.cursor;
        if (cursor < 2_000) {
          expect(cursor - before).toBeGreaterThanOrEqual(perCycle[0]!);
          expect(cursor - before).toBeLessThanOrEqual(perCycle[1]!);
        }
        before = cursor;
        expect(tick).toMatchObject({
          stored: cursor,
          // Nobody whose record is saved is left without a lookup.
          identities: cursor,
          skipped: 0,
          stop: cursor < 2_000 ? "requests" : "idle",
        });
        // What the cycle counted is what was made: database calls, fetches,
        // and two for the connection.
        expect(tick.requests).toBe(tick.dbCalls + tick.fetches + 2);
        expect(tick.requests).toBeLessThanOrEqual(DEFAULT_SCHEDULED_INGEST_REQUESTS);
        expect(tick.seconds).toBeLessThan(55);
      }
    });

    it("it is the requests, not a number of authors: with more of them a cycle saves more", async () => {
      const { ticks } = await cycles({ feeds, events: byNewAuthors(2_000), budget: { maxRequests: 10_000 } });
      report(`new authors, ${name}, no latency, 10,000 requests`, ticks);
      // All 2,000 in one cycle, each looked up.
      expect(ticks).toEqual([
        expect.objectContaining({
          cursor: 2_000, stored: 2_000, identities: 2_000, lookups: 2_000, skipped: 0,
          fetches: feeds ? 4_000 : 2_000, stop: "idle",
        }),
      ]);
      expect(ticks[0]!.requests).toBe(ticks[0]!.dbCalls + ticks[0]!.fetches + 2 * 2);
    });

    it("lookups that answer at once do not make a cycle take more than its requests", async () => {
      const { ticks } = await cycles({
        feeds,
        events: byNewAuthors(2_000),
        pace: { dbLimit: DEFAULT_SCHEDULED_INGEST_REQUESTS },
      });
      report(`new authors, ${name}, no latency, as many database calls allowed as requests`, ticks);
      for (const tick of ticks) {
        expect(tick.error).toBeUndefined();
        expect(tick.requests).toBeLessThanOrEqual(DEFAULT_SCHEDULED_INGEST_REQUESTS);
        expect(tick.identities).toBe(tick.stored);
      }
    });

    it("50 database calls a cycle: every cycle fails visibly and still moves on", async () => {
      const { ticks, inner } = await cycles({ feeds, events: byNewAuthors(400), pace: { dbLimit: 50 } });
      report(`400 new authors, ${name}, 50 database calls a cycle`, ticks);
      let previous = 0;
      for (const tick of ticks) {
        expect(tick.cursor).toBeGreaterThan(previous);
        previous = tick.cursor;
        expect(tick.stored).toBe(tick.cursor);
        // Either the cycle throws, or it logs how many lookups did not work.
        if (!tick.error) expect(tick.stop).toBeDefined();
        else expect(tick.error).toContain(LIMIT_ERROR);
      }
      expect(ticks.at(-1)!.cursor).toBe(400);
      expect(ticks.some((tick) => tick.error)).toBe(true);
      // A lookup whose result could not be saved leaves no row, so it is made
      // again with the author's next record. None is marked as failed for a day.
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities WHERE handle IS NULL")).toBe(0);
    });
  });

  it("slow lookups: none starts after the deadline, and the author is looked up later", async () => {
    const events = byNewAuthors(120);
    const first = await cycles({ events, fetchMs: 4_900, max: 1 });
    report("new authors, fetch 4.9 s, one cycle", first.ticks);
    const [tick] = first.ticks;
    // The first part is saved. Its 50 lookups, four at a time, would take 64 s,
    // and the cycle has 55 s in all.
    expect(tick).toMatchObject({ cursor: 50, stored: 50, stop: "save-time" });
    expect(tick!.lookups! + tick!.skipped!).toBe(50);
    expect(tick!.skipped).toBeGreaterThan(0);
    expect(tick!.identities).toBe(tick!.lookups);
    expect(tick!.seconds).toBeLessThanOrEqual(55 + 5);

    // The 50th author was skipped. Nothing was saved for it, so its next record
    // brings the lookup.
    const skipped = author(49);
    expect(
      await first.inner.prepare("SELECT 1 FROM identities WHERE did = ?").bind(skipped).first(),
    ).toBeNull();
    vi.setSystemTime(T0 + 10 * 60_000);
    const later = await cycles({
      inner: first.inner,
      events: [...events, commit(121, skipped)],
      fetchMs: 100,
    });
    expect(later.ticks.at(-1)!.cursor).toBe(121);
    expect(
      await first.inner.prepare("SELECT handle FROM identities WHERE did = ?").bind(skipped).first(),
    ).toEqual({ handle: expect.stringContaining(".test") });
  });

  it("a lookup that hangs is cut off, and nothing is saved for it", async () => {
    vi.useRealTimers();
    const db = createTestDb();
    const { config } = setup(false);
    await initSchema(db, config);
    let fetches = 0;
    vi.stubGlobal("fetch", (_input: unknown, init?: { signal?: AbortSignal }) => {
      fetches++;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    });
    const lookups = { deadline: Date.now() + 150, made: 0, skipped: 0, failed: 0 };
    const started = Date.now();
    await refreshStaleIdentities(db, Array.from({ length: 10 }, (_, n) => author(n)), config, lookups);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The four that were open are cut off, and no other starts.
    expect(lookups).toMatchObject({ made: 4, failed: 4, skipped: 6, resolverSlow: true });
    expect(fetches).toBe(4);
    expect(await count(db, "SELECT COUNT(*) AS n FROM identities")).toBe(0);
  });

  it("after one lookup is cut off, a cycle starts no more: the resolver is slow", async () => {
    // Simulated: a request that hangs ends when its signal would fire, at 5 s.
    const { config, summary } = setup(false);
    const inner = createTestDb();
    await initSchema(inner, config);
    source.events = byNewAuthors(300);
    let fetches = 0;
    vi.stubGlobal("fetch", async (_input: unknown, init?: { signal?: AbortSignal }) => {
      fetches++;
      const due = Date.now() + 5_000;
      await new Promise((resolve) => setImmediate(resolve));
      vi.setSystemTime(Math.max(Date.now(), due));
      const reason = new Error("timed out");
      Object.defineProperty(init!.signal!, "aborted", { value: true });
      Object.defineProperty(init!.signal!, "reason", { value: reason });
      throw reason;
    });
    const started = Date.now();
    await runIngestCycle(inner, config);
    // All records are saved, after one wait of 5 s. The lookups are left for
    // the authors' next records or profile reads.
    expect(Number(await getLastCursor(inner))).toBe(300);
    expect(Date.now() - started).toBe(5_000);
    expect(fetches).toBe(4);
    expect(summary()).toMatchObject({
      stop_reason: "idle",
      identity_lookups: 4,
      identity_lookups_skipped: 296,
      identity_refresh_failures: 4,
    });
    expect(await count(inner, "SELECT COUNT(*) AS n FROM identities")).toBe(0);
  });

  it("looks up four authors at a time", async () => {
    vi.useRealTimers();
    const db = createTestDb();
    const { config } = setup(false);
    await initSchema(db, config);
    let open = 0;
    let most = 0;
    vi.stubGlobal("fetch", async (input: unknown) => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 40));
      open--;
      const did = new URL(String(input)).searchParams.get("identifier");
      return Response.json({ did, handle: `h${did!.slice(-6)}.test`, pds: "https://pds.test" });
    });
    const lookups = { deadline: Date.now() + 30_000, made: 0, skipped: 0, failed: 0 };
    const started = Date.now();
    await refreshStaleIdentities(db, Array.from({ length: 20 }, (_, n) => author(n)), config, lookups);
    expect(most).toBe(4);
    // One after the other they would take 800 ms.
    expect(Date.now() - started).toBeLessThan(600);
    expect(lookups).toMatchObject({ made: 20, failed: 0, skipped: 0 });
    expect(await count(db, "SELECT COUNT(*) AS n FROM identities WHERE handle IS NOT NULL")).toBe(20);

    // Without bounds, as the long-lived process calls it: one at a time.
    most = 0;
    await refreshStaleIdentities(db, Array.from({ length: 5 }, (_, n) => author(100 + n)), config);
    expect(most).toBe(1);
  });

  it("authors with a fresh identity cost one read for the cycle, and no fetch", async () => {
    const inner = createTestDb();
    const { config } = setup(false);
    await initSchema(inner, config);
    for (let n = 0; n < 30; n++) {
      await inner
        .prepare("INSERT INTO identities (did, handle, pds, resolved_at, attempted_at) VALUES (?, ?, ?, ?, ?)")
        .bind(author(n), `known${n}.test`, "https://pds.test", T0, T0)
        .run();
    }
    const events = Array.from({ length: 2_000 }, (_, index) => commit(index + 1, author(index % 30)));
    const { ticks } = await cycles({ inner, events });
    report("2,000 records by 30 known authors", ticks);
    // The second read finds the source at its end.
    expect(ticks).toEqual([
      expect.objectContaining({ cursor: 2_000, stored: 2_000, fetches: 0, lookups: 0, identitySelects: 1, stop: "idle" }),
    ]);
  });

  it.each([
    [250, [250, 500, 600]],
    [2_000, [600]],
  ])("an explicit cap of %i is a ceiling: with requests for it a cycle saves that many new authors", async (maxCandidates, cursors) => {
    const { ticks } = await cycles({
      events: byNewAuthors(600),
      budget: { maxDrainMs: 20_000, maxCandidates, maxRequests: 10_000 },
    });
    report(`600 new authors, explicit cap ${maxCandidates}, 10,000 requests`, ticks);
    expect(ticks.map((tick) => tick.cursor)).toEqual(cursors);
    for (const tick of ticks) expect(tick.identities).toBe(tick.stored);
  });

  it.each([
    // 250 new authors are within the default requests, as they were before.
    [250, [250, 500, 600]],
    // 2,000 are not: the requests end the cycle after 373.
    [2_000, [373, 600]],
  ])("an explicit cap of %i with the default requests", async (maxCandidates, cursors) => {
    const { ticks } = await cycles({ events: byNewAuthors(600), budget: { maxDrainMs: 20_000, maxCandidates } });
    report(`600 new authors, explicit cap ${maxCandidates}`, ticks);
    expect(ticks.map((tick) => tick.cursor)).toEqual(cursors);
    for (const tick of ticks) expect(tick.identities).toBe(tick.stored);
  });

  it("a cycle that fails keeps the lookups of the parts before", async () => {
    const { ticks } = await cycles({ events: byNewAuthors(200), pace: { dbLimit: 150 }, max: 1 });
    report("200 new authors, 150 database calls, one cycle", ticks);
    const [tick] = ticks;
    expect(tick!.error).toContain(LIMIT_ERROR);
    expect(tick!.stored).toBeGreaterThanOrEqual(100);
    // Every part but the one the limit fell into has its authors looked up.
    expect(tick!.identities).toBeGreaterThanOrEqual(tick!.stored - 50);
  });

  it("prints what was measured", () => {
    process.stdout.write(`[scheduled-ingest-followup] ${JSON.stringify(evidence)}\n`);
  });
});
