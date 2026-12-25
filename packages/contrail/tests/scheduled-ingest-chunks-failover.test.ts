/**
 * Scheduled cycles that save several parts each, against simulated Jetstream
 * instances: every part's position is checked against the data when it
 * commits. See tests/sync-sim/README.md, "Several Jetstream instances".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "./helpers";
import type { Database } from "../src/index";
import {
  BASE,
  MIN,
  S,
  history,
  runScenario,
  simFetch,
  simTransport,
  type Instance,
  type Scenario,
  type World,
} from "./sync-sim/failover";

vi.mock("@bsky/jetstream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@bsky/jetstream")>()),
  websocketTransport: (options: any) => simTransport(options),
}));
vi.mock("../src/core/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/identity")>()),
  refreshStaleIdentities: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/core/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/client")>()),
  getPDS: vi.fn().mockResolvedValue(undefined),
}));
vi.setConfig({ testTimeout: 300_000 });
beforeEach(() => {
  vi.stubGlobal("fetch", simFetch);
});

const EAST = "https://east";
const WEST = "https://west";
const east = (extra: Partial<Instance> = {}): Instance => ({ seqBase: 5_000, seqStep: 1, skew: 0, delay: 200_000, ...extra });
const west = (extra: Partial<Instance> = {}): Instance => ({ seqBase: 90, seqStep: 3, skew: -1_500_000, delay: 900_000, ...extra });

/** Two operations a second for twenty minutes: a tick a minute has two parts
 * to save, and the few records are updated and deleted across the parts. */
const DENSE = history(11, 2_400, S / 2);

function scenario(world: Partial<World>, extra: Partial<Scenario> = {}): Scenario {
  return {
    world: {
      ops: DENSE,
      instances: [east(), west()],
      hosts: { east: [{ from: 0, to: 0 }], west: [{ from: 0, to: 1 }] },
      ...world,
    },
    pool: ["east", "west"],
    mode: "scheduled",
    until: 40 * MIN,
    ...extra,
  };
}
const outage = (from: number): World["hosts"] => ({
  east: [{ from: 0, to: 0 }, { from, to: "refused" }],
  west: [{ from: 0, to: 1 }],
});

/** Run a scenario and note every position that was saved, with the tick it was
 * saved in and the service it belongs to. */
async function runRecorded(s: Scenario) {
  const inner = createTestDb();
  const saved: Array<{ tick: number; cursor: number; service: string }> = [];
  const db: Database = {
    dialect: inner.dialect,
    prepare: (sql) => inner.prepare(sql),
    async batch(statements) {
      const result = await inner.batch(statements);
      const row = await inner
        .prepare(
          `SELECT time_us AS cursor,
             (SELECT value FROM _contrail_meta WHERE key = 'jetstream_v2_service') AS service
           FROM cursor WHERE id = 1`,
        )
        .first<{ cursor: number; service: string }>();
      const last = saved.at(-1);
      if (row && Number(row.cursor) < 1e15 && (last?.cursor !== Number(row.cursor) || last.service !== row.service)) {
        // The clock is the simulated one while a scenario runs.
        const tick = Math.floor((Date.now() * 1_000 - BASE) / (s.every ?? MIN));
        saved.push({ tick, cursor: Number(row.cursor), service: row.service });
      }
      return result;
    },
  };
  const result = await runScenario(s, db);
  const perTick = new Map<number, number>();
  for (const { tick } of saved) perTick.set(tick, (perTick.get(tick) ?? 0) + 1);
  return { result, saved, perTick };
}

