import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// What a scheduled cycle costs and how far it gets under a backlog, measured on
// a local database: cycles to catch up, SQL statements and round trips, rows
// written, statements that save the position, and what is read again after a
// failed transaction. Counts are deterministic. The summary printed at the end
// is the matched before/after measurement: this file uses nothing but the
// public API, so it also runs on a commit from before the change, where only
// the guards on the new behavior fail.
//
// Workload sizes are those of the Wind Tunnel model (one cron run a minute, a
// median import of 700 records, a wide one of 1,200, about 4% above 4,000, the
// caps of 250 and 2,000 the apps set). Whatever is derived from them without a
// run is under `modeled`, with the assumption next to it.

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

vi.mock("../src/core/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/identity")>()),
  refreshStaleIdentities: vi.fn().mockResolvedValue(undefined),
}));

import {
  getLastCursor,
  initSchema,
  resolveConfig,
  runIngestCycle,
  type Database,
  type Statement,
} from "../src/index";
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

/** Twelve events, then `count` answers to them, each by another person. After
 * every 25th answer the stream carries what it carries for every consumer: an
 * account event and a handle change of someone this database does not know.
 * That rate is this file's own choice, not a Wind Tunnel assumption. */
function answers(count: number) {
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
      commit(`did:plc:p${i}`, RSVP, "r", {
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
  roundTrips: number;
  statements: number;
  /** Statements that write the saved position, or guard it. */
  positionStatements: number;
  rowsWritten: number;
  sqlMs: number;
}
const newCost = (): Cost => ({
  cycles: 0, roundTrips: 0, statements: 0, positionStatements: 0, rowsWritten: 0, sqlMs: 0,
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
async function catchUp(budget: { maxCandidates?: number } | undefined, count: number) {
  const { config, summaries } = setup();
  const inner = createTestDb();
  await initSchema(inner, config);
  source.events = answers(count);
  const end = source.events.at(-1)!.seq;
  const cost = newCost();
  const db = metered(inner, cost);
  const before = await changes(inner);
  while ((await getLastCursor(inner)) !== end) {
    if (++cost.cycles > 200) throw new Error("still behind after 200 cycles");
    await runIngestCycle(db, config, budget && { maxDrainMs: 20_000, ...budget });
  }
  cost.rowsWritten = (await changes(inner)) - before;
  cost.sqlMs = Math.round(cost.sqlMs);
  const stored = await inner.prepare("SELECT COUNT(*) AS n FROM records_rsvp").first<{ n: number }>();
  expect(Number(stored!.n)).toBe(count);
  const counted = await inner
    .prepare("SELECT SUM(count_rsvp) AS n FROM records_event")
    .first<{ n: number }>();
  expect(Number(counted!.n)).toBe(count);
  return { cost, summaries };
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

const measured: Record<string, unknown> = {};

describe.skipIf(TEST_POSTGRES)("scheduled ingest under a backlog: cost and progress", () => {
  beforeEach(() => {
    source.events = [];
  });

  afterAll(() => {
    // One cron run a minute: cycles are minutes. CPU per record is the range the
    // Wind Tunnel model takes from production, not measured here.
    const perCycle = (key: string) =>
      (measured[key] as { summaries: Summary[] } | undefined)?.summaries[0]?.retained_candidates;
    const burst = 21_800;
    const modeled = Object.fromEntries(
      ["default", "cap250", "cap2000"].map((name) => {
        const candidates = perCycle(`backlog4000.${name}`);
        return [
          name,
          candidates && {
            candidates_per_full_cycle: candidates,
            minutes_to_clear_a_burst_of_21800: Math.ceil(burst / candidates),
            cpu_ms_per_full_cycle_at_0_4_0_7_1_5_ms_a_record: [0.4, 0.7, 1.5].map((ms) =>
              Math.round(candidates * ms),
            ),
          },
        ];
      }),
    );
    const report = Object.fromEntries(
      Object.entries(measured).map(([key, value]) => [
        key,
        (value as { cost?: Cost }).cost ?? value,
      ]),
    );
    process.stdout.write(
      `[scheduled-ingest-cost] ${JSON.stringify({ measured: report, modeled })}\n`,
    );
  });

  for (const count of [700, 1_200, 4_000]) {
    for (const [name, budget] of [
      ["default", undefined],
      ["cap250", { maxCandidates: 250 }],
      ["cap2000", { maxCandidates: 2_000 }],
    ] as const) {
      it(`${count} answers, ${name}`, async () => {
        measured[`backlog${count}.${name}`] = await catchUp(budget, count);
      }, 120_000);
    }
  }

  it("guards: the default catches up as an explicit 2,000 does, explicit caps hold", () => {
    const of = (key: string) => (measured[key] as { cost: Cost }).cost;
    const total = (count: number) => count + EVENTS;
    for (const count of [700, 1_200, 4_000]) {
      expect(of(`backlog${count}.default`).cycles).toBe(Math.ceil(total(count) / 2_000));
      expect(of(`backlog${count}.cap2000`)).toMatchObject({
        cycles: of(`backlog${count}.default`).cycles,
        roundTrips: of(`backlog${count}.default`).roundTrips,
        statements: of(`backlog${count}.default`).statements,
      });
      expect(of(`backlog${count}.cap250`).cycles).toBe(Math.ceil(total(count) / 250));
    }
    // Saving the position with every part adds no round trip: its statements
    // ride in the transaction of the records, where a guard statement was
    // before. 373 is what an explicit cap of 2,000 cost before the change.
    expect(of("backlog4000.cap2000").roundTrips).toBeLessThanOrEqual(373);
    expect(of("backlog4000.cap250").roundTrips).toBeLessThanOrEqual(501);
  });

  it("a failed transaction costs the next cycle one part, not the cycle", async () => {
    const full = await failThenResume(2_000, 21);
    const small = await failThenResume(250, 3);
    measured["failure.cap2000_transaction21"] = full;
    measured["failure.cap250_transaction3"] = small;
    expect(full).toMatchObject({ next_cycle_candidates: 1_000, next_cycle_superseded: 0 });
    expect(small).toMatchObject({ next_cycle_candidates: 150, next_cycle_superseded: 0 });
  }, 120_000);
});
