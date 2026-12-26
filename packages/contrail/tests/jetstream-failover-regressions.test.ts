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
import { getLastCursor, initSchema, runPersistent, type Database } from "../src/index";
import { runIngestCycle } from "./scheduled-cycle";
import { assertJetstreamServiceCompatibility, assertServingSourceCompatibility, getLivePosition } from "../src/core/db";
import { findTakeover } from "../src/core/failover";
import { jetstreamCheckpointStatements, proofCollections, PROOF_COLLECTION } from "../src/core/live-ingest";
import { readEvents } from "../src/core/jetstream";
import { refreshStaleIdentities } from "../src/core/identity";
import { accountUpdateStatements, recomputeModerationStatements } from "../src/core/moderation";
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

  it("does not start a new deployment elsewhere by time alone, and keeps where to start", async () => {
    // West's clock is two minutes behind: started by time, it would skip the
    // first commits. Once east is back, nothing is missing.
    const scenario = busy(mode, { hosts: { east: [{ from: 0, to: "refused" }, { from: 10 * MIN, to: 0 }], west: steady(1) } }, { fresh: true });
    scenario.world.ops = scenario.world.ops.map((o) => ({ ...o, at: o.at + 90 * S }));
    scenario.world.instances[1]!.skew = -120 * S;
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
    expect(epochs(result)).toBe(1);
  });

  it("finds a shared commit outside the first window within a one-second drain", async () => {
    const scenario = sparse(mode, [30, 250, 300, 350, 400], { budget: { maxDrainMs: 1_000 }, dialMs: 20, until: 20 * MIN });
    scenario.world.instances[0]!.delay = 120 * S;
    scenario.world.hosts.east![1]!.from = 210 * S;
    scenario.world.hosts.west = [{ from: 0, to: "refused" }, { from: 220 * S, to: 1 }];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("counts clean closes as failure", async () => {
    const scenario = sparse(mode, [40, 95]);
    scenario.world.hosts.east![1]!.to = "closes";
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    expect(result.errors.join()).toContain("closed the connection");
  });

  it("does not leave a quiet service because its last event had no witnessedAt", async () => {
    const scenario = sparse(mode, [20, 40, 120, 180, 240, 300, 360], { partial: true });
    scenario.world.instances[0] = instance(5_000, { witnessedAtOf: { 5_001: null }, stalls: [{ from: 90 * S, to: 50 * MIN }] });
    scenario.world.hosts.east = steady(0);
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });

  it("leaves a service that goes on without witnessedAt instead of reading the same events forever", async () => {
    const witnessedAtOf = Object.fromEntries(Array.from({ length: 4_000 }, (_, n) => [5_040 + n, null]));
    const result = await runScenario(busy(mode, {
      ops: history(3, 1_500, S),
      instances: [instance(5_000, { witnessedAtOf }), instance(90, { seqStep: 3 })],
    }, { budget: { maxCandidates: 40 } }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    // Long before the history ends at 25 minutes.
    expect(result.serviceTimes[1]).toBeLessThan(10 * MIN);
    expect(result.errors.join()).toContain("without a witnessedAt");
  });

  it("keeps the last commits across runs and connections", async () => {
    const scenario = sparse(mode, [20, 110, 220], { overlaps: mode === "persistent" ? [90 * S] : [], partial: true });
    scenario.world.hosts = { east: steady(0), west: steady("refused") };
    const result = await runScenario(scenario);
    expect((await getLivePosition(result.db, services)).anchors.map((anchor) => anchor.rkey)).toEqual(["k220", "k110", "k20"]);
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

/** One event every 2 s, the other service down. East's 300th, at 10:10, and the
 * next `count` come without a witnessedAt. */
function gap(mode: Scenario["mode"], count: number, extra: Partial<Scenario> = {}, kind: "commit" | "account" = "commit"): Scenario {
  const ops = Array.from({ length: 900 }, (_, n): Op => {
    const base = op(10 + n * 2, { did: `did:plc:${kind === "account" ? `x${n % 300}` : "abcd"[n % 4]}`, rkey: `r${n}` });
    return kind === "account" && n >= 300 && n < 300 + count
      ? { at: base.at, kind: "account", did: base.did, active: n % 3 > 0 }
      : base;
  });
  const witnessedAtOf = Object.fromEntries(Array.from({ length: count }, (_, n) => [5_300 + n, null]));
  return {
    mode, pool: ["east", "west"], until: 60 * MIN,
    world: {
      ops,
      instances: [instance(5_000, { delay: 200_000, witnessedAtOf }), instance(90, { delay: 900_000 })],
      hosts: { east: steady(0), west: steady("refused") },
    },
    ...extra,
  };
}
async function reachesTheEnd(scenario: Scenario) {
  const result = await runScenario(scenario);
  expect(result.violations).toEqual([]);
  expect(result.services).toEqual([EAST]);
  expect(epochs(result)).toBe(1);
  expect(await getLivePosition(result.db, services)).toMatchObject({ cursor: 5_899, witnessedSeq: 5_899 });
  return result;
}

describe("scheduled, a stretch of events without witnessedAt while the other service is down", () => {
  const stretch = (count: number, extra: Partial<Scenario> = {}, kind?: "commit" | "account") => gap("scheduled", count, extra, kind);

  it.each([249, 250, 400])("%s in a row with the default budget", async (count) => {
    await reachesTheEnd(stretch(count));
  });
  it("the account budget", async () => {
    await reachesTheEnd(stretch(300, { budget: { maxAccountUpdates: 100 }, every: 5 * MIN }, "account"));
  });
  it("the byte budget", async () => {
    await reachesTheEnd(stretch(200, { budget: { maxSerializedBytes: 40_000 } }));
  });
  it("overlapping runs", async () => {
    await reachesTheEnd(stretch(400, { budget: { maxCandidates: 60 }, overlaps: Array.from({ length: 20 }, (_, n) => (10 + n) * MIN) }));
  });
  it.each(["before", "after"] as const)("transactions that fail %s commit", async (kind) => {
    for (let at = 8; at < 44; at += 6) {
      await reachesTheEnd(stretch(400, { budget: { maxCandidates: 60 }, faults: [{ at, kind }, { at: at + 1, kind }, { at: at + 3, kind }] }));
    }
  });

  it("another instance behind the name is still noticed within the stretch", async () => {
    // It has the same numbers for other events, also for all that are saved.
    const scenario = stretch(400, { budget: { maxCandidates: 60 }, partial: true, until: 40 * MIN });
    scenario.world.instances.push(instance(4_990, { delay: 300_000 }));
    scenario.world.hosts.east = [{ from: 0, to: 0 }, { from: 14 * MIN + 30 * S, to: 2 }];
    // Nothing of the new instance may be saved under the old numbers.
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.checkpoints.some((c) => c.epoch === "sim" && c.time_us > 5_299 && c.time_us < 5_899)).toBe(true);
    expect(epochs(result)).toBe(2);
  });

  it("fails visibly once a run cannot get past what it has to read again", async () => {
    const result = await runScenario(stretch(599, { deliveryMs: 60, partial: true }));
    expect(result.violations).toEqual([]);
    const reached = result.checkpoints.at(-1)!.time_us;
    expect(reached).toBeGreaterThan(5_549);
    expect(reached).toBeLessThan(5_899);
    expect(result.errors.filter((e) => e.includes("read again")).length).toBeGreaterThan(10);
  });

  // What was stored grows until reading it again takes the whole run, so in the
  // end the saved number is reached with no time left, or only just not.
  it.each([45, 50, 61, 66, 74, 82, 86, 130, 400, 900])("no run that has events waiting ends without progress or an error, %s ms each", async (deliveryMs) => {
    const scenario = gap("scheduled", 599, { deliveryMs, partial: true });
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.checkpoints.at(-1)!.time_us).toBeLessThan(5_899);
    const failed = result.errors.filter((e) => e.includes("than can be read again")).map((e) => Math.floor(parseInt(e) / 60));
    // One run a minute until 59:00.
    const runs = Array.from({ length: 20 }, (_, n) => 40 + n);
    expect(failed).toEqual(expect.arrayContaining(runs));
  });

  // Even a long reread can end at a genuinely quiet live edge.
  it.each([400, 440, 100])("a quiet stream is no failure after %s of them were read again", async (count) => {
    const scenario = gap("scheduled", count, { deliveryMs: 28 });
    scenario.world.ops = scenario.world.ops.slice(0, 300 + count);
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.errors.filter((e) => e.includes("Error:"))).toEqual([]);
    // No new failure or takeover, but replay cannot heal the old gap.
    expect(await getLivePosition(result.db, services)).toMatchObject({ service: EAST, cursor: 5_299 + count, witnessedSeq: 5_299, failingSince: expect.any(Number) });

    // A peer becoming available cannot change a quiet source into a failure.
    scenario.world.hosts.west = [{ from: 0, to: "refused" }, { from: 27 * MIN, to: 1 }];
    const moved = await runScenario(scenario);
    expect(moved.violations).toEqual([]);
    expect(moved.errors.filter((e) => e.includes("Error:"))).toEqual([]);
    expect(moved.services).toEqual([EAST]);
  });
});

describe("long-lived, a stretch without witnessedAt that takes more than a minute to read again", () => {
  // 320 and 400 events of 200 ms are 64 and 80 s.
  const stretch = (count: number, extra: Partial<Scenario> = {}) => gap("persistent", count, { deliveryMs: 200, ...extra });

  it.each([320, 400, 599])("%s in a row", async (count) => {
    const result = await reachesTheEnd(stretch(count));
    expect(result.errors.join()).toContain("goes on without a witnessedAt");
  });
  it.each([320, 400])("%s in a row that arrive at once after an outage", async (count) => {
    const scenario = stretch(count);
    scenario.world.hosts.east = [{ from: 0, to: 0 }, { from: 9 * MIN, to: "refused" }, { from: 32 * MIN, to: 0 }];
    await reachesTheEnd(scenario);
  });
  it("599 in a row at half the speed they are read with", async () => {
    // Ten minutes to read again: with one minute of new events per connection,
    // the end would not be reached within the hour.
    await reachesTheEnd(stretch(599, { deliveryMs: 1_000 }));
  });
  it("restarted every 50 seconds", async () => {
    await reachesTheEnd(stretch(320, { overlaps: Array.from({ length: 24 }, (_, n) => 10 * MIN + (n + 1) * 50 * S) }));
  });
  it("connections that drop while it is read", async () => {
    const scenario = stretch(400);
    scenario.world.hosts.east = [{ from: 0, to: 0 }];
    for (let at = 10 * MIN + 40 * S; at < 24 * MIN; at += 2 * MIN) scenario.world.hosts.east.push({ from: at, to: "refused" }, { from: at + S, to: 0 });
    await reachesTheEnd(scenario);
  });
  it.each(["before", "after"] as const)("transactions that fail %s commit", async (kind) => {
    for (let at = 120; at < 200; at += 15) {
      const result = await reachesTheEnd(stretch(400, { faults: [0, 1, 2, 5, 9, 14].map((n) => ({ at: at + n, kind })) }));
      // Within the stretch, 10:10 to 23:30.
      const failed = result.errors.filter((e) => e.includes("injected")).map((e) => parseInt(e) / 60);
      expect(failed.length).toBeGreaterThan(2);
      for (const minute of failed) expect(minute > 10 && minute < 23.5, `${at}: ${minute}`).toBe(true);
    }
  });
  it("a database that is down for minutes within it", async () => {
    await reachesTheEnd(stretch(400, { writesDown: [{ from: 12 * MIN, to: 17 * MIN }] }));
  });

  it("that never ends: all is stored, the proof stays, and it keeps saying so", async () => {
    const result = await runScenario(stretch(600));
    expect(result.violations).toEqual([]);
    expect(await getLivePosition(result.db, services)).toMatchObject({ cursor: 5_899, witnessedSeq: 5_299 });
    expect(result.errors.filter((e) => e.includes("goes on without a witnessedAt")).length).toBeGreaterThan(5);
  });

  it("another instance behind the name is still noticed within it", async () => {
    const scenario = stretch(400, { partial: true });
    scenario.world.instances.push(instance(4_990, { delay: 300_000 }));
    scenario.world.hosts.east = [{ from: 0, to: 0 }, { from: 16 * MIN, to: 2 }];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    const old = result.checkpoints.filter((c) => c.epoch === "sim");
    expect(old.at(-1)!.time_us).toBeGreaterThan(5_299);
    expect(old.at(-1)!.time_us).toBeLessThan(5_480);
    expect(epochs(result)).toBe(2);
  });

  it.each([[0, 16], [18, 22]])("a healthy service, up from minute %s, takes over", async (from, before) => {
    const scenario = stretch(600);
    scenario.world.hosts.west = [{ from: 0, to: "refused" }, { from: from * MIN, to: 1 }];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    expect(result.serviceTimes[1]).toBeGreaterThan(12 * MIN);
    expect(result.serviceTimes[1]).toBeLessThan(before * MIN);
  });
});

describe.each(MODES)("what the search for another service needs, %s", (mode) => {
  /** One event every ten seconds. East fails at 5:35, when the run that started at
   * 5:00 is done. West sends those between the two times without a witnessedAt. */
  const outage = (from: number, to: number): Scenario => {
    const seconds = Array.from({ length: 120 }, (_, n) => (n + 1) * 10);
    const scenario = sparse(mode, seconds, { until: 40 * MIN });
    scenario.world.instances[1]!.witnessedAtOf = Object.fromEntries(
      seconds.flatMap((at, n) => (at >= from && at <= to ? [[90 + n, null]] : [])),
    );
    scenario.world.hosts.east![1]!.from = 335 * S;
    return scenario;
  };
  const staysWithoutLoss = async (scenario: Scenario) => {
    const result = await runScenario({ ...scenario, partial: true });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
    // Still fails visibly at the end of the run.
    expect(Math.max(...result.errors.map((e) => parseInt(e) || 0)) * S).toBeGreaterThan(scenario.until - 3 * MIN);
    return result;
  };

  it("a stretch elsewhere in its history does not matter", async () => {
    const result = await runScenario(outage(50, 150));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("stays when the other service sends no witnessedAt after the last commit", async () => {
    const result = await staysWithoutLoss(outage(330, 2_000));
    // The event at 5:20, or at 5:30.
    expect((await getLivePosition(result.db, services)).cursor).toBeGreaterThanOrEqual(5_031);
  });

  it("tries a later commit when the read up to the first one cannot be verified", async () => {
    const result = await runScenario(outage(190, 230));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it.each([
    [2_000, 300], [2_000, 500], [200, 50], [200, 70],
  ])("continues by seq with one event every %s ms, sent again in %s ms each", async (every, deliveryMs) => {
    const count = Math.min(900, 20 * 60_000 / every);
    // The same history ends ten minutes after east fails, whatever its density.
    const start = 10 * MIN - Math.floor(count / 2) * every * 1_000;
    const scenario = sparse(mode, [], { until: 40 * MIN, deliveryMs, budget: { maxCandidates: 5_000 }, batchSize: 50 });
    scenario.world.ops = Array.from({ length: count }, (_, n) => op(0, { at: start + n * every * 1_000, rkey: `r${n}` }));
    scenario.world.hosts.east![1]!.from = 10 * MIN;
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });
});

describe("scheduled, a host that never answers", () => {
  const hangs = (extra: Partial<Scenario> = {}) =>
    runScenario(busy("scheduled", { hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "hangs" }], west: steady(1) } }, extra));

  it("is left in less than five minutes, but not before two", async () => {
    const result = await hangs();
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    expect(result.serviceTimes[1]).toBeGreaterThan(12 * MIN);
    expect(result.serviceTimes[1]).toBeLessThan(15 * MIN);
  });

  it("makes every run fail while there is nowhere to go", async () => {
    const scenario = busy("scheduled", { hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "hangs" }], west: steady("refused") } }, { partial: true, until: 20 * MIN + 30 * S });
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    // Runs at minute 10 to 20.
    expect(result.errors.filter((e) => e.includes("did not answer") || e.includes("timed out")).length).toBe(11);
  });

  it("warns on connected silence without probing any peer", async () => {
    const result = await runScenario(busy("scheduled", { hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "mute" }], west: steady(1) } }, { partial: true }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
    expect(result.connections.every((c) => c.host === "east")).toBe(true);
    expect(result.warnings.join()).toContain("quiet or stalled");
  });

  it("a service that showed newer events and then hangs does not take the turn of a third", async () => {
    const north = instance(700, { delay: 300_000, skew: -20 * MIN });
    const scenario = busy("scheduled", {
      hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "refused" }], west: [{ from: 0, to: 1 }, { from: 12 * MIN, to: "mute" }], north: steady(2) },
    }, { pool: ["east", "west", "north"] });
    scenario.world.instances.push(north);
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, "https://north"]);
  });

  it("neither probes nor declares recovery on a reconnect without the inclusive proof", async () => {
    const result = await runScenario(busy("scheduled", {
      hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "refused" }, { from: 11 * MIN, to: "mute" }], west: steady(1) },
    }, { partial: true }));
    expect(result.violations).toEqual([]);
    expect(result.connections.every((c) => c.host === "east")).toBe(true);
    expect((await getLivePosition(result.db, services)).failingSince).toEqual(expect.any(Number));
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

