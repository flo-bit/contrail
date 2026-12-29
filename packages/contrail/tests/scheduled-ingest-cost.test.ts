import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown> & { seq: number }>,
  lookups: false,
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

vi.mock("../src/core/identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/identity")>();
  return {
    ...actual,
    refreshStaleIdentities: (...args: Parameters<typeof actual.refreshStaleIdentities>) =>
      source.lookups ? actual.refreshStaleIdentities(...args) : Promise.resolve(),
  };
});

import {
  getLastCursor,
  initSchema,
  resolveConfig,
  type Database,
  type Statement,
} from "../src/index";
import { runIngestCycle } from "./scheduled-cycle";
import { __resetPdsCachesForTests } from "../src/core/client";
import { TEST_CONFIG, TEST_POSTGRES, createTestDb } from "./helpers";

const EVENT = "community.lexicon.calendar.event";
const RSVP = "community.lexicon.calendar.rsvp";
const EVENTS = 12;
const STATUS = ["going", "interested", "notgoing"];

interface Summary {
  retained_candidates: number;
  candidates_superseded: number;
}

function setup() {
  const summaries: Summary[] = [];
  const config = resolveConfig({
    ...TEST_CONFIG,
    profiles: [],
    orderedSource: { source: "jetstream", epoch: "cost" },
    // The fallback to the PLC directory uses the real `fetch`. Nothing here may
    // reach the network.
    networkOverrides: {
      resolver: {
        resolve: async () => {
          throw new Error("no network in tests");
        },
      },
    },
    logger: {
      log(...values: unknown[]) {
        const line = values.map(String).join(" ");
        const at = line.indexOf("{");
        if (line.startsWith("[ingest] cycle summary ")) summaries.push(JSON.parse(line.slice(at)));
      },
      warn() {},
      error() {},
    },
  });
  return { config, summaries };
}

const eventUri = (n: number) => `at://did:plc:host${n}/${EVENT}/e${n}`;

type Authors = "new authors" | "one author";

/** Twelve events, then `count` answers to them: each by another person, or all
 * by one. After every 25th answer the stream carries what it carries for every
 * consumer: an account event and a handle change of someone this database does
 * not know. */
function answers(count: number, authors: Authors = "new authors") {
  let seq = 0;
  const commit = (did: string, collection: string, rkey: string, record: object) => ({
    kind: "commit" as const,
    seq: ++seq,
    time_us: seq,
    did,
    commit: {
      rev: String(seq).padStart(13, "0"),
      collection,
      operation: "create" as const,
      rkey,
      cid: `bafy-${rkey}-${seq}`,
      record: { $type: collection, ...record },
    },
  });
  const events: Array<Record<string, unknown> & { seq: number }> = Array.from(
    { length: EVENTS },
    (_, n) =>
      commit(`did:plc:host${n}`, EVENT, `e${n}`, {
        name: `Event ${n}`,
        mode: "community.lexicon.calendar.event#inperson",
        startsAt: "2027-01-03T12:00:00Z",
      }),
  );
  for (let i = 0; i < count; i++) {
    events.push(
      commit(authors === "one author" ? "did:plc:importer" : `did:plc:p${i}`, RSVP, `r${i}`, {
        subject: { uri: eventUri(i % EVENTS), cid: `bafy-e${i % EVENTS}` },
        status: `${RSVP}#${STATUS[i % 3]}`,
      }),
    );
    if (i % 25 !== 24) continue;
    const did = `did:plc:stranger${i}`;
    events.push(
      { kind: "account", seq: ++seq, time_us: seq, did, account: { did, active: false, status: "deactivated" } },
      { kind: "identity", seq: ++seq, time_us: seq, did, identity: { did, handle: `stranger${i}.test` } },
    );
  }
  return events;
}

interface Cost {
  cycles: number;
  /** Records stored by the first cycle. */
  firstCycle: number;
  roundTrips: number;
  fetches: number;
}
const newCost = (): Cost => ({
  cycles: 0, firstCycle: 0, roundTrips: 0, fetches: 0,
});

/** Count round trips. `failAt` rejects the n-th record transaction. */
function metered(inner: Database, cost: Cost, failAt?: number): Database {
  const sqlOf = new WeakMap<object, string>();
  const call = <T>(work: () => Promise<T>) => {
    cost.roundTrips++;
    return work();
  };
  const track = (statement: Statement, sql: string): Statement => {
    const tracked: Statement = {
      bind: (...values: unknown[]) => track(statement.bind(...values), sql),
      run: () => call(() => statement.run()),
      all: <T,>() => call(() => statement.all<T>()),
      first: <T,>() => call(() => statement.first<T>()),
    };
    sqlOf.set(tracked, sql);
    originals.set(tracked, statement);
    return tracked;
  };
  const originals = new WeakMap<object, Statement>();
  let transactions = 0;
  return {
    dialect: inner.dialect,
    prepare: (sql) => track(inner.prepare(sql), sql),
    batch(statements) {
      const sqls = statements.map((statement) => sqlOf.get(statement) ?? "");
      if (sqls.some((sql) => /INTO records_/.test(sql)) && ++transactions === failAt) {
        return Promise.reject(new Error("injected: failed before commit"));
      }
      return call(() => inner.batch(statements.map((statement) => originals.get(statement)!)));
    },
  };
}

