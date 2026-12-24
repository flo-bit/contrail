/**
 * Findings of the two independent reviews of the first failover version, each
 * written as the behavior that is right. See tests/sync-sim/README.md.
 */
import { create as createTid } from "@atcute/tid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BASE, MIN, S, failoverConfig, history, runScenario, simFetch, simTransport,
  type Instance, type Op, type Scenario, type World,
} from "./sync-sim/failover";
import { createTestDb } from "./helpers";
import { getLastCursor, initSchema, runIngestCycle, runPersistent, type Database } from "../src/index";
import { assertJetstreamServiceCompatibility, getLivePosition } from "../src/core/db";
import { jetstreamCheckpointStatements } from "../src/core/live-ingest";
import { JetstreamLiveSubscription } from "../src/core/jetstream-live";

const wire = vi.hoisted(() => ({ custom: null as null | ((url: URL) => AsyncIterable<string>) }));
vi.mock("@bsky/jetstream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@bsky/jetstream")>()),
  websocketTransport: (options: any) =>
    wire.custom ? { stream: (url: () => string) => wire.custom!(new URL(url())) } : simTransport(options),
}));
vi.mock("../src/core/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/identity")>()),
  refreshStaleIdentities: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/core/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/client")>()),
  getPDS: vi.fn().mockResolvedValue(undefined),
}));
vi.setConfig({ testTimeout: 120_000 });
beforeEach(() => {
  wire.custom = null;
  vi.stubGlobal("fetch", simFetch);
});

const EAST = "https://east";
const WEST = "https://west";
const MODES = ["scheduled", "persistent"] as const;
const COMMIT = history(1, 0, S)[0]!;
const op = (seconds: number, extra: Partial<Op> = {}): Op => ({ ...COMMIT, at: seconds * S, rkey: `k${seconds}`, ...extra });
const instance = (seqBase: number, extra: Partial<Instance> = {}): Instance => ({ seqBase, seqStep: 1, skew: 0, delay: 0, ...extra });
const steady = (from: string | number | "refused" = 0): World["hosts"][string] => [{ from: 0, to: from as 0 }];
const epochs = (result: { checkpoints: Array<{ epoch: string | null }> }) => new Set(result.checkpoints.map((c) => c.epoch)).size;

/** East fails at 90 s; both services number the same events. */
function sparse(mode: Scenario["mode"], seconds: number[], extra: Partial<Scenario> = {}): Scenario {
  return {
    mode, pool: ["east", "west"], until: 12 * MIN,
    world: {
      ops: seconds.map((at) => op(at)),
      instances: [instance(5_000), instance(90)],
      hosts: { east: [{ from: 0, to: 0 }, { from: 90 * S, to: "refused" }], west: steady(1) },
    },
    ...extra,
  };
}
function busy(mode: Scenario["mode"], world: Partial<World> = {}, extra: Partial<Scenario> = {}): Scenario {
  return {
    mode, pool: ["east", "west"], until: 70 * MIN,
    world: {
      ops: history(3, 200, 12 * S),
      instances: [instance(5_000, { delay: 200_000 }), instance(90, { seqStep: 3, skew: -1_500_000, delay: 900_000 })],
      hosts: { east: steady(0), west: steady(1) },
      ...world,
    },
    ...extra,
  };
}