describe("bounded recovery", () => {
  const readOptions = { session: { service: EAST, cursor: 100, committed: 100, provable: true, anchors: [], fence: { namespace: null } } };
  it("reserves filter space for verification and never displaces a configured collection", () => {
    const filters = Array.from({ length: 99 }, (_, i) => `org.example.c${i}`);
    expect(proofCollections(filters, false)).toEqual(filters);
    expect(proofCollections(filters, true)).toEqual([...filters, PROOF_COLLECTION]);
    expect(proofCollections(filters, true, "org.example.removed")).toEqual(filters);
    const full = [...filters, "org.example.last"];
    expect(proofCollections(full, true)).toEqual(full);
  });

  it("does not spend actor lookups or candidates on proof profiles in a held window", async () => {
    const cfg = failoverConfig(["east", "west"]);
    cfg.collections.rsvp!.discover = false;
    const collection = cfg.collections.rsvp!.collection!;
    const put = (seq: number, did: string, nsid: string) => frame(seq, "commit", {
      did, rev: createTid(BASE + seq, 1), collection: nsid, operation: "create", rkey: "self",
      record: { $type: nsid }, cid: `bafy${seq}`,
    });
    vi.stubGlobal("fetch", async () => new Response("", { status: 426 }));
    wire.custom = async function* (url) {
      expect(url.searchParams.getAll("collections")).toContain(PROOF_COLLECTION);
      yield put(101, A, collection);
      for (let seq = 102; seq < 702; seq++) yield put(seq, "did:plc:proof", PROOF_COLLECTION);
      yield put(702, "did:plc:b", collection);
    };
    const lookup = vi.fn(async (dids: string[]) => new Set(dids));
    const drain = await readEvents(cfg, 100, { maxActorLookups: 1, maxCandidates: 2, maxDrainMs: 5_000 },
      new Set(), undefined, lookup, readOptions);
    expect(lookup.mock.calls).toEqual([[[A, "did:plc:b"]]]);
    expect(drain.chunks.flatMap((chunk) => chunk.events).map((event) => event.did)).toEqual([A, "did:plc:b"]);
    expect(drain.lastCursor).toBe(702);
    expect(drain.stats.observedSourceItems).toBe(602);
    expect(drain.position?.anchors.some((a) => a.collection === PROOF_COLLECTION)).toBe(true);
    const cut = await readEvents(cfg, 100, { maxActorLookups: 1, maxCandidates: 1, maxDrainMs: 5_000 },
      new Set(), undefined, lookup, readOptions);
    expect(cut.lastCursor).toBe(101);
    expect(cut.position?.anchors.some((a) => a.collection === PROOF_COLLECTION)).toBe(false);
  });
  it("keeps proof bursts on the correct side of a 50-record cut with held dependent actors", async () => {
    const cfg = failoverConfig(["east", "west"]);
    cfg.collections.rsvp!.discover = false;
    const dependent = (seq: number) => frame(seq, "commit", {
      rev: createTid(BASE + seq, 1), collection: cfg.collections.rsvp!.collection, operation: "create",
      rkey: `r${seq}`, record: COMMIT.record, cid: `bafy${seq}`,
    });
    vi.stubGlobal("fetch", async () => new Response("", { status: 426 }));
    wire.custom = async function* () {
      for (let seq = 101; seq <= 150; seq++) yield dependent(seq);
      for (let seq = 151; seq <= 850; seq++) yield frame(seq, "commit", {
        rev: createTid(BASE + seq, 1), collection: PROOF_COLLECTION, operation: "delete", rkey: "self",
      });
      yield dependent(851);
    };
    const { chunks, stats } = await readEvents(cfg, 100, undefined, new Set(), undefined, async (dids) => new Set(dids), readOptions);
    expect(stats.actorLookups).toBe(1);
    expect(chunks.map((part) => [part.events.length, part.lastCursor, part.position?.witnessedSeq])).toEqual([[50, 850, 850], [1, 851, 851]]);
    expect(chunks[0]?.position?.anchors[0]?.collection).toBe(PROOF_COLLECTION);
  });
  it.each([9_995, 9_996, 9_997, 10_001])("resumes inside a busy rewind with %i tied timestamps", async (count) => {
    const db = await prepared();
    const anchor = { did: A, collection: COMMIT.collection!, rkey: "k100", rev: createTid(BASE + 100, 1), witnessedUs: BASE + 100 * S };
    await db.prepare("UPDATE cursor SET anchors = ?, witnessed_us = ?, failing_since = 0").bind(JSON.stringify([anchor]), anchor.witnessedUs).run();
    let dials = 0;
    wire.custom = async function* (url) {
      dials++;
      const from = Number(url.searchParams.get("cursor"));
      for (let seq = 1; seq <= count + 2; seq++) {
        const at = BASE + (seq <= count ? 35 : seq === count + 1 ? 100 : 110) * S;
        if ((from < 1e15 ? seq : at) < from) continue;
        yield JSON.stringify({ $type: "message", payload: { ...JSON.parse(commit(seq === count + 1 ? 100 : 1)).payload, seq, witnessedAt: iso(at) } });
      }
    };
    let session;
    for (let run = 0; run < 8 && !session; run++) {
      dials = 0;
      session = await findTakeover(db, config, services, await getLivePosition(db, services), {
        failure: new Error("offline"), limitMs: 30_000, log: config.logger!,
      });
      expect(dials).toBeLessThanOrEqual(4);
    }
    expect(session).toMatchObject({ service: WEST, cursor: 1, includeStart: true });
  });

  it.each(MODES)("keeps a shared commit through a missing multi-op burst, %s", async (mode) => {
    const scenario = sparse(mode, [15, 50, 50, 50, 50, 50, 50, 130], { dialMs: 600, until: 20 * MIN });
    scenario.world.ops.forEach((op, i) => { op.rkey = `r${i}`; });
    scenario.world.instances[1]!.omit = [1, 2, 3, 4, 5, 6];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it.each(MODES)("checks dependent actors across overlapping ticks and reconnects, %s", async (mode) => {
    const scenario = sparse(mode, [], { dependentRsvp: true, overlaps: [4 * MIN, 5 * MIN], dialMs: 650, until: 20 * MIN });
    const collection = "community.lexicon.calendar.rsvp";
    scenario.world.ops = [op(20), op(110, { collection, record: {
      $type: collection, n: 1, subject: { uri: `at://${A}/${COMMIT.collection}/k20` },
    } }), op(120)];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it.each(MODES)("recognizes a later sibling with the same witnessed time, %s", async (mode) => {
    const scenario = sparse(mode, [30, 30]);
    scenario.world.ops[1]!.rkey = "sibling";
    scenario.world.instances[0]!.omit = [1];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it.each([true, false])("checks a tied sibling independently of an earlier anchor, same revision=%s", async (same) => {
    const scenario = sparse("scheduled", [15, 30, 30], { partial: !same });
    scenario.world.ops[2]!.rkey = "sibling";
    if (!same) scenario.world.ops[2]!.originSkew = S;
    scenario.world.instances[0]!.omit = [2];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual(same ? [EAST, WEST] : [EAST]);
  });

  it.each([
    // Differential delays on both sides of the old projected boundary.
    [1, 0, "sibling", false, true], [-1, 0, "none", false, false],
    [6_000, -3_000, "sibling", false, true], [-4_000, 5_000, "none", false, false],
    [6_000, -3_000, "later", false, true], [-4_000, 5_000, "intervening", false, false],
    // Missing newest operation: the old shared commit and real later activity
    // must still be usable. The old commit alone is not evidence of activity.
    [1, 0, "missing", false, true], [-1, 0, "missingQuiet", false, false],
    [-1, 0, "missingOp", false, false],
    [1, 0, "sibling", true, false], [-1, 0, "none", true, false],
    [0, 90_000, "sibling", true, false], [0, 90_000, "later", true, false],
    [1, 0, "later", true, false], [1, 0, "stalled", true, false],
    [1, 0, "continued", false, true],
  ] as const)("activity with delays %i/%i ms, %s, silent=%s", async (olderMs, latestMs, shape, silent, eligible) => {
    const db = await prepared();
    const anchor = (n: number) => ({ did: A, collection: COMMIT.collection!, rkey: `k${n}`, rev: createTid(BASE + n, 1), witnessedUs: BASE + n * S });
    await db.prepare("UPDATE cursor SET anchors = ?, witnessed_us = ?, failing_since = 0, saved_at = 0")
      .bind(JSON.stringify([anchor(100), anchor(80)]), BASE + 100 * S).run();
    const older = BASE + 80 * S + olderMs * 1_000;
    const latest = BASE + 100 * S + latestMs * 1_000;
    const rows = [{ n: 80, at: older, rkey: "k80" }];
    if (shape === "intervening") rows.push({ n: 99, at: latest - S, rkey: "other" });
    if (!shape.startsWith("missing")) rows.push({ n: 100, at: latest, rkey: "k100" });
    if (shape === "continued") {
      for (let i = 0; i < 10_001; i++) rows.push({ n: 99, at: latest, rkey: `other${i}` });
    }
    if (shape === "sibling" || shape === "continued" || shape === "missingOp") rows.push({ n: 100, at: latest, rkey: "sibling" });
    if (shape === "later" || shape === "missing" || shape === "stalled") {
      rows.push({ n: 101, at: latest + (shape === "stalled" ? 90 : 1) * S, rkey: "later" });
    }
    let dials = 0;
    let frames = 0;
    wire.custom = async function* (url) {
      dials++;
      if (url.hostname !== "west") return;
      const from = Number(url.searchParams.get("cursor"));
      for (const [i, { n, at, rkey }] of rows.entries()) {
        if ((from < 1e15 ? i + 1 : at) < from) continue;
        frames++;
        yield JSON.stringify({ $type: "message", payload: { ...JSON.parse(commit(n)).payload, seq: i + 1, rkey, witnessedAt: iso(at) } });
      }
    };
    let session;
    for (let run = 0; run < 5 && !session; run++) {
      dials = frames = 0;
      session = await findTakeover(db, config, services, await getLivePosition(db, services), {
        failure: new Error(silent ? "WebSocket idle timeout" : "offline"), limitMs: 30_000, log: config.logger!,
      });
      expect(dials).toBeLessThanOrEqual(4);
      expect(frames).toBeLessThanOrEqual(10_000);
    }
    if (eligible) expect(session).toMatchObject({ service: WEST, cursor: 1, includeStart: true });
    else expect(session).toBeNull();
  });

  it.each(MODES)("uses a partial archive only when the complete overlap is present, %s", async (mode) => {
    // The west clock puts the commit in a wide window that straddles the
    // archive floor. A clamped start is fine for discovery, not for proof.
    const scenario = sparse(mode, [1, 10, 95, 160, 220], { until: 35 * MIN });
    scenario.world.hosts.east![1]!.from = 200 * S;
    scenario.world.instances[1] = instance(90, { firstOp: 1, skew: -20 * MIN });
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    scenario.world.instances[1]!.firstOp = 3;
    const stopped = await runScenario({ ...scenario, partial: true });
    expect(stopped.violations).toEqual([]);
    expect(stopped.services).toEqual([EAST]);
    expect(stopped.errors.length).toBeGreaterThan(5);
  });

  it.each(MODES)("fences account replay with missing origin, skewed display and concurrent moderation, %s", async (mode) => {
    const scenario = sparse(mode, [], { dialMs: 550, overlaps: [4 * MIN, 5 * MIN], until: 20 * MIN });
    scenario.world.instances[1]!.displaySkew = 120 * MIN;
    scenario.world.ops = [op(20), { at: 110 * S, did: A, kind: "account", active: false, missingOrigin: true },
      op(120, { did: "did:plc:moderator", collection: "tools.atmo.moderation.action", record: {
        $type: "tools.atmo.moderation.action", subject: A, action: "!hide", createdAt: iso(BASE + 120 * S),
      } }),
      { at: 130 * S, did: A, kind: "account", active: true, originSkew: -5 * S }, op(150)];
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it.each(MODES)("can move with only proof profiles on a sparse filter, %s", async (mode) => {
    const scenario = sparse(mode, [20, 130]);
    vi.mocked(refreshStaleIdentities).mockClear();
    scenario.world.ops[0]!.collection = PROOF_COLLECTION;
    scenario.world.ops[0]!.did = "did:plc:proof";
    const result = await runScenario(scenario);
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    expect(await result.db.prepare("SELECT rkey FROM records_event").first()).toEqual({ rkey: "k130" });
    expect(await result.db.prepare("SELECT 1 FROM record_versions WHERE collection = 'app.bsky.actor.profile'").first()).toBeNull();
    expect(await result.db.prepare("SELECT 1 FROM identities WHERE did = 'did:plc:proof'").first()).toBeNull();
    expect(vi.mocked(refreshStaleIdentities).mock.calls.flatMap((call) => call[1])).not.toContain("did:plc:proof");
  });
});

describe("decoder continuity", () => {
  const malformed = (seq: number) => {
    const f = JSON.parse(commit(seq));
    delete f.payload.record;
    return JSON.stringify(f);
  };
  it.each(MODES)("rejects both a bad inclusive proof and a later subscription error, %s", async (mode) => {
    for (const bad of [malformed(100), malformed(101), frame(101, "unknown", {}), JSON.stringify({ $type: "error", error: "Unavailable" })]) {
      const db = await prepared();
      const stop = new AbortController();
      let passedBad = false;
      wire.custom = async function* () {
        try {
          if (bad !== malformed(100)) yield commit(100);
          yield bad;
          passedBad = true;
          yield commit(102);
        } finally { stop.abort(); }
      };
      if (mode === "scheduled") await expect(runIngestCycle(db, config, { maxDrainMs: 500 })).rejects.toThrow();
      else await runPersistent(db, config, { batchSize: 1, signal: stop.signal });
      expect(passedBad).toBe(false);
      expect(await getLastCursor(db)).toBe(100);
      expect(await db.prepare("SELECT 1 FROM records_event").first()).toBeNull();
    }
  });

  it("cannot shorten an overlap by skipping its malformed first record", async () => {
    const db = await prepared();
    const anchor = { did: A, collection: COMMIT.collection!, rkey: "k100", rev: createTid(BASE + 100, 1), witnessedUs: BASE + 100 * S };
    await db.prepare("UPDATE cursor SET anchors = ?, witnessed_us = ?, failing_since = 0").bind(JSON.stringify([anchor]), anchor.witnessedUs).run();
    let dials = 0;
    wire.custom = async function* (url) {
      const from = Number(url.searchParams.get("cursor"));
      const bad = ++dials === 3;
      for (const seq of [70, 100, 110]) {
        const at = BASE + seq * S;
        if ((from < 1e15 ? seq : at) < from) continue;
        const f = JSON.parse(bad && seq === 70 ? malformed(seq) : commit(seq));
        f.payload.witnessedAt = iso(at);
        yield JSON.stringify(f);
      }
    };
    const search = async () => findTakeover(db, config, services, await getLivePosition(db, services), {
      failure: new Error("offline"), limitMs: 30_000, log: config.logger!,
    });
    expect(await search()).toBeNull();
    expect(await getLastCursor(db)).toBe(100);
    expect(await search()).toMatchObject({ service: WEST, cursor: 70, includeStart: true });
  });
});

describe("incremental checkpoints during takeover", () => {
  it.each(["before", "after"])("keeps the first batch and fences a stale writer when the second fails %s commit", async (when) => {
    const db = await prepared();
    const anchor = { did: A, collection: COMMIT.collection!, rkey: "k100", rev: createTid(BASE + 100, 1), witnessedUs: BASE + 100 * S };
    await db.prepare("UPDATE cursor SET anchors = ?, witnessed_us = ?, failing_since = 0").bind(JSON.stringify([anchor]), anchor.witnessedUs).run();
    const starts: number[] = [];
    wire.custom = async function* (url) {
      if (url.hostname === "east") throw new Error("offline");
      const from = Number(url.searchParams.get("cursor"));
      starts.push(from);
      for (let seq = 70; seq <= 190; seq++) {
        const at = BASE + seq * S;
        if ((from < 1e15 ? seq : at) < from) continue;
        const event = JSON.parse(commit(seq));
        event.payload.witnessedAt = iso(at);
        yield JSON.stringify(event);
      }
    };
    let batches = 0;
    const unreliable: Database = { ...db, async batch(work) {
      if (++batches !== 2) return db.batch(work);
      if (when === "after") await db.batch(work);
      throw new Error("batch two failed");
    } };
    await expect(runIngestCycle(unreliable, config, {}, { schemaInitialized: true })).rejects.toThrow("batch two failed");
    const saved = when === "after" ? 169 : 119;
    expect(await getLivePosition(db, services)).toMatchObject({ service: WEST, cursor: saved, witnessedSeq: saved });
    expect(await getLastCursor(db)).toBe(saved);
    await expect(save(db, 200, BASE, { namespace: null })).rejects.toThrow();
    await runIngestCycle(db, config);
    expect(starts.at(-1)).toBe(saved);
    expect(await getLivePosition(db, services)).toMatchObject({ service: WEST, cursor: 190 });
    expect(Number((await db.prepare("SELECT COUNT(*) AS n FROM records_event").first<{ n: number }>())!.n)).toBe(121);
  });
});

describe("writers that lost the namespace", () => {
  it("checks startup against one snapshot even if a writer moves immediately after it", async () => {
    const db = await prepared();
    await save(db, 7, BASE, toWest(100));
    let moved = false;
    const racing: Database = { ...db, prepare(sql) {
      const stmt = db.prepare(sql);
      if (!sql.includes("JOIN source_position")) return stmt;
      return { ...stmt, async first<T>() {
        const row = await stmt.first<T>();
        if (!moved) {
          moved = true;
          await save(db, 3, BASE, { namespace: "east2", replaces: { namespace: "west", cursor: 7, service: EAST } });
        }
        return row;
      } };
    } };
    await assertServingSourceCompatibility(racing, config.orderedSource);
    expect(moved).toBe(true);
    expect((await getLivePosition(db, services)).namespace).toBe("east2");
  });
  it("roll back every chunk of records and the handles", async () => {
    const db = await prepared();
    wire.custom = async function* () {
      yield commit(100);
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
  const account = (seq: number, active: boolean, origin: number | null, seen = origin ?? 0) =>
    frame(seq, "account", { account: { did: A, active, ...(active ? {} : { status: "takendown" }), ...(origin === null ? {} : { time: iso(BASE + origin * S) }) } }, BASE + seen * S);
  const hidden = async (db: Database) => Boolean(await db.prepare("SELECT 1 AS n FROM moderation_hidden WHERE subject = ?").bind(A).first());
  /** What readers see after each event of west, one run per event. */
  const visibility = async (stored: { active: boolean; origin: number | null; at: number }, events: Array<[boolean, number | null, number?]>) => {
    const db = await prepared(102);
    await db.batch(accountUpdateStatements(db, [{ did: A, active: stored.active, status: stored.active ? undefined : "takendown", timeUs: BASE + stored.at * S, originUs: stored.origin === null ? null : BASE + stored.origin * S, cursor: 100 }], config));
    // A row written before origin times were kept.
    if (stored.origin === null) await db.prepare("UPDATE account_state SET origin_us = NULL").run();
    await save(db, 7, BASE, toWest(102));
    const seen: boolean[] = [];
    for (const [n, [active, origin, at]] of events.entries()) {
      wire.custom = async function* () {
        yield frame(7 + n, "identity", { identity: { did: A } }, n === 0 ? BASE : BASE + (events[n - 1]![2] ?? events[n - 1]![1] ?? 0) * S);
        yield account(8 + n, active, origin, at);
      };
      await runIngestCycle(db, config, { maxDrainMs: 500 });
      expect(await getLastCursor(db)).toBe(8 + n);
      seen.push(!(await hidden(db)));
    }
    return seen;
  };
  it("does not make a future display time a permanent hold, even in a merged batch", async () => {
    const db = await prepared();
    await save(db, 7, BASE, toWest(100));
    wire.custom = async function* () {
      yield frame(7, "identity", { identity: { did: A } });
      yield frame(8, "account", { time: "2099-01-01T00:00:00Z", account: { did: A, active: false } }, BASE + 40 * S);
      yield account(9, false, 30);
      yield account(10, true, 35);
    };
    await runIngestCycle(db, config, { maxDrainMs: 500 });
    expect(await hidden(db)).toBe(true);
    expect(await db.prepare("SELECT inactive_us FROM account_state").first()).toEqual({ inactive_us: BASE + 40 * S });
  });
  it("keeps a known actor's takedown across a batch cut and a service move", async () => {
    const db = await prepared();
    const newcomer = "did:plc:newcomer";
    await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 1)").bind(newcomer).run();
    const byNewcomer = (raw: string) => {
      const message = JSON.parse(raw);
      message.payload.did = newcomer;
      if (message.payload.account) message.payload.account.did = newcomer;
      return JSON.stringify(message);
    };
    wire.custom = async function* () {
      yield commit(100);
      yield byNewcomer(account(101, false, 90));
      for (let seq = 102; seq <= 151; seq++) yield commit(seq);
      yield byNewcomer(commit(152));
    };
    await runIngestCycle(db, config);
    expect(await getLastCursor(db)).toBe(152);
    await save(db, 7, BASE, toWest(152));
    const inactive = () => db.prepare("SELECT active FROM account_state WHERE did = ?").bind(newcomer).first();
    for (const [seq, origin] of [[8, 60], [9, 120]] as const) {
      wire.custom = async function* () {
        yield seq === 8 ? frame(7, "identity", { identity: { did: A } }) : byNewcomer(account(8, true, 60));
        yield byNewcomer(account(seq, true, origin));
      };
      await runIngestCycle(db, config);
      expect(await inactive()).toEqual({ active: seq === 8 ? 0 : 1 });
    }
  });

  const takenDown = { active: false, origin: 90, at: 91 };

  it.each<[string, Array<[boolean, number | null, number?]>, boolean[]]>([
    ["older pair, then the takedown again", [[false, 40], [true, 60], [false, 90]], [false, false, false]],
    ["the takedown, then a delayed older activation", [[false, 90], [true, 60, 95]], [false, false]],
    ["an activation without a time", [[true, null, 200]], [false]],
    ["an activation at the same time", [[true, 90]], [false]],
    ["an older one under a slow clock", [[true, 60, 59]], [false]],
    ["a later activation", [[true, 60], [false, 90], [true, 120]], [false, false, true]],
    ["a later activation, then another pair", [[true, 120], [false, 130], [true, 140]], [true, false, true]],
    ["a new takedown, then a delayed older activation", [[true, 120], [false, 130], [true, 125, 131]], [true, false, false]],
  ])("known takedown: %s", async (_name, events, expected) => {
    expect(await visibility(takenDown, events)).toEqual(expected);
  });

  it("known takedown from an older release: only a clearly later activation ends it", async () => {
    expect(await visibility({ active: false, origin: null, at: 110 }, [[true, 60], [true, null, 200], [true, 120]])).toEqual([false, false, true]);
  });

  it("active before: takedowns apply with any time, and end with the next activation", async () => {
    expect(await visibility({ active: true, origin: null, at: 20 }, [[false, 5], [true, 6]])).toEqual([false, true]);
    expect(await visibility({ active: true, origin: 5, at: 20 }, [[false, null, 6]])).toEqual([false]);
  });

  it("does not lose a takedown that one batch follows with an older activation", async () => {
    const db = await prepared(102);
    await db.batch(accountUpdateStatements(db, [{ did: A, active: true, timeUs: BASE, originUs: BASE, cursor: 100 }], config));
    await save(db, 7, BASE, toWest(102));
    wire.custom = async function* () {
      yield frame(7, "identity", { identity: { did: A } });
      yield account(8, false, 90);
      yield account(9, true, 60, 95);
    };
    await runIngestCycle(db, config, { maxDrainMs: 500 });
    expect(await getLastCursor(db)).toBe(9);
    expect(await hidden(db)).toBe(true);
  });

  it("stays held through a second move", async () => {
    const db = await prepared(102);
    const write = (epoch: string, cursor: number, active: boolean, origin: number) =>
      db.batch(accountUpdateStatements(db, [{ did: A, active, timeUs: BASE + origin * S, originUs: BASE + origin * S, cursor }], config, epoch));
    await write("sim", 100, false, 90);
    await write("sim~a", 5, false, 40);
    await write("sim~b", 900, true, 60);
    expect(await hidden(db)).toBe(true);
    await write("sim~b", 901, true, 91);
    expect(await hidden(db)).toBe(false);
  });

  it("follows the sequence alone on a service that never moved", async () => {
    const db = await prepared(102);
    for (const [cursor, active] of [[100, false], [101, true]] as const) {
      await db.batch(accountUpdateStatements(db, [{ did: A, active, timeUs: BASE, originUs: null, cursor }], config));
      expect(await hidden(db)).toBe(!active);
    }
  });
});

describe("one service that rejected a seq without a saved witness", () => {
  it.each(MODES)("is not asked for that seq again, %s", async (mode) => {
    const db = createTestDb();
    const one = failoverConfig(["east"]);
    await initSchema(db, one);
    await assertJetstreamServiceCompatibility(db, [EAST]);
    await db.prepare("INSERT INTO cursor (id, time_us) VALUES (1, 100)").run();
    vi.stubGlobal("fetch", async () => new Response("", { status: 426 }));
    const stop = new AbortController();
    const run = () => mode === "scheduled" ? runIngestCycle(db, one, { maxDrainMs: 500 }) : runPersistent(db, one, { batchSize: 1, signal: stop.signal });
    wire.custom = async function* () { yield frame(0, "info", { name: "FutureCursor" }); };
    await expect(run()).rejects.toThrow("has not reached");
    // The other instance has reached the number by now.
    let dials = 0;
    wire.custom = async function* () { dials++; yield commit(100); yield commit(101); stop.abort(); };
    await expect(run()).rejects.toThrow("has rejected the saved cursor 100");
    expect(dials).toBe(0);
    expect(await getLastCursor(db)).toBe(100);
  });

  it("continues an upgraded cursor that was never rejected", async () => {
    const db = createTestDb();
    const one = failoverConfig(["east"]);
    await initSchema(db, one);
    await assertJetstreamServiceCompatibility(db, [EAST]);
    await db.prepare("INSERT INTO cursor (id, time_us) VALUES (1, 100)").run();
    vi.stubGlobal("fetch", async () => new Response("", { status: 426 }));
    wire.custom = async function* () { yield commit(100); yield commit(101); };
    await runIngestCycle(db, one, { maxDrainMs: 500 });
    expect(await getLastCursor(db)).toBe(101);
  });
});

describe("another instance behind the name between two connections", () => {
  // West stamps 200 s later than east. From the given connection on, the name
  // points at an instance with the same history and other numbers and times.
  const seconds = [35, 60, 100, 110, 130, 240, 260];
  it.each(Array.from({ length: 6 }, (_, n) => n + 1))("connection %s: nothing is skipped", async (from) => {
    const db = await prepared();
    await db.batch(jetstreamCheckpointStatements(db, config, 101, { witnessedSeq: 101, witnessedUs: BASE + 100 * S, anchors: [{ did: A, collection: COMMIT.collection!, rkey: "k100", rev: createTid(BASE + 100, 1), witnessedUs: BASE + 100 * S }] }, { namespace: null }));
    await db.prepare("UPDATE cursor SET saved_at = 0, failing_since = 0").run();
    vi.stubGlobal("fetch", async (url: URL) => new URL(String(url)).hostname === "east" ? Response.json({ error: "CursorTooOld" }, { status: 400 }) : new Response("", { status: 426 }));
    let dials = 0;
    wire.custom = async function* (url) {
      if (url.hostname === "east") throw new Error("down");
      const other = ++dials >= from;
      const cursor = Number(url.searchParams.get("cursor"));
      for (const [n, second] of seconds.entries()) {
        const seq = (other ? 13 : 10) + n;
        const at = BASE + (second + (other ? 0 : 200)) * S;
        if ((cursor < 1e15 ? seq : at) < cursor) continue;
        yield JSON.stringify({ ...JSON.parse(commit(second)), payload: { ...JSON.parse(commit(second)).payload, seq, time: iso(at), witnessedAt: iso(at) } });
      }
    };
    for (let run = 0; run < 6; run++) await runIngestCycle(db, config, { maxDrainMs: 2_000 }).catch(() => {});
    const { results } = await db.prepare("SELECT rkey FROM records_event").all<{ rkey: string }>();
    const stored = results.map((row) => row.rkey);
    expect((await getLivePosition(db, services)).service).toBe(WEST);
    expect(stored).toEqual(expect.arrayContaining(["k110", "k130", "k240", "k260"]));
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
  await expect(run).rejects.toThrow("no witnessed time was saved");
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
  it.each(MODES)("stops without a dial before or after a move, even for the right epoch, %s", async (mode) => {
    for (const moved of [false, true]) {
      const db = await prepared();
      if (moved) await save(db, 7, BASE, toWest(100));
      await db.batch(accountUpdateStatements(db, [
        { did: A, active: false, cursor: 99, timeUs: BASE, originUs: BASE },
      ], config));
      await oldWriter(db, 101, moved ? "sim~west" : "sim");
      let dials = 0;
      wire.custom = async function* () { dials++; yield commit(102); };
      const run = mode === "scheduled" ? runIngestCycle(db, config) : runPersistent(db, config);
      await expect(run).rejects.toThrow(/older release.*restore.*rebuild/);
      await expect(assertServingSourceCompatibility(db)).rejects.toThrow(/older release/);
      expect(await getLastCursor(db)).toBe(101);
      expect(dials).toBe(0);
      expect(await db.prepare("SELECT active FROM account_state").first()).toEqual({ active: 0 });
    }
  });

  it("rejects the obsolete negative marker and preserves existing quarantined takedowns", async () => {
    const db = await prepared();
    await db.batch(accountUpdateStatements(db, [{ did: A, active: false, cursor: 99, timeUs: BASE }], config));
    await db.prepare("UPDATE account_state SET held = 2").run();
    await save(db, 7, BASE, toWest(100));
    await db.batch(accountUpdateStatements(db, [{ did: A, active: true, cursor: 8, timeUs: BASE + S, originUs: BASE + S }], config, "sim~west", true));
    expect(await db.prepare("SELECT active, held FROM account_state").first()).toEqual({ active: 0, held: 2 });
    await db.prepare("DELETE FROM source_position").run();
    await db.prepare("UPDATE cursor SET written_cursor = -time_us").run();
    await expect(getLivePosition(db, [WEST])).rejects.toThrow(/older release/);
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