/** Run cycles until the cursor reaches the end of the stream. */
async function catchUp(
  budget: { maxCandidates?: number } | undefined,
  count: number,
  authors: Authors,
  lookups: boolean,
) {
  const { config } = setup();
  const inner = createTestDb();
  await initSchema(inner, config);
  source.events = answers(count, authors);
  source.lookups = lookups;
  const end = source.events.at(-1)!.seq;
  const cost = newCost();
  // The resolver answers every lookup at once. Nothing else is fetched.
  vi.stubGlobal("fetch", async (input: unknown) => {
    cost.fetches++;
    const did = new URL(String(input)).searchParams.get("identifier");
    return Response.json({ did, handle: `${did!.slice(8)}.test`, pds: "https://pds.test" });
  });
  const db = metered(inner, cost);
  const stored = async () =>
    Number((await inner.prepare("SELECT COUNT(*) AS n FROM records_rsvp").first<{ n: number }>())!.n);
  while ((await getLastCursor(inner)) !== end) {
    if (++cost.cycles > 200) throw new Error("still behind after 200 cycles");
    // This file counts calls on the real clock, so time must not end a cycle
    // on a busy machine: ten minutes to read.
    await runIngestCycle(db, config, { maxDrainMs: 600_000, ...budget });
    if (cost.cycles === 1) cost.firstCycle = (await stored()) + EVENTS;
  }
  expect(await stored()).toBe(count);
  const counted = await inner
    .prepare("SELECT SUM(count_rsvp) AS n FROM records_event")
    .first<{ n: number }>();
  expect(Number(counted!.n)).toBe(count);
  if (lookups) {
    // Every author was looked up, and each once.
    const identities = await inner
      .prepare("SELECT COUNT(*) AS n FROM identities WHERE handle IS NOT NULL")
      .first<{ n: number }>();
    expect(Number(identities!.n)).toBe(EVENTS + (authors === "one author" ? 1 : count));
    expect(cost.fetches).toBe(EVENTS + (authors === "one author" ? 1 : count));
  }
  return cost;
}

/** Fail one transaction of a full cycle, then run the next cycle. */
async function failThenResume(maxCandidates: number, failAt: number) {
  const { config, summaries } = setup();
  const inner = createTestDb();
  await initSchema(inner, config);
  source.events = answers(maxCandidates - EVENTS);
  const budget = { maxDrainMs: 20_000, maxCandidates };
  await expect(
    runIngestCycle(metered(inner, newCost(), failAt), config, budget),
  ).rejects.toThrow("injected");
  await runIngestCycle(inner, config, budget);
  // The last answer; what the stream carries after it is not a candidate.
  const lastAnswer = source.events.filter((event) => event.kind === "commit").at(-1)!.seq;
  expect(await getLastCursor(inner)).toBe(lastAnswer);
  const next = summaries.at(-1)!;
  expect(next.retained_candidates).toBe(maxCandidates - (failAt - 1) * 50);
  expect(next.candidates_superseded).toBe(0);
}

describe.skipIf(TEST_POSTGRES)("scheduled ingest under a backlog: cost and progress", () => {
  beforeEach(() => {
    source.events = [];
    source.lookups = false;
    __resetPdsCachesForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps checkpoints in the record batches and reads on without another cycle", async () => {
    const normal = await catchUp(undefined, 4_000, "new authors", false);
    const singleRead = await catchUp({ maxCandidates: 2_000 }, 4_000, "new authors", false);
    expect(normal.cycles).toBe(1);
    expect(singleRead.cycles).toBe(3);
    // Includes bounded global identity lookups and one due-work read per cycle.
    expect(singleRead.roundTrips).toBeLessThanOrEqual(385);
    expect(normal.roundTrips).toBeLessThan(singleRead.roundTrips);
  }, 120_000);

  it("saves new authors before enrichment and looks up a repeat publisher once", async () => {
    const fresh = await catchUp(undefined, 4_000, "new authors", true);
    const one = await catchUp(undefined, 4_000, "one author", true);
    expect(fresh).toMatchObject({ cycles: 1, firstCycle: 4_000 + EVENTS });
    expect(one).toMatchObject({ cycles: 1, firstCycle: 4_000 + EVENTS });
    expect(fresh.roundTrips - one.roundTrips).toBeLessThanOrEqual((4_000 + EVENTS) * 1.05);
  }, 120_000);

  it("resumes at the failed transaction without replaying committed records", async () => {
    await failThenResume(2_000, 21);
  }, 120_000);
});