describe.each(MODES)("position checks, %s", (mode) => {
  it.each([["missing", null], ["malformed", "yesterday"], ["impossible", "2026-02-31T12:00:00Z"], ["far in the future", "2036-01-01T00:00:00Z"]])(
    "notices a repointed host although the last witnessedAt was %s",
    async (_name, value) => {
      const scenario = sparse(mode, [20, 40, 120, 180, 240, 300]);
      scenario.world.instances = [instance(5_000, { witnessedAtOf: { 5_001: value } }), instance(4_998)];
      scenario.world.hosts.east![1]!.to = 1;
      const result = await runScenario(scenario);
      expect(result.violations).toEqual([]);
      expect(epochs(result)).toBe(2);
    },
  );

  it("does not leave a healthy service because the filter no longer selects the last event", async () => {
    const ops = history(3, 60, 10 * S).filter((o) => o.at < 11 * MIN);
    ops.push(op(12 * 60, { collection: "community.lexicon.calendar.rsvp", rkey: "last", record: { $type: "community.lexicon.calendar.rsvp", subject: { uri: "at://did:plc:a/x/y" }, n: 999 } }));
    for (let at = 14 * MIN + 30 * S, n = 0; at < 60 * MIN; at += 20 * S, n++) ops.push({ at, kind: "identity", did: "did:plc:a", handle: `later${n}.test` });
    const result = await runScenario(busy(mode, { ops }, { dropRsvpAt: 14 * MIN, overlaps: mode === "persistent" ? [14 * MIN] : [], partial: true, until: 40 * MIN }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
    expect(epochs(result)).toBe(1);
  });
});

describe.each(MODES)("one service, repointed host, %s", (mode) => {
  const repointed = (seqBase: number, at = 10 * MIN) =>
    runScenario(busy(mode, {
      instances: [instance(5_000, { delay: 200_000 }), instance(90), instance(seqBase, { skew: 700_000, delay: 400_000 })],
      hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "refused" }, { from: at, to: 2 }], west: steady(1) },
    }, { pool: ["east"], partial: true, ...(mode === "persistent" ? { overlaps: [15 * MIN, 25 * MIN, 35 * MIN] } : {}) }));

  it("fails visibly when the service never assigned the saved seq", async () => {
    const result = await repointed(1);
    expect(result.violations).toEqual([]);
    expect(result.errors.filter((e) => e.includes("JetstreamPositionError")).length).toBeGreaterThan(2);
    expect(result.services).toEqual([EAST]);
    expect(epochs(result)).toBe(1);
  });

  it("keeps failing once the new instance reaches that seq at another event", async () => {
    const result = await repointed(4_990);
    expect(result.violations).toEqual([]);
    expect(result.errors.at(-1)).toContain("JetstreamPositionError");
  });

  // Open: after an outage the new instance may already have that seq, at an
  // event from during the outage. With one service nothing checks it.
  // Documented in docs/advanced/jetstream-failover.md.
  it.fails("notices a seq that is valid there but means another event", async () => {
    expect((await repointed(4_955, 20 * MIN)).violations).toEqual([]);
  });
});

