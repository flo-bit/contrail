import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A live stream: records arrive at a steady rate, every one by an author nobody
// has looked up yet, and a cycle runs once a minute. The socket stays open, so
// a cycle reads for its whole drain window and has what is left of the minute to
// save. The question is whether ingestion keeps up, and how long a cycle takes.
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
  runIngestCycle,
  type Database,
  type Statement,
} from "../src/index";
import { __resetPdsCachesForTests } from "../src/core/client";
import { TEST_POSTGRES, createTestDb } from "./helpers";

const EVENT = "com.example.event";
const FOLLOW = "app.bsky.graph.follow";
const T0 = Date.parse("2026-12-25T00:00:00Z");
const MINUTE = 60_000;
/** `DEFAULT_SCHEDULED_INGEST_REQUESTS`, as a number so that this file also runs
 * on commits from before there was one. */
const DEFAULT_REQUESTS = 800;
const DRAIN_MS = 25_000;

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

/** The resolver and Constellation. `identityMs: "hangs"` never answers: such a
 * request ends when its abort signal would fire, after five seconds. */
function network(identityMs: number | "hangs", constellationMs: number) {
  const seen = { identity: 0, constellation: 0 };
  /** Requests that are open together end together, not one after the other. */
  const elapse = async (ms: number) => {
    const due = Date.now() + ms;
    await new Promise((resolve) => setImmediate(resolve));
    vi.setSystemTime(Math.max(Date.now(), due));
  };
  vi.stubGlobal("fetch", async (input: unknown, init?: { signal?: AbortSignal }) => {
    const url = new URL(String((input as { url?: string })?.url ?? input));
    const did = url.searchParams.get("identifier");
    if (!did) {
      seen.constellation++;
      await elapse(constellationMs);
      return Response.json({ links: [] });
    }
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
  feeds?: boolean;
  maxCandidates?: number;
  maxRequests?: number;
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
  /** The most a cycle counted against its budget of requests. */
  max_requests_a_cycle: number;
  /** The most connections to the source one cycle made. */
  max_reads_a_cycle: number;
  /** Saved records whose author has no identity at the end. */
  authors_without_identity: number;
  lookups_skipped: number;
  last_stop: string | undefined;
}

async function live(scenario: Scenario): Promise<Result> {
  const { rate, identityMs, feeds = false, maxCandidates, maxRequests, ticks = 30 } = scenario;
  const { config, summary } = setup(feeds);
  const inner = createTestDb();
  await initSchema(inner, config);
  const seen = network(identityMs, 100);
  source.events = Array.from({ length: rate * (ticks + 3) }, (_, index) =>
    commit(index + 1, author(index)),
  );
  let end = 0;
  source.live = { at: (seq) => T0 + (seq * MINUTE) / rate, end: () => end };

  const behind: number[] = [];
  const seconds: number[] = [];
  let maxDb = 0;
  let maxFetches = 0;
  let maxRequestsUsed = 0;
  let maxReads = 0;
  let skipped = 0;
  for (let tick = 1; tick <= ticks; tick++) {
    // The next cycle starts on the minute, or when the last one has ended.
    const start = Math.max(Date.now(), T0 + tick * MINUTE);
    vi.setSystemTime(start);
    end = start + DRAIN_MS;
    const tally = { db: 0 };
    const connectionsBefore = source.connections;
    const fetchesBefore = seen.identity + seen.constellation;
    await runIngestCycle(
      paced(inner, 5, tally),
      config,
      { ...(maxCandidates ? { maxCandidates } : {}), ...(maxRequests ? { maxRequests } : {}) },
      { ...createIngestState(), schemaInitialized: true },
    );
    const cursor = Number((await getLastCursor(inner)) ?? 0);
    const now = Date.now();
    seconds.push(Math.round((now - start) / 100) / 10);
    behind.push(Math.max(0, Math.floor(((now - T0) / MINUTE) * rate) - cursor));
    maxDb = Math.max(maxDb, tally.db);
    maxFetches = Math.max(maxFetches, seen.identity + seen.constellation - fetchesBefore);
    maxRequestsUsed = Math.max(maxRequestsUsed, summary()?.requests ?? 0);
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
    max_requests_a_cycle: maxRequestsUsed,
    max_reads_a_cycle: maxReads,
    authors_without_identity:
      (await count("SELECT COUNT(*) AS n FROM records_event")) -
      (await count("SELECT COUNT(*) AS n FROM identities WHERE handle IS NOT NULL")),
    lookups_skipped: skipped,
    last_stop: summary()?.stop_reason,
  };
}

const measured: Record<string, Result> = {};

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

  // Ingestion keeps up: the backlog after the 30th cycle is what it was after
  // the 5th, every cycle ends within its minute, and every author is looked up.
  // A new author costs two requests, with feeds three. With the default of 800
  // a cycle follows up on 350 of them, and with feeds on the 200 that 30 s are
  // enough for.
  it.each<[string, Scenario]>([
    ["60 a minute, lookup 100 ms", { rate: 60, identityMs: 100 }],
    ["150 a minute, lookup 100 ms", { rate: 150, identityMs: 100 }],
    ["200 a minute, lookup 100 ms", { rate: 200, identityMs: 100 }],
    ["150 a minute, lookup 100 ms, explicit cap 250", { rate: 150, identityMs: 100, maxCandidates: 250 }],
    ["100 a minute, lookup 100 ms, feeds", { rate: 100, identityMs: 100, feeds: true }],
    ["150 a minute, lookup 100 ms, feeds", { rate: 150, identityMs: 100, feeds: true }],
    ["300 a minute, lookup 100 ms", { rate: 300, identityMs: 100 }],
    ["200 a minute, lookup 100 ms, feeds", { rate: 200, identityMs: 100, feeds: true }],
  ])("%s: keeps up", async (name, scenario) => {
    const result = (measured[name] = await live(scenario));
    const [fifth, , thirtieth] = result.behind_after_cycle_5_15_30;
    expect(thirtieth).toBeLessThanOrEqual(fifth! + 10);
    expect(result.max_behind).toBeLessThan(scenario.rate);
    expect(result.max_cycle_seconds).toBeLessThan(60);
    expect(result).toMatchObject({ authors_without_identity: 0, lookups_skipped: 0 });
    // No cycle goes over its requests.
    expect(result.max_requests_a_cycle).toBeLessThanOrEqual(scenario.maxRequests ?? DEFAULT_REQUESTS);
    // At the live edge a cycle is one connection: no read follows one that
    // ended with the time to read.
    expect(result.max_reads_a_cycle).toBe(1);
  }, 120_000);

  it("450 a minute: more new authors than the default requests cover, so records wait", async () => {
    const name = "450 a minute, lookup 100 ms";
    const result = (measured[name] = await live({ rate: 450, identityMs: 100, ticks: 60 }));
    // It is the requests that end every cycle, at 350 authors, so the backlog
    // grows by about 100 a minute. No cycle goes over them, and whoever is
    // saved is looked up.
    expect(result.last_stop).toBe("requests");
    expect(result.max_cycle_seconds).toBeLessThan(60);
    expect(result).toMatchObject({ authors_without_identity: 0, lookups_skipped: 0 });
    expect(result.max_requests_a_cycle).toBeLessThanOrEqual(DEFAULT_REQUESTS);

    // With requests for them the same stream is kept up with.
    vi.setSystemTime(T0);
    const more = (measured[`${name}, 2,000 requests`] = await live({ rate: 450, identityMs: 100, maxRequests: 2_000 }));
    expect(more.max_behind).toBeLessThan(450);
    expect(more.behind_after_cycle_5_15_30[2]).toBeLessThanOrEqual(more.behind_after_cycle_5_15_30[0]! + 10);
  }, 120_000);

  it("100 a minute, the resolver hangs: records are saved, lookups are left for later", async () => {
    const result = (measured["100 a minute, the resolver hangs"] = await live({ rate: 100, identityMs: "hangs" }));
    const [fifth, , thirtieth] = result.behind_after_cycle_5_15_30;
    expect(thirtieth).toBeLessThanOrEqual(fifth! + 10);
    expect(result.max_behind).toBeLessThan(100);
    expect(result.max_cycle_seconds).toBeLessThan(60);
    // The requests that were open when the first was cut off, and no more.
    expect(result.max_fetches_a_cycle).toBeLessThanOrEqual(4);
    expect(result.lookups_skipped).toBeGreaterThan(0);
  }, 120_000);

  it("100 a minute, lookup 1 s: a cycle still ends within its minute, and the backlog stays bounded", async () => {
    const result = (measured["100 a minute, lookup 1 s"] = await live({ rate: 100, identityMs: 1_000, ticks: 60 }));
    expect(result.max_cycle_seconds).toBeLessThan(60);
    // Not more than a full read is ever waiting.
    expect(result.max_behind).toBeLessThan(2_100);
  }, 120_000);
});