describe("cycles of several parts", () => {
  it("one service: a busy tick saves several positions, each with its data stored", async () => {
    const { result, perTick } = await runRecorded(scenario({}, { pool: ["east"], every: 5 * MIN }));
    expect(result.violations).toEqual([]);
    expect(result.errors.filter((error) => !error.includes("idle timeout"))).toEqual([]);
    // Twenty minutes of two operations a second, read by four ticks: each has
    // some 470 commits to save, in parts of 50.
    const busy = [...perTick].filter(([tick]) => tick >= 1 && tick <= 4);
    process.stdout.write(`[chunks-failover] [tick, positions saved], one service: ${JSON.stringify([...perTick])}\n`);
    expect(busy).toHaveLength(4);
    for (const [, positions] of busy) expect(positions).toBeGreaterThanOrEqual(8);
  });

  it.each(["before", "after"] as const)("one service: transactions that fail %s commit", async (kind) => {
    for (let at = 2; at < 40; at += 7) {
      const result = await runScenario(scenario({}, {
        pool: ["east"],
        every: 5 * MIN,
        faults: [{ at, kind }, { at: at + 1, kind }, { at: at + 4, kind }],
      }));
      expect(result.violations, `faults from ${at}`).toEqual([]);
    }
  });

  it("one service: overlapping ticks, and a database that rejects writes for a while", async () => {
    const result = await runScenario(scenario({}, {
      pool: ["east"],
      every: 5 * MIN,
      overlaps: [10 * MIN, 15 * MIN, 20 * MIN],
      writesDown: [{ from: 10 * MIN, to: 10 * MIN + 3 * S }, { from: 25 * MIN, to: 26 * MIN }],
    }));
    expect(result.violations).toEqual([]);
  });

  it("moves to another service with a backlog of several parts", async () => {
    const { result, saved, perTick } = await runRecorded(scenario({ hosts: outage(8 * MIN) }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    // The tick that moves saves the overlap and the outage in several parts,
    // the first of which changes the service.
    const moved = saved.find((position) => position.service === WEST)!;
    const inThatTick = saved.filter((position) => position.tick === moved.tick && position.service === WEST);
    process.stdout.write(
      `[chunks-failover] [tick, positions saved], with a move in tick ${moved.tick}: ${JSON.stringify([...perTick])}\n`,
    );
    expect(inThatTick.length).toBeGreaterThanOrEqual(3);
    expect(inThatTick.map((position) => position.cursor)).toEqual(
      [...inThatTick.map((position) => position.cursor)].sort((a, b) => a - b),
    );
  });

  it.each(["before", "after"] as const)("moves through transactions that fail %s commit", async (kind) => {
    for (let at = 14; at < 50; at += 5) {
      const result = await runScenario(scenario({ hosts: outage(8 * MIN) }, {
        faults: Array.from({ length: 3 }, (_, n) => ({ at: at + n, kind })),
      }));
      expect(result.violations, `faults from ${at}`).toEqual([]);
      expect(result.services).toEqual([EAST, WEST]);
    }
  });

  // Ten minutes in the middle come without a witnessedAt: 1,200 events, of
  // which a tick reads about 120.
  const gap = (extra: Partial<Instance> = {}) =>
    east({ witnessedAtOf: Object.fromEntries(Array.from({ length: 1_200 }, (_, n) => [5_600 + n, null])), ...extra });

  it.each(["before", "after"] as const)(
    "a stretch without witnessedAt, cut by transactions that fail %s commit, is stored part by part",
    async (kind) => {
      for (let at = 20; at < 60; at += 8) {
        const { result, saved } = await runRecorded(scenario(
          { instances: [gap(), west()], hosts: { east: [{ from: 0, to: 0 }], west: [{ from: 0, to: "refused" }] } },
          { faults: Array.from({ length: 3 }, (_, n) => ({ at: at + 2 * n, kind })) },
        ));
        // W1 to W3 of the simulator: the proof is never after the saved number, was
        // really sent, and saving past it does not count as progress.
        expect(result.violations, `faults from ${at}`).toEqual([]);
        expect(result.services).toEqual([EAST]);
        // Within the stretch the saved number moves several times in one tick.
        const within = saved.filter((position) => position.cursor > 5_600 && position.cursor < 6_800);
        const perTick = new Map<number, number>();
        for (const { tick } of within) perTick.set(tick, (perTick.get(tick) ?? 0) + 1);
        expect(Math.max(...perTick.values())).toBeGreaterThanOrEqual(2);
      }
    },
  );

  it("a stretch without witnessedAt next to a healthy service: it takes over, safely", async () => {
    const { result } = await runRecorded(scenario({ instances: [gap(), west()] }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  // The same kind of history with 150 KB a record. A read holds 4 MiB, so it
  // is cut after about 27 records and a tick takes several reads, each on a new
  // connection from the position the one before was saved at.
  const PAD = "x".repeat(150_000);
  const HEAVY = history(11, 600, S).map((op) =>
    // Not the moderator's actions: their record has a fixed shape.
    op.kind === "commit" && op.record && op.record.action === undefined
      ? { ...op, record: { ...op.record, pad: PAD } }
      : op,
  );
  /** Connections to the services per tick, those of a search for another service included. */
  const readsPerTick = (result: Awaited<ReturnType<typeof runScenario>>, every: number) => {
    const perTick = new Map<number, number>();
    for (const { at } of result.connections) {
      const tick = Math.floor(at / every);
      perTick.set(tick, (perTick.get(tick) ?? 0) + 1);
    }
    return perTick;
  };

  it("one service: a tick reads on in several reads, each position with its data stored", async () => {
    const every = 5 * MIN;
    const { result, perTick } = await runRecorded(scenario({ ops: HEAVY }, { pool: ["east"], every, until: 25 * MIN }));
    expect(result.violations).toEqual([]);
    expect(result.errors.filter((error) => !error.includes("idle timeout"))).toEqual([]);
    const reads = readsPerTick(result, every);
    process.stdout.write(
      `[chunks-failover] heavy records, one service: [tick, reads] ${JSON.stringify([...reads])}, ` +
        `[tick, positions saved] ${JSON.stringify([...perTick])}\n`,
    );
    // The two ticks with five minutes of records each take several reads.
    expect(reads.get(1)).toBeGreaterThanOrEqual(4);
    expect(reads.get(2)).toBeGreaterThanOrEqual(4);
    // Once caught up, a tick is one connection.
    expect(reads.get(4)).toBe(1);
  });

  it.each(["before", "after"] as const)("one service, several reads a tick: transactions that fail %s commit", async (kind) => {
    for (let at = 3; at < 30; at += 6) {
      const result = await runScenario(scenario({ ops: HEAVY }, {
        pool: ["east"],
        every: 5 * MIN,
        until: 30 * MIN,
        faults: [{ at, kind }, { at: at + 2, kind }, { at: at + 3, kind }],
      }));
      expect(result.violations, `faults from ${at}`).toEqual([]);
    }
  });

  it("moves to another service and reads on there in several reads", async () => {
    const result = await runScenario(scenario({ ops: HEAVY, hosts: outage(4 * MIN) }, { until: 30 * MIN }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    const west = result.connections.filter((connection) => connection.host === "west");
    process.stdout.write(
      `[chunks-failover] heavy records, a move: [tick, connections] ${JSON.stringify([...readsPerTick(result, MIN)])}\n`,
    );
    expect(west.length).toBeGreaterThan(3);
  });

  it("several reads a tick, with a stretch without witnessedAt: no further read from an unproven position", async () => {
    const stretch = east({
      witnessedAtOf: Object.fromEntries(Array.from({ length: 200 }, (_, n) => [5_150 + n, null])),
    });
    const result = await runScenario(scenario(
      { ops: HEAVY, instances: [stretch, west()], hosts: { east: [{ from: 0, to: 0 }], west: [{ from: 0, to: "refused" }] } },
      { every: 5 * MIN, until: 40 * MIN },
    ));
    // W1 to W3 of the simulator: the proof is never after the saved number, was
    // really sent, and saving past it does not count as progress.
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });

  it("moves while ticks overlap", async () => {
    const result = await runScenario(scenario({ hosts: outage(8 * MIN) }, {
      overlaps: Array.from({ length: 10 }, (_, n) => (8 + n) * MIN + 30 * S),
    }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });
});
