import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What a scheduled cycle does for the authors of its records, beside storing
// them. With the records, in their transaction: an identity row for each
// author that has none.
// After the cycle has saved, in the time that is left: the lookup of handle
// and PDS. This file runs the real
// lookups against a stubbed network and looks at what a cycle that is slow,
// fails or is cut off leaves behind, and at how the next one goes on.
//
// Time is simulated: only the clock moves. Database state and the numbers of
// calls are real, on a local database.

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
  type Database,
  type Statement,
} from "../src/index";
import { runIngestCycle } from "./scheduled-cycle";
import { __resetPdsCachesForTests } from "../src/core/client";
import { refreshStaleIdentities } from "../src/core/identity";
import { resolveProfiles } from "../src/core/router/profiles";
import { TEST_POSTGRES, createTestDb } from "./helpers";
import { virtualLatency } from "./virtual-latency";

const EVENT = "com.example.event";
const T0 = Date.parse("2026-12-25T00:00:00Z");
const LIMIT_ERROR = "Too many API requests by single worker invocation.";

function setup(extra: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const push = (...values: unknown[]) => void lines.push(values.map(String).join(" "));
  const config = resolveConfig({
    namespace: "com.example",
    profiles: [],
    // The fallback to the PLC directory uses the real `fetch`, whatever the
    // tests stub. Nothing here may reach the network.
    networkOverrides: {
      resolver: {
        resolve: async () => {
          throw new Error("no network in tests");
        },
      },
    },
    collections: { event: { collection: EVENT } },
    ...extra,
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

interface Net {
  fetchMs?: number;
  /** What the resolver does. */
  identity?: "answers" | "hangs" | "fails";
}

/** The resolver, answering after `fetchMs` on the clock. */
function network(options: Net = {}) {
  const seen = { fetches: 0, identity: 0 };
  // A request takes its latency from when it starts, so requests that are
  // open at the same time overlap, and the fastest ends first.
  const elapse = virtualLatency();
  vi.stubGlobal("fetch", async (input: unknown, init?: { signal?: AbortSignal }) => {
    seen.fetches++;
    const url = new URL(String((input as { url?: string })?.url ?? input));
    const did = url.searchParams.get("identifier");
    if (did) {
      seen.identity++;
      if (options.identity === "hangs") {
        // Ends when its signal would fire, after 5 s.
        await elapse(5_000);
        const reason = new Error("timed out");
        Object.defineProperty(init!.signal!, "aborted", { value: true });
        Object.defineProperty(init!.signal!, "reason", { value: reason });
        throw reason;
      }
      await elapse(options.fetchMs ?? 0);
      if (options.identity === "fails") return new Response("{}", { status: 404 });
      return Response.json({ did, handle: `h${did.slice(-6)}.test`, pds: "https://pds.test" });
    }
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
  summary?: Record<string, any>;
  error?: string;
}

/** One cycle a minute until the stream is stored. */
async function cycles(options: {
  events: typeof source.events;
  pace?: Pace;
  net?: Net;
  /** Change the network or the pace before a cycle (0 is the first). */
  before?: (run: number, net: Net, pace: Pace) => void;
  budget?: Parameters<typeof runIngestCycle>[2];
  inner?: Database;
  max?: number;
  /** Go on after the stream is stored, for this many cycles in all. */
  exactly?: number;
  config?: Record<string, unknown>;
}) {
  const { config, summary, lines } = setup(options.config);
  const inner = options.inner ?? createTestDb();
  await initSchema(inner, config);
  source.events = options.events;
  const end = options.events.at(-1)!.seq;
  const net = { ...options.net };
  const pace = { ...options.pace };
  const seen = network(net);
  const ticks: Tick[] = [];
  for (let run = 0; run < (options.exactly ?? options.max ?? 60); run++) {
    options.before?.(run, net, pace);
    const start = Math.max(Date.now(), T0 + run * 60_000);
    vi.setSystemTime(start);
    const tally = { db: 0, identitySelects: 0 };
    const fetchesBefore = seen.fetches;
    const before = summary();
    const error = await runIngestCycle(metered(inner, pace, tally), config, options.budget, {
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
      summary: logged,
      ...(error ? { error } : {}),
    });
    if (!options.exactly && ticks.at(-1)!.cursor === end) break;
  }
  return { ticks, inner, config, seen, lines };
}

const evidence: Record<string, unknown> = {};

// Whole cycles with thousands of real database calls: seconds on a busy
// machine. A test that timed out would go on and move the clock of the next.
vi.setConfig({ testTimeout: 300_000 });
const report = (name: string, ticks: Tick[]) => {
  const short = ticks.map(({ summary, ...tick }) => tick);
  evidence[name] = short.length > 4 ? [short[0], short[1], `... ${short.length} cycles`, short.at(-1)] : short;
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

  describe("2,000 records by 2,000 new authors", () => {
    it("a lookup of 100 ms: one cycle stores them all, and the lookups take the cycles after", async () => {
      const { ticks, seen } = await cycles({
        events: byNewAuthors(2_000), net: { fetchMs: 100 }, pace: { dbMs: 5 }, exactly: 4,
      });
      report(`new authors, fetch 100 ms, database call 5 ms`, ticks);
      const [first] = ticks;
      expect(first).toMatchObject({ cursor: 2_000, stored: 2_000, stop: "idle" });
      expect(first!.error).toBeUndefined();
      // Saving 2,000 records took a few seconds; the rest of the 50 went into
      // lookups, four at a time.
      expect(first!.seconds).toBeGreaterThan(49);
      expect(first!.seconds).toBeLessThanOrEqual(50.2);
      expect(first!.lookups! + first!.skipped!).toBe(2_000);
      expect(first!.identities).toBe(first!.lookups);
      expect(first!.lookups).toBeGreaterThan(1_200);
      // The cycles after find nothing to read and end at once.
      for (const tick of ticks.slice(1)) expect(tick.seconds).toBeLessThan(1);
    });

    it("lookups that answer at once: all in the cycle that stored the records", async () => {
      const { ticks } = await cycles({ events: byNewAuthors(2_000) });
      report(`new authors, no latency`, ticks);
      expect(ticks).toEqual([
        expect.objectContaining({
          cursor: 2_000, stored: 2_000, identities: 2_000, lookups: 2_000, skipped: 0,
          fetches: 2_000, stop: "idle",
        }),
      ]);
      expect(ticks[0]!.dbCalls).toBeLessThan(2_000 * 1.2);
    });

    it("20 database calls a cycle: every cycle fails visibly and still moves on", async () => {
      const { ticks, inner } = await cycles({ events: byNewAuthors(400), pace: { dbLimit: 20 } });
      report(`400 new authors, 20 database calls a cycle`, ticks);
      let previous = 0;
      for (const tick of ticks) {
        expect(tick.cursor).toBeGreaterThan(previous);
        previous = tick.cursor;
        expect(tick.stored).toBe(tick.cursor);
        // The cycle throws when a batch cannot be saved. What fails after
        // saving does not throw: the summary says what did not work.
        if (tick.error) expect(tick.error).toContain(LIMIT_ERROR);
        else expect(tick.summary!.identity_refresh_failures + tick.summary!.diagnostic_samples.length).toBeGreaterThan(0);
      }
      expect(ticks.at(-1)!.cursor).toBe(400);
      expect(ticks.some((tick) => tick.error)).toBe(true);
      // What a cycle that failed saved is whole: every stored author has its
      // identity row.
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities")).toBe(400);
      // None is marked as looked up without having been: the next record of
      // the author, or a read, looks again.
      expect(
        await count(inner, "SELECT COUNT(*) AS n FROM identities WHERE handle IS NULL AND COALESCE(attempted_at, resolved_at) > 0"),
      ).toBe(0);
    });
  });

  describe("the identity row of a new author", () => {
    it("is saved in the transaction of its record, and rolls back with it", async () => {
      const { config } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      source.events = byNewAuthors(120);
      network({ identity: "hangs" });
      // The third transaction fails: 100 records, and exactly their authors.
      let batches = 0;
      const failing: Database = {
        dialect: inner.dialect,
        prepare: (sql) => inner.prepare(sql),
        batch: async (statements) => {
          if (++batches === 3) throw new Error("injected: failed before commit");
          return inner.batch(statements);
        },
      };
      await expect(
        runIngestCycle(failing, config, {}, { ...createIngestState(), schemaInitialized: true }),
      ).rejects.toThrow("injected");
      expect(Number(await getLastCursor(inner))).toBe(100);
      expect(await count(inner, "SELECT COUNT(*) AS n FROM records_event")).toBe(100);
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities")).toBe(100);
      expect(
        await inner.prepare("SELECT handle, pds, resolved_at, attempted_at FROM identities WHERE did = ?").bind(author(0)).first(),
      ).toEqual({ handle: null, pds: null, resolved_at: 0, attempted_at: null });
    });

    it("the resolver hangs: records are saved after one wait, everyone is known, and a later record brings the lookup", async () => {
      const events = byNewAuthors(300);
      const first = await cycles({ events, net: { identity: "hangs" }, max: 1 });
      report("300 new authors, the resolver hangs", first.ticks);
      // All records are saved at once. Then the four lookups that were open are
      // cut off after 5 s, and no other starts: the resolver is slow.
      expect(first.ticks[0]).toMatchObject({
        cursor: 300, stored: 300, stop: "idle", seconds: 5, fetches: 4, lookups: 4, skipped: 296, identities: 0,
      });
      expect(first.ticks[0]!.summary).toMatchObject({ identity_refresh_failures: 4 });
      expect(await count(first.inner, "SELECT COUNT(*) AS n FROM identities")).toBe(300);

      // Ten minutes later one of them writes again, and the resolver answers.
      vi.setSystemTime(T0 + 10 * 60_000);
      const later = await cycles({ inner: first.inner, events: [...events, commit(301, author(49))], net: { fetchMs: 100 } });
      expect(later.ticks.at(-1)).toMatchObject({ cursor: 301, lookups: 1, fetches: 1 });
      expect(
        await first.inner.prepare("SELECT handle, pds FROM identities WHERE did = ?").bind(author(49)).first(),
      ).toEqual({ handle: expect.stringContaining(".test"), pds: "https://pds.test" });
    });

    it("a profile read looks an author up that the cycle did not get to", async () => {
      const profiles = { profiles: [{ collection: "com.example.profile" }] };
      const first = await cycles({ events: byNewAuthors(60), net: { identity: "hangs" }, max: 1, config: profiles });
      expect(first.ticks[0]).toMatchObject({ stored: 60, identities: 0 });
      const { config } = setup(profiles);
      vi.useRealTimers();
      vi.stubGlobal("fetch", async (input: unknown) => {
        const url = new URL(String(input));
        const did = url.searchParams.get("identifier");
        if (did) return Response.json({ did, handle: `h${did.slice(-6)}.test`, pds: "https://pds.test" });
        // The profile record itself: there is none.
        return Response.json({ error: "RecordNotFound" }, { status: 400 });
      });
      const result = await resolveProfiles(first.inner, config, [author(7)]);
      expect(result[author(7)]).toEqual([expect.objectContaining({ did: author(7), handle: "haaaaa7.test" })]);
    });

    it("makes the author known at once: an account event in the next cycle is stored, without a lookup", async () => {
      const deactivate = (seq: number, did: string) => ({
        kind: "account" as const, seq, time_us: seq, did, account: { did, active: false, status: "deactivated" },
      });
      // A database without the record tables would have nothing else to know
      // the actor by, so look at the row itself.
      const first = await cycles({ events: byNewAuthors(3), net: { identity: "hangs" }, max: 1 });
      const later = await cycles({
        inner: first.inner,
        events: [...byNewAuthors(3), deactivate(4, author(1)), deactivate(5, author(999))],
        net: { identity: "hangs" },
      });
      expect(later.ticks.at(-1)!.cursor).toBe(5);
      const rows = await first.inner.prepare("SELECT did, active FROM account_state").all<{ did: string; active: number }>();
      // The stranger's event is dropped, as before.
      expect(rows.results).toEqual([{ did: author(1), active: 0 }]);
    });

    it("an existing identity is left as it is", async () => {
      const inner = createTestDb();
      const { config } = setup();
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
      // One read of the identities for the cycle, and no fetch.
      expect(ticks).toEqual([
        expect.objectContaining({ cursor: 2_000, stored: 2_000, fetches: 0, lookups: 0, identitySelects: 1, stop: "idle" }),
      ]);
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities WHERE handle LIKE 'known%' AND resolved_at = " + T0)).toBe(30);
    });

    it("an author on an excluded PDS gets neither a record nor a row", async () => {
      const excluded = { excludeRepos: { pds: ["pds.test"] } };
      const { ticks, inner } = await cycles({ events: byNewAuthors(60), config: excluded });
      expect(ticks.at(-1)).toMatchObject({ cursor: 60, stored: 0 });
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities")).toBe(0);
    });

    it("with a PDS rule, an author whose PDS cannot be found is admitted as before, without a row", async () => {
      const excluded = { excludeRepos: { pds: ["other.test"] } };
      const { ticks, inner } = await cycles({ events: byNewAuthors(60), config: excluded, net: { identity: "fails" } });
      // Admitted undecided. It may be on an excluded PDS, so nothing is saved
      // for it until a lookup says where it is.
      expect(ticks.at(-1)).toMatchObject({ cursor: 60, stored: 60 });
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities WHERE pds IS NULL AND resolved_at = 0 AND attempted_at IS NULL")).toBe(0);
    });

    it("with a PDS rule, an author on another PDS gets its row with the record", async () => {
      const excluded = { excludeRepos: { pds: ["other.test"] } };
      const { ticks, inner } = await cycles({ events: byNewAuthors(60), config: excluded });
      expect(ticks.at(-1)).toMatchObject({ cursor: 60, stored: 60, identities: 60 });
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities")).toBe(60);
    });
  });

  // Found in review of 04f510d: a cycle hands all its authors over at once,
  // and the helper read the identities of all of them before it looked at the
  // clock. 20,000 authors with 10 s left and 110 ms a read: 400 reads, 44 s.
  describe("a long list of authors and little time", () => {
    const many = Array.from({ length: 20_000 }, (_, n) => author(n));
    const slowReads = (inner: Database, tally: { db: number; identitySelects: number }) => metered(inner, { dbMs: 110 }, tally);

    it("the deadline is checked before every read of identities", async () => {
      const { config } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      const seen = network();
      const tally = { db: 0, identitySelects: 0 };
      const lookups = { deadline: Date.now() + 10_000, made: 0, skipped: 0, failed: 0 };
      const started = Date.now();
      await refreshStaleIdentities(slowReads(inner, tally), many, config, lookups);
      // What is under way when the time is up may finish: a read, or the four
      // writes of the lookups that are open. On this clock they add up.
      expect(Date.now() - started).toBeLessThanOrEqual(10_000 + 6 * 110);
      expect(tally.identitySelects).toBeLessThan(95);
      // And the time went into lookups from the first read on, not only reads.
      expect(lookups.made).toBeGreaterThan(40);
      expect(seen.identity).toBe(lookups.made);
      expect(lookups.made + lookups.skipped).toBe(20_000);
      expect(await count(inner, "SELECT COUNT(*) AS n FROM identities WHERE handle IS NOT NULL")).toBe(lookups.made);
    });

    it("authors whose identity is fresh cost reads until the deadline and no more", async () => {
      const { config } = setup();
      const inner = createTestDb();
      await initSchema(inner, config);
      for (let n = 0; n < 20_000; n += 50) {
        await inner
          .prepare(`INSERT INTO identities (did, handle, resolved_at, attempted_at) VALUES ${Array(50).fill("(?, 'h.test', ?, ?)").join(", ")}`)
          .bind(...Array.from({ length: 50 }, (_, k) => [author(n + k), T0, T0]).flat())
          .run();
      }
      const seen = network();
      const tally = { db: 0, identitySelects: 0 };
      const lookups = { deadline: Date.now() + 10_000, made: 0, skipped: 0, failed: 0 };
      const started = Date.now();
      await refreshStaleIdentities(slowReads(inner, tally), many, config, lookups);
      expect(Date.now() - started).toBeLessThanOrEqual(10_000 + 110);
      expect(tally.identitySelects).toBe(91);
      expect(seen.identity).toBe(0);
      // What was not looked at any more is counted.
      expect(lookups).toMatchObject({ made: 0, skipped: 20_000 - 91 * 50 });
    });

    it("a cycle with thousands of new authors and a slow database ends with its deadline", async () => {
      // A second a database call: reading and saving take the cycle to 40 s,
      // and the lookups of what it saved get the 10 s that are left.
      const { ticks } = await cycles({ events: byNewAuthors(2_000), pace: { dbMs: 1_000 }, net: { fetchMs: 100 }, max: 1 });
      report("2,000 new authors, database call 1 s, one cycle", ticks);
      const [tick] = ticks;
      expect(tick!.error).toBeUndefined();
      expect(tick).toMatchObject({ stop: "save-time", cursor: tick!.stored });
      expect(tick!.stored).toBeGreaterThanOrEqual(500);
      // What is under way at the deadline may finish: here up to four writes
      // of a second each, which add up on this clock. 04f510d read on for the
      // identities of every author first.
      expect(tick!.seconds).toBeLessThanOrEqual(55);
      expect(tick!.lookups).toBeGreaterThan(0);
    });

    it("a configured DID resolver that does not listen to the signal is not waited for", async () => {
      vi.useRealTimers();
      const db = createTestDb();
      const resolve = vi.fn(() => new Promise(() => {}));
      const { config } = setup({
        networkOverrides: { resolver: { resolve } },
      });
      await initSchema(db, config);
      // The resolver service has no answer, so the directory is asked: never answers.
      vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
      const lookups = { deadline: Date.now() + 200, made: 0, skipped: 0, failed: 0 };
      const started = Date.now();
      await refreshStaleIdentities(db, [author(1), author(2)], config, lookups);
      // Before, this never returned.
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(lookups).toMatchObject({ made: 2, failed: 2, resolverSlow: true });
    });
  });

  it("a lookup that hangs is cut off, and nothing is saved for it", async () => {
    vi.useRealTimers();
    const db = createTestDb();
    const { config } = setup();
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

  it("looks up four authors at a time", async () => {
    vi.useRealTimers();
    const db = createTestDb();
    const { config } = setup();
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

  it("prints what was measured", () => {
    process.stdout.write(`[scheduled-ingest-followup] ${JSON.stringify(evidence)}\n`);
  });
});