describe.each(MODES)("when to move, %s", (mode) => {
  it("moves for a single later event after a hard outage", async () => {
    const result = await runScenario(sparse(mode, [40, 95]));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("does not lose events to a wrong origin clock on a service that was behind", async () => {
    const seconds = [...Array.from({ length: 30 }, (_, n) => (n + 1) * 10), 330, 360, 400, 410, 420, 430, 440];
    const scenario = sparse(mode, seconds, { budget: { maxCandidates: 1 }, batchSize: 1, until: 60 * MIN });
    scenario.world.ops[0] = op(10, { did: "did:plc:b", originSkew: 120 * S });
    scenario.world.instances[0]!.delay = 180 * S;
    scenario.world.hosts.east![1]!.from = 199 * S;
    scenario.world.hosts.west = [{ from: 0, to: "refused" }, { from: 240 * S, to: 1 }];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("does not take old lag for newer events elsewhere when everything is quiet", async () => {
    // East saw its last commit eight minutes late, then caught up. All is quiet
    // from minute 20 on. (Found by the simulator, scheduled seed 166.)
    const ops: Op[] = [op(20), op(8 * 60 + 5)];
    for (let n = 0; n < 60; n++) ops.push({ at: 8 * MIN + (10 + n * 12) * S, kind: "identity", did: A, handle: `h${n}.test` });
    const scenario = sparse(mode, [], { until: 60 * MIN });
    scenario.world.ops = ops;
    scenario.world.instances[0]!.stalls = [{ from: 8 * MIN, to: 16 * MIN }];
    scenario.world.hosts.east = steady(0);
    // West only becomes reachable once east has caught up.
    scenario.world.hosts.west = [{ from: 0, to: "refused" }, { from: 18 * MIN, to: 1 }];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });

  it("moves away from a host that accepts requests and never answers", async () => {
    const result = await runScenario(busy(mode, { hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "hangs" }], west: steady(1) } }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("starts a new deployment although its first service is down", async () => {
    const result = await runScenario(busy(mode, { hosts: { east: steady("refused"), west: steady(1) } }, { fresh: true }));
    expect(result.violations).toEqual([]);
    expect(result.services.at(-1)).toBe(WEST);
  });

  it("does not blame the service for a database that rejects writes", async () => {
    const result = await runScenario(busy(mode, {}, { writesDown: [{ from: 12 * MIN, to: 15 * MIN + 30 * S }] }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });
});

describe("when to move, slow or small schedules", () => {
  const down = (from: number, to?: number): World["hosts"] => ({
    east: [{ from: 0, to: 0 }, { from, to: "refused" }, ...(to ? [{ from: to, to: 0 }] : [])],
    west: steady(1),
  });

  it("does not take one failed run of a slow cron for an outage", async () => {
    const result = await runScenario(busy("scheduled", { hosts: down(15 * MIN - 5 * S, 15 * MIN + 15 * S) }, { every: 5 * MIN }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });

  it("still moves with a slow cron when the outage lasts", async () => {
    const result = await runScenario(busy("scheduled", { hosts: down(15 * MIN - 5 * S) }, { every: 5 * MIN }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("leaves time to read from the new service in a one-second drain", async () => {
    const result = await runScenario(sparse("scheduled", [40, 150, 170], { budget: { maxDrainMs: 1_000 }, dialMs: 20 }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });
});

// ------------------------------------------------------- without the simulator

const services = [EAST, WEST];
const config = failoverConfig(["east", "west"]);
const iso = (us: number) => new Date(us / 1000).toISOString();
const A = "did:plc:a";
const frame = (seq: number, kind: string, body: object, at = BASE) =>
  JSON.stringify({ $type: "message", payload: { $type: `network.bsky.jetstream.subscribeEvents#${kind}`, seq, did: A, time: iso(at), witnessedAt: iso(at), ...body } });
const commit = (seq: number) =>
  frame(seq, "commit", { operation: "create", rev: createTid(BASE + seq, 1), collection: COMMIT.collection, rkey: `k${seq}`, cid: `bafy${seq}`, record: COMMIT.record });
const save = (db: Database, seq: number, at: number, fence: any) =>
  db.batch(jetstreamCheckpointStatements(db, config, seq, { witnessedSeq: seq, witnessedUs: at, portableUs: at, anchors: [] } as any, fence));
const toWest = (cursor: number) => ({ namespace: "west", replaces: { namespace: null, cursor, service: WEST } });
async function prepared(cursor = 100) {
  const db = createTestDb();
  await initSchema(db, config);
  await assertJetstreamServiceCompatibility(db, services);
  await db.prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, 'winner', NULL, ?)").bind(A, Date.now()).run();
  await save(db, cursor, BASE, { namespace: null });
  vi.stubGlobal("fetch", async () => new Response("", { status: 426 }));
  return db;
}

describe("writers that lost the namespace", () => {
  it("roll back every chunk of records and the handles", async () => {
    const db = await prepared();
    wire.custom = async function* () {
      yield frame(100, "commit", {});
      yield frame(101, "identity", { identity: { did: A, handle: "stale" } });
      for (let seq = 102; seq <= 160; seq++) yield commit(seq);
      await save(db, 7, BASE, toWest(100));
    };
    await runIngestCycle(db, config, { maxDrainMs: 3_000 });
    expect(Number((await db.prepare("SELECT COUNT(*) AS n FROM records_event").first<{ n: number }>())!.n)).toBe(0);
    expect((await db.prepare("SELECT handle FROM identities").first<{ handle: string }>())!.handle).toBe("winner");
    expect(await getLivePosition(db, services)).toMatchObject({ cursor: 7, service: WEST });
  });

  it("leave a full batch to the owner otherwise", async () => {
    const db = await prepared();
    wire.custom = async function* () {
      for (let seq = 100; seq <= 160; seq++) yield commit(seq);
    };
    await runIngestCycle(db, config, { maxDrainMs: 3_000 });
    expect(Number((await db.prepare("SELECT COUNT(*) AS n FROM records_event").first<{ n: number }>())!.n)).toBe(60);
    expect(await getLastCursor(db)).toBe(160);
  });
});

describe("account state across a move", () => {
  // Rows as the release before the origin time was stored wrote them.
  const run = async (stored: { active: number; at: number; originUs?: number }, event: { active: boolean; origin?: number; at: number }) => {
    const db = await prepared(102);
    await db.prepare("INSERT INTO account_state (did, active, status, source, epoch, cursor, time_us) VALUES (?, ?, ?, 'jetstream', 'sim', 100, ?)")
      .bind(A, stored.active, stored.active ? null : "takendown", BASE + stored.at * S).run();
    if (stored.originUs !== undefined) await db.prepare("UPDATE account_state SET origin_us = ?").bind(stored.originUs).run();
    await save(db, 7, BASE, toWest(102));
    wire.custom = async function* () {
      yield frame(7, "commit", {});
      yield frame(8, "account", { account: { did: A, active: event.active, status: event.active ? undefined : "takendown", ...(event.origin === undefined ? {} : { time: iso(BASE + event.origin * S) }) } }, BASE + event.at * S);
    };
    await runIngestCycle(db, config, { maxDrainMs: 3_000 });
    expect(await getLastCursor(db)).toBe(8);
    return Boolean(Number((await db.prepare("SELECT active FROM account_state").first<{ active: number }>())!.active));
  };

  it.each([false, true])("applies a newer event with active=%s over a row that only has a later display time", async (active) => {
    expect(await run({ active: active ? 0 : 1, at: 20 }, { active, origin: 5, at: 6 })).toBe(active);
  });
  it("applies a takedown without an origin time, or with an equal one", async () => {
    expect(await run({ active: 1, at: 20 }, { active: false, at: 6 })).toBe(false);
    expect(await run({ active: 1, at: 20, originUs: BASE + 5 * S }, { active: false, origin: 5, at: 6 })).toBe(false);
  });
  it("does not show an actor again for a replayed older event", async () => {
    expect(await run({ active: 0, at: 20, originUs: BASE + 9 * S }, { active: true, origin: 5, at: 6 })).toBe(false);
  });
});

it("reads the bound service although no cursor exists yet", async () => {
  const db = createTestDb();
  await initSchema(db, config);
  await assertJetstreamServiceCompatibility(db, services);
  expect(await getLivePosition(db, [WEST, EAST])).toMatchObject({ service: EAST, cursor: null });
});

it.each(MODES)("stops with a reason when several services are configured over an unverifiable seq, %s", async (mode) => {
  const db = createTestDb();
  await initSchema(db, config);
  await assertJetstreamServiceCompatibility(db, services);
  // As saved by an older release, or by a service that sends no witnessedAt.
  await db.prepare("INSERT INTO cursor (id, time_us) VALUES (1, 100)").run();
  const run = mode === "scheduled" ? runIngestCycle(db, config, { maxDrainMs: 500 }) : runPersistent(db, config);
  await expect(run).rejects.toThrow("has no witnessed time");
  expect(await getLastCursor(db)).toBe(100);
});

describe("a release without namespaces that still writes after a move", () => {
  // The statement of 0.42, which knows neither namespace nor service.
  const oldWriter = (db: Database, seq: number, epoch: string) =>
    db.batch([
      db.prepare("INSERT INTO cursor (id, time_us) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET time_us = excluded.time_us").bind(seq),
      db.prepare("UPDATE source_position SET epoch = ?, cursor = ?").bind(epoch, String(seq)),
    ]);
  it.each([["several services", ["east", "west"]], ["one service", ["west"]]])("is noticed with %s, instead of resuming its seq elsewhere", async (_name, hosts) => {
    const db = await prepared();
    await save(db, 7, BASE, toWest(100));
    await oldWriter(db, 530, "sim");
    wire.custom = async function* () { yield frame(7, "identity", {}); };
    await expect(runIngestCycle(db, failoverConfig(hosts), { maxDrainMs: 500 })).rejects.toThrow("older release");
    expect(await getLastCursor(db)).toBe(530);
  });
  it("is fine after a rollback that named the service and its epoch", async () => {
    const db = await prepared();
    await save(db, 7, BASE, toWest(100));
    await oldWriter(db, 9, "sim~west");
    wire.custom = async function* (url) {
      const cursor = Number(url.searchParams.get("cursor"));
      for (const seq of [7, 9, 10]) if (seq >= cursor) yield frame(seq, "identity", { identity: { did: A } });
    };
    await runIngestCycle(db, config, { maxDrainMs: 500 });
    expect(await getLastCursor(db)).toBe(10);
  });
});

it("keeps no reaction per event on a promise that outlives it", async () => {
  const db = createTestDb();
  const stop = new AbortController();
  const counts = new WeakMap<object, number>();
  let most = 0;
  const original = Promise.prototype.then;
  Promise.prototype.then = function (this: Promise<unknown>, ...args: any[]) {
    const n = (counts.get(this) ?? 0) + 1;
    counts.set(this, n);
    most = Math.max(most, n);
    return original.apply(this, args as any);
  } as any;
  try {
    await runPersistent(db, failoverConfig(["east"]), {
      signal: stop.signal,
      createSubscription: () => ({
        cursor: 1,
        async *[Symbol.asyncIterator]() {
          for (let seq = 2; seq <= 2_000; seq++) yield { kind: "identity", did: A, seq, time_us: BASE, identity: { did: A } } as any;
          stop.abort();
        },
      }),
    });
  } finally {
    Promise.prototype.then = original;
  }
  expect(most).toBeLessThan(50);
});

it.each(["2026-02-31T12:00:00Z", "2026-13-01T00:00:00Z", "2026-02-01T25:00:00Z", "2026-02-01"])("treats witnessedAt %s as absent", async (value) => {
  vi.stubGlobal("fetch", async () => new Response("", { status: 426 }));
  wire.custom = async function* () { yield frame(101, "identity", { witnessedAt: value, identity: { did: A } }); };
  const events: any[] = [];
  for await (const event of new JetstreamLiveSubscription({ url: EAST, cursor: 100 })) events.push(event);
  expect(events).toHaveLength(1);
  expect(events[0]).not.toHaveProperty("witnessed_us");
});
