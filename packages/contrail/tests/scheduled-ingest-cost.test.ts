import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What a scheduled cycle costs and how far it gets under a backlog, measured on
// a local database: cycles to catch up, database round trips and statements,
// fetches, rows written, statements that save the position, and what is read
// again after a failed transaction. Counts are deterministic. The summary
// printed at the end is the matched before/after measurement: this file uses
// nothing but the public API, so it also runs on a commit from before the
// change, where only the guards on the new behavior fail.
//
// Two things decide the result, so both are varied:
// - who wrote the records: everyone another author nobody has looked up yet, or
//   one author, as in an import or a publisher's burst;
// - the identity lookup: `storage only` replaces it with nothing and shows the
//   cost of storing alone; `with lookups` runs the real code against a mocked
//   `fetch` that answers at once.
//
// Workload sizes are those of the Wind Tunnel model (one cron run a minute, a
// median import of 700 records, a wide one of 1,200, about 4% above 4,000, the
// caps of 250 and 2,000 the apps set). Whatever is derived from them without a
// run is under `modeled`, with the assumption next to it.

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
  runIngestCycle,
  type Database,
  type Statement,
} from "../src/index";
import { __resetPdsCachesForTests } from "../src/core/client";
import { TEST_CONFIG, TEST_POSTGRES, createTestDb } from "./helpers";

const EVENT = "community.lexicon.calendar.event";
const RSVP = "community.lexicon.calendar.rsvp";
const EVENTS = 12;
const STATUS = ["going", "interested", "notgoing"];

interface Summary {
  observed_source_items: number;
  retained_candidates: number;
  candidates_superseded: number;
  stop_reason: string;
}

