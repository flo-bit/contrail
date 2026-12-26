import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A live stream: records arrive at a steady rate, every one by an author nobody
// has looked up yet, and a cycle runs once a minute. The socket stays open, so
// a cycle reads for its whole time to read, saves, and then looks authors up
// in what is left of its deadline. The question is
// whether records keep up, how long a cycle takes, and what waits.
//
// Time is simulated: only the clock moves. A database call takes `dbMs`. A
// request takes its latency from when it starts, so requests that are open at
// the same time overlap. Database state and the numbers of calls are real, on a
// local database. This file uses only the public API and prints what it
// measured, so it also runs on earlier commits, where its guards fail.

const source = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown> & { seq: number }>,
  /** When the event with this seq happens, and when the socket is closed. */
  live: null as null | { at: (seq: number) => number; end: () => number },
  /** Connections made. */
  connections: 0,
}));

vi.mock("../src/core/jetstream-live", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/jetstream-live")>();
  class MockJetstreamSubscription {
    cursor: number;
    private readonly start: number;
    constructor(options: { cursor?: number }) {
      this.start = options.cursor ?? 0;
      this.cursor = this.start;
      source.connections++;
    }
    async *[Symbol.asyncIterator]() {
      for (const event of source.events) {
        if (event.seq <= this.start) continue;
        if (source.live) {
          // What has happened is sent at once, the rest as it happens.
          const at = source.live.at(event.seq);
          if (at >= source.live.end()) {
            vi.setSystemTime(Math.max(Date.now(), source.live.end()));
            return;
          }
          if (at > Date.now()) vi.setSystemTime(at);
        }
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
import { TEST_POSTGRES, createTestDb } from "./helpers";
import { virtualLatency } from "./virtual-latency";

const EVENT = "com.example.event";
const T0 = Date.parse("2026-12-25T00:00:00Z");
const MINUTE = 60_000;
/** The time a cycle reads by default, as a number so that this file also runs
 * on earlier commits. */
const DRAIN_MS = 25_000;

function setup() {
  const lines: string[] = [];
  const push = (...values: unknown[]) => void lines.push(values.map(String).join(" "));
  const config = resolveConfig({
    namespace: "com.example",
    profiles: [],
    collections: { event: { collection: EVENT } },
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
  return { config, summary };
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

/** Every database call takes `ms` on the clock, and is counted. */
function paced(inner: Database, ms: number, tally: { db: number }): Database {
  const raw = new WeakMap<object, Statement>();
  const call = () => {
    tally.db++;
    vi.setSystemTime(Date.now() + ms);
  };
  const wrap = (statement: Statement): Statement => {
    const wrapped: Statement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      run: async () => (call(), statement.run()),
      all: async <T,>() => (call(), statement.all<T>()),
      first: async <T,>() => (call(), statement.first<T>()),
    };
    raw.set(wrapped, statement);
    return wrapped;
  };
  return {
    dialect: inner.dialect,
    prepare: (sql) => wrap(inner.prepare(sql)),
    batch: async (statements) => (call(), inner.batch(statements.map((s) => raw.get(s)!))),
  };
}

/** The resolver. `identityMs: "hangs"` never answers: such a
 * request ends when its abort signal would fire, after five seconds. */
function network(identityMs: number | "hangs") {
  const seen = { identity: 0 };
  /** Requests that are open together overlap, and the fastest ends first. */
  const elapse = virtualLatency();
  vi.stubGlobal("fetch", async (input: unknown, init?: { signal?: AbortSignal }) => {
    const url = new URL(String((input as { url?: string })?.url ?? input));
    const did = url.searchParams.get("identifier");
    if (!did) throw new Error(`Unexpected request: ${url}`);
    seen.identity++;
    if (identityMs === "hangs") {
      await elapse(5_000);
      const reason = new Error("timed out");
      if (init?.signal) {
        Object.defineProperty(init.signal, "aborted", { value: true });
        Object.defineProperty(init.signal, "reason", { value: reason });
      }
      throw reason;
    }
    await elapse(identityMs);
    return Response.json({ did, handle: `h${did.slice(-6)}.test`, pds: "https://pds.test" });
  });
  return seen;
}

interface Scenario {
  /** New authors, and records, a minute. */
  rate: number;
  identityMs: number | "hangs";
  maxCandidates?: number;
  ticks?: number;
}

interface Result {
  /** Records that had arrived but were not saved when a cycle ended. */
  behind_after_cycle_5_15_30: number[];
  max_behind: number;
  cycle_seconds_5_15_30: number[];
  max_cycle_seconds: number;
  max_db_calls_a_cycle: number;
  max_fetches_a_cycle: number;
  /** The most connections to the source one cycle made. */
  max_reads_a_cycle: number;
  /** Saved records whose author has no identity at the end. */
  authors_without_identity: number;
  lookups_skipped: number;
  last_stop: string | undefined;
}

async function live(scenario: Scenario): Promise<Result> {
  const { rate, identityMs, maxCandidates, ticks = 30 } = scenario;
  const { config, summary } = setup();
  const inner = createTestDb();
  await initSchema(inner, config);
  const seen = network(identityMs);
  source.events = Array.from({ length: rate * (ticks + 3) }, (_, index) =>
    commit(index + 1, author(index)),
  );
  let end = 0;
  source.live = { at: (seq) => T0 + (seq * MINUTE) / rate, end: () => end };

  const behind: number[] = [];
  const seconds: number[] = [];
  let maxDb = 0;
  let maxFetches = 0;
  let maxReads = 0;
  let skipped = 0;
  for (let tick = 1; tick <= ticks; tick++) {
    // The next cycle starts on the minute, or when the last one has ended.
    const start = Math.max(Date.now(), T0 + tick * MINUTE);
    vi.setSystemTime(start);
    end = start + DRAIN_MS;
    const tally = { db: 0 };
    const connectionsBefore = source.connections;
    const fetchesBefore = seen.identity;
    await runIngestCycle(
      paced(inner, 5, tally),
      config,
      { ...(maxCandidates ? { maxCandidates } : {}) },
      { ...createIngestState(), schemaInitialized: true },
    );
    const cursor = Number((await getLastCursor(inner)) ?? 0);
    const now = Date.now();
    seconds.push(Math.round((now - start) / 100) / 10);
    behind.push(Math.max(0, Math.floor(((now - T0) / MINUTE) * rate) - cursor));
    maxDb = Math.max(maxDb, tally.db);
    maxFetches = Math.max(maxFetches, seen.identity - fetchesBefore);
    maxReads = Math.max(maxReads, source.connections - connectionsBefore);
    skipped += summary()?.identity_lookups_skipped ?? 0;
  }
  const count = async (sql: string) =>
    Number((await inner.prepare(sql).first<{ n: number }>())!.n);
  const pick = (values: number[]) => [4, 14, 29].filter((i) => i < values.length).map((i) => values[i]!);
  return {
    behind_after_cycle_5_15_30: pick(behind),
    max_behind: Math.max(...behind),
    cycle_seconds_5_15_30: pick(seconds),
    max_cycle_seconds: Math.max(...seconds),
    max_db_calls_a_cycle: maxDb,
    max_fetches_a_cycle: maxFetches,
    max_reads_a_cycle: maxReads,
    authors_without_identity:
      (await count("SELECT COUNT(*) AS n FROM records_event")) -
      (await count("SELECT COUNT(*) AS n FROM identities WHERE handle LIKE 'h%'")),
    lookups_skipped: skipped,
    last_stop: summary()?.stop_reason,
  };
}

const measured: Record<string, Result> = {};

// Thirty cycles with thousands of real database calls each. A test that times
// out would go on in the background and move the clock of the next one.
vi.setConfig({ testTimeout: 900_000 });

describe.skipIf(TEST_POSTGRES)("a live stream of new authors, one cycle a minute", () => {
  beforeEach(() => {
    source.events = [];
    source.live = null;
    source.connections = 0;
    __resetPdsCachesForTests();
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  afterAll(() => {
    for (const [name, result] of Object.entries(measured)) {
      process.stdout.write(`[scheduled-ingest-live] ${name} ${JSON.stringify(result)}\n`);
    }
  });

  const keepsUp = (result: Result, rate: number) => {
    const [fifth, , thirtieth] = result.behind_after_cycle_5_15_30;
    expect(thirtieth).toBeLessThanOrEqual(fifth! + 10);
    expect(result.max_behind).toBeLessThan(rate);
    // A cycle ends with its deadline of 50 s. A request that is open then may
    // take it a moment over.
    expect(result.max_cycle_seconds).toBeLessThan(52);
    // At the live edge a cycle is one connection: no read follows one that
    // ended with the time to read.
    expect(result.max_reads_a_cycle).toBe(1);
  };

  // Records keep up: the backlog after the 30th cycle is what it was after the
  // 5th, and every cycle ends within its minute. Here also every author is
  // looked up in the cycle that saved its record: after reading for 25 s and
  // saving, a cycle has about 24 s for that, four lookups at a time.
  it.each<[string, Scenario]>([
    ["60 a minute, lookup 100 ms", { rate: 60, identityMs: 100 }],
    ["150 a minute, lookup 100 ms", { rate: 150, identityMs: 100 }],
    ["200 a minute, lookup 100 ms", { rate: 200, identityMs: 100 }],
    ["150 a minute, lookup 100 ms, explicit cap 250", { rate: 150, identityMs: 100, maxCandidates: 250 }],
    ["300 a minute, lookup 100 ms", { rate: 300, identityMs: 100 }],
    ["450 a minute, lookup 100 ms", { rate: 450, identityMs: 100 }],
  ])("%s: keeps up, and everyone is looked up", async (name, scenario) => {
    const result = (measured[name] = await live(scenario));
    keepsUp(result, scenario.rate);
    expect(result).toMatchObject({ authors_without_identity: 0, lookups_skipped: 0 });
  });

  it.each<[string, Scenario]>([
    ["100 a minute, the resolver hangs", { rate: 100, identityMs: "hangs" }],
    ["100 a minute, lookup 1 s", { rate: 100, identityMs: 1_000 }],
    ["300 a minute, lookup 1 s", { rate: 300, identityMs: 1_000 }],
  ])("%s: records keep up all the same, and lookups are left for later", async (name, scenario) => {
    const result = (measured[name] = await live(scenario));
    keepsUp(result, scenario.rate);
    // A resolver that hangs costs the requests that were open when the first
    // was cut off, and no more.
    if (scenario.identityMs === "hangs") expect(result.max_fetches_a_cycle).toBeLessThanOrEqual(4);
    expect(result.lookups_skipped).toBeGreaterThan(0);
  });

});