function setup() {
  const summaries: Summary[] = [];
  const config = resolveConfig({
    ...TEST_CONFIG,
    profiles: [],
    constellation: false,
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
 * not know. That rate is this file's own choice, not a Wind Tunnel assumption. */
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
  statements: number;
  /** Statements that write the saved position, or guard it. */
  positionStatements: number;
  rowsWritten: number;
  sqlMs: number;
}
const newCost = (): Cost => ({
  cycles: 0, firstCycle: 0, roundTrips: 0, fetches: 0, statements: 0, positionStatements: 0,
  rowsWritten: 0, sqlMs: 0,
});

/** Count every statement and round trip, and the time spent in the database.
 * `failAt` rejects the n-th transaction that stores records before it runs. */
function metered(inner: Database, cost: Cost, failAt?: number): Database {
  const sqlOf = new WeakMap<object, string>();
  const tally = (sql: string) => {
    cost.statements++;
    if (/INTO cursor |INTO source_position |UPDATE cursor SET time_us = NULL/.test(sql)) {
      cost.positionStatements++;
    }
  };
  const timed = async <T>(work: () => Promise<T>): Promise<T> => {
    cost.roundTrips++;
    const started = performance.now();
    try {
      return await work();
    } finally {
      cost.sqlMs += performance.now() - started;
    }
  };
  const track = (statement: Statement, sql: string): Statement => {
    const tracked: Statement = {
      bind: (...values: unknown[]) => track(statement.bind(...values), sql),
      run: () => timed(() => (tally(sql), statement.run())),
      all: <T,>() => timed(() => (tally(sql), statement.all<T>())),
      first: <T,>() => timed(() => (tally(sql), statement.first<T>())),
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
      sqls.forEach(tally);
      return timed(() => inner.batch(statements.map((statement) => originals.get(statement)!)));
    },
  };
}

const changes = async (db: Database) =>
  Number((await db.prepare("SELECT total_changes() AS n").first<{ n: number }>())!.n);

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
  const before = await changes(inner);
  const stored = async () =>
    Number((await inner.prepare("SELECT COUNT(*) AS n FROM records_rsvp").first<{ n: number }>())!.n);
  while ((await getLastCursor(inner)) !== end) {
    if (++cost.cycles > 200) throw new Error("still behind after 200 cycles");
    await runIngestCycle(db, config, budget && { maxDrainMs: 20_000, ...budget });
    if (cost.cycles === 1) cost.firstCycle = (await stored()) + EVENTS;
  }
  cost.rowsWritten = (await changes(inner)) - before;
  cost.sqlMs = Math.round(cost.sqlMs);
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
  const cost = newCost();
  const before = await changes(inner);
  await runIngestCycle(metered(inner, cost), config, budget);
  cost.cycles = 1;
  cost.rowsWritten = (await changes(inner)) - before;
  cost.sqlMs = Math.round(cost.sqlMs);
  // The last answer; what the stream carries after it is not a candidate.
  const lastAnswer = source.events.filter((event) => event.kind === "commit").at(-1)!.seq;
  expect(await getLastCursor(inner)).toBe(lastAnswer);
  const next = summaries.at(-1)!;
  return {
    stored_before_the_failure: (failAt - 1) * 50,
    next_cycle_candidates: next.retained_candidates,
    /** Read, validated and compared again, although stored already. */
    next_cycle_superseded: next.candidates_superseded,
    next_cycle: cost,
  };
}

const measured: Record<string, Cost | Awaited<ReturnType<typeof failThenResume>>> = {};
const BUDGETS = [
  ["default", undefined],
  ["cap 250", { maxCandidates: 250 }],
  ["cap 2,000", { maxCandidates: 2_000 }],
] as const;
const total = (count: number) => count + EVENTS;

describe.skipIf(TEST_POSTGRES)("scheduled ingest under a backlog: cost and progress", () => {
  beforeEach(() => {
    source.events = [];
    source.lookups = false;
    __resetPdsCachesForTests();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    // One cron run a minute: cycles are minutes, if a cycle ends within one. CPU
    // per record is the range the Wind Tunnel model takes from production. None
    // of this is measured here.
    const burst = 21_800;
    const modeled = Object.fromEntries(
      Object.entries(measured)
        .filter(([key]) => key.startsWith("20,000,"))
        .map(([key, cost]) => {
          const records = (cost as Cost).firstCycle;
          return [
            key.slice("20,000, ".length),
            {
              records_per_full_cycle: records,
              minutes_to_clear_a_burst_of_21800: Math.ceil(burst / records),
              cpu_ms_per_full_cycle_at_0_4_0_7_1_5_ms_a_record: [0.4, 0.7, 1.5].map((ms) =>
                Math.round(records * ms),
              ),
            },
          ];
        }),
    );
    process.stdout.write(`[scheduled-ingest-cost] ${JSON.stringify({ measured, modeled })}\n`);
  });

  for (const [authors, lookups, counts] of [
    ["new authors", false, [700, 1_200, 4_000]],
    ["new authors", true, [700, 4_000]],
    // The last one is a publisher's burst: far more than one read holds.
    ["one author", true, [700, 4_000, 20_000]],
  ] as const) {
    for (const count of counts) {
      for (const [name, budget] of BUDGETS) {
        const how = lookups ? "with lookups" : "storage only";
        it(`${count} answers, ${authors}, ${how}, ${name}`, async () => {
          measured[`${count.toLocaleString("en-US")}, ${authors}, ${how}, ${name}`] =
            await catchUp(budget, count, authors, lookups);
        }, 120_000);
      }
    }
  }

  const of = (key: string) => measured[key] as Cost;

  it("guards, storage only: the default has no number of records, explicit caps hold", () => {
    for (const count of ["700", "1,200", "4,000"]) {
      const records = total(Number(count.replace(",", "")));
      const key = (budget: string) => `${count}, new authors, storage only, ${budget}`;
      // One cycle, in as many reads as it takes.
      expect(of(key("default")).cycles).toBe(1);
      expect(of(key("cap 2,000")).cycles).toBe(Math.ceil(records / 2_000));
      expect(of(key("cap 250")).cycles).toBe(Math.ceil(records / 250));
    }
    // Saving the position with every part adds no round trip: its statements
    // ride in the transaction of the records, where a guard statement was
    // before. 373 and 501 are what these two cost before the change.
    expect(of("4,000, new authors, storage only, cap 2,000").roundTrips).toBeLessThanOrEqual(373);
    expect(of("4,000, new authors, storage only, cap 250").roundTrips).toBeLessThanOrEqual(501);
    // Reading on in one cycle costs less than the same in three.
    expect(of("4,000, new authors, storage only, default").roundTrips).toBeLessThan(
      of("4,000, new authors, storage only, cap 2,000").roundTrips,
    );
  });

  it("guards, with lookups: one author goes as far as the requests, new authors cost two each", () => {
    for (const count of ["700", "4,000"]) {
      const records = total(Number(count.replace(",", "")));
      const one = (budget: string) => of(`${count}, one author, with lookups, ${budget}`);
      const fresh = (budget: string) => of(`${count}, new authors, with lookups, ${budget}`);
      expect(one("default").cycles).toBe(1);
      expect(one("cap 2,000").cycles).toBe(Math.ceil(records / 2_000));
      expect(one("cap 250").cycles).toBe(Math.ceil(records / 250));
      // A new author costs a lookup and a write, so the 800 requests of a cycle
      // cover about 365 of them here, the last part as small as it takes. An
      // explicit 250 is below that and holds. Before, an explicit 2,000 looked
      // up 2,000 after it had saved.
      expect(fresh("cap 250").cycles).toBe(Math.ceil(records / 250));
      for (const budget of ["default", "cap 2,000"]) {
        expect(fresh(budget).cycles).toBe(count === "700" ? 2 : 11);
        expect(fresh(budget).firstCycle).toBeGreaterThanOrEqual(355);
        expect(fresh(budget).firstCycle).toBeLessThanOrEqual(375);
      }
      for (const budget of ["default", "cap 250", "cap 2,000"]) {
        // No cycle goes over its requests: database calls and fetches together.
        expect((fresh(budget).roundTrips + fresh(budget).fetches) / fresh(budget).cycles).toBeLessThanOrEqual(800);
      }
    }
    // The burst: 81 cycles at 250 a cycle before, 11 at 2,000.
    const burst = of("20,000, one author, with lookups, default");
    expect(burst.cycles).toBe(2);
    expect(burst.firstCycle).toBeGreaterThan(10_000);
    expect(of("20,000, one author, with lookups, cap 2,000").cycles).toBe(11);
    expect(of("20,000, one author, with lookups, cap 250").cycles).toBe(81);
  });

  it("a failed transaction costs the next cycle one part, not the cycle", async () => {
    const full = await failThenResume(2_000, 21);
    const small = await failThenResume(250, 3);
    measured["failure, cap 2,000, transaction 21 of 40"] = full;
    measured["failure, cap 250, transaction 3 of 5"] = small;
    expect(full).toMatchObject({ next_cycle_candidates: 1_000, next_cycle_superseded: 0 });
    expect(small).toMatchObject({ next_cycle_candidates: 150, next_cycle_superseded: 0 });
  }, 120_000);
});
