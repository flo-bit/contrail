/**
 * Jetstream incidents against several simulated instances.
 * See tests/sync-sim/README.md, "Several Jetstream instances".
 *
 *   CONTRAIL_SIM_SEEDS=2000 pnpm test:sim:failover   longer run
 *   CONTRAIL_SIM_SEED=12 pnpm test:sim:failover      one seed
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_POSTGRES } from "./helpers";
import {
  BASE,
  MIN,
  S,
  generateGapScenario,
  generateHardScenario,
  generateScenario,
  history,
  runScenario,
  simFetch,
  simTransport,
  type Instance,
  type Outcome,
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
// The moderator's repository listing is a network call; live actions suffice.
vi.mock("../src/core/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/client")>()),
  getPDS: vi.fn().mockResolvedValue(undefined),
}));

// A run replays an hour or more of simulated time.
vi.setConfig({ testTimeout: 120_000 });

beforeEach(() => {
  vi.stubGlobal("fetch", simFetch);
});

const EAST = "https://east";
const WEST = "https://west";
const east = (extra: Partial<Instance> = {}): Instance => ({ seqBase: 5_000, seqStep: 1, skew: 0, delay: 200_000, ...extra });
const west = (extra: Partial<Instance> = {}): Instance => ({ seqBase: 90, seqStep: 3, skew: -1_500_000, delay: 900_000, ...extra });

const MODES = ["scheduled", "persistent"] as const;

function scenario(mode: Scenario["mode"], world: Partial<World>, extra: Partial<Scenario> = {}): Scenario {
  return {
    world: {
      ops: history(3, 200, 12 * S),
      instances: [east(), west()],
      hosts: { east: [{ from: 0, to: 0 }], west: [{ from: 0, to: 1 }] },
      ...world,
    },
    pool: ["east", "west"],
    mode,
    until: 70 * MIN,
    ...extra,
  };
}

describe.each(MODES)("one service, %s", (mode) => {
  const single = { pool: ["east"] };

  it("ingests a healthy stream exactly", async () => {
    const result = await runScenario(scenario(mode, {}, single));
    expect(result.violations).toEqual([]);
    // The history ends before the run does; a quiet socket is then redialed.
    expect(result.errors.filter((error) => !error.includes("idle timeout"))).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });

  it("resumes the exact seq after an outage", async () => {
    const result = await runScenario(scenario(mode, {
      hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "refused" }, { from: 25 * MIN, to: 0 }] },
    }, single));
    expect(result.violations).toEqual([]);
    expect(result.checkpoints.every((c) => c.epoch === "sim")).toBe(true);
  });

  it("never leaves its service, and stops at a rejected cursor", async () => {
    const result = await runScenario(scenario(mode, {
      instances: [east(), west({ seqBase: 1_000_000 })],
      hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: 1 }] },
    }, { ...single, partial: true, until: 20 * MIN }));
    expect(result.violations).toEqual([]);
    expect(result.errors.at(-1)).toContain("JetstreamLiveHistoryExpiredError");
    expect(result.services).toEqual([EAST]);
  });
});

describe.each(MODES)("two services, %s", (mode) => {
  const run = async (world: Partial<World>, extra: Partial<Scenario> = {}) => runScenario(scenario(mode, world, extra));
  const outage = (to: "refused" | "unavailable" | "closes" | number, from = 10 * MIN, until?: number): World["hosts"] => ({
    east: [{ from: 0, to: 0 }, { from, to }, ...(until ? [{ from: until, to: 0 }] : [])],
    west: [{ from: 0, to: 1 }],
  });

  it("stays on the first service while it is healthy", async () => {
    const result = await run({});
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
    // Others are only asked once the history has ended and east is quiet too.
    const last = scenario(mode, {}).world.ops.at(-1)!.at;
    expect(result.connections.every((c) => c.host === "east" || c.at > last + 2 * MIN)).toBe(true);
  });

  it("rides out a short outage on the exact cursor", async () => {
    const result = await run({ hosts: outage("refused", 10 * MIN + 5 * S, 11 * MIN + 30 * S) });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });

  it.each(["refused", "unavailable"] as const)("switches when the service stays %s, and does not go back by itself", async (how) => {
    const result = await run({ hosts: outage(how, 10 * MIN, 30 * MIN) });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    // Lower seqs on the new service, in a new served epoch.
    expect(result.checkpoints.at(-1)!.time_us).toBeLessThan(5_000);
    expect(result.checkpoints.at(-1)!.epoch).not.toBe("sim");
    // No seq of one service is ever sent to the other.
    for (const c of result.connections) if (c.host === "west" && c.cursor < 1e15) expect(c.cursor).toBeLessThan(5_000);
  });

  it("switches from a connected silent service once another one shows newer events", async () => {
    const result = await run({ instances: [east({ stalls: [{ from: 10 * MIN, to: 500 * MIN }] }), west()] });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("does not switch when the filters are quiet everywhere", async () => {
    const ops = history(3, 60, 10 * S).concat(history(4, 20, 10 * S).slice(4).map((op) => ({ ...op, at: op.at + 55 * MIN })));
    const result = await run({ ops });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });

  it("does not take one fresh event for a stall", async () => {
    // Quiet for ten minutes, then single events that east delivers 20 s late.
    const ops = history(3, 60, 10 * S);
    for (let n = 0; n < 4; n++) {
      ops.push({ at: (21 + n * 10) * MIN - 5 * S, kind: "identity", did: "did:plc:a", handle: `late${n}.test` });
    }
    const result = await run({ ops, instances: [east({ delay: 20 * S }), west({ skew: 0, delay: 0 })] });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });

  it("passes over a service that lost the range and uses the next one", async () => {
    const result = await run({
      instances: [east(), west({ retention: 90 * S }), east({ seqBase: 700, delay: 300_000 })],
      hosts: { ...outage("refused"), north: [{ from: 0, to: 2 }] },
    }, { pool: ["east", "west", "north"] });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, "https://north"]);
  });

  it("passes over a service whose archive starts after the resume point", async () => {
    // West holds newer events, so it looks fine, but not the missing minute.
    const ops = history(3, 200, 12 * S);
    const first = ops.findIndex((op) => op.at > 10 * MIN + 30 * S);
    const result = await run({
      ops,
      instances: [east(), west({ firstOp: first }), east({ seqBase: 700, delay: 300_000 })],
      hosts: { ...outage("refused"), north: [{ from: 0, to: 2 }] },
    }, { pool: ["east", "west", "north"] });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, "https://north"]);
  });

  it("moves to a service that is slow to close connections", async () => {
    const result = await run({ hosts: outage("refused") }, { slowClose: true });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("moves with a very small drain budget", async () => {
    const result = await run({ hosts: outage("refused") }, { budget: { maxDrainMs: 1_000 } });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("does not lose the lag of a service that fell behind before it died", async () => {
    // East witnesses minutes 11 to 20 at 20:00 and dies while delivering them.
    // Its witnessed time is then nine minutes past the events it stands for.
    const result = await run({
      ops: history(3, 900, 2 * S),
      instances: [east({ stalls: [{ from: 11 * MIN, to: 20 * MIN }] }), west()],
      hosts: {
        east: [{ from: 0, to: 0 }, { from: 20 * MIN + 2 * S, to: "refused" }],
        west: [{ from: 0, to: "refused" }, { from: 21 * MIN, to: 1 }],
      },
    }, { budget: { maxCandidates: 20, maxAccountUpdates: 5 }, batchSize: 1, deliveryMs: 20 });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("absorbs a clock that is 25 seconds behind", async () => {
    const result = await run({
      ops: history(3, 1_500, S),
      instances: [east(), west({ skew: -25 * S, delay: 0 })],
      hosts: outage("refused"),
    }, { budget: { maxCandidates: 60 }, batchSize: 1 });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("resumes the exact seq when the service is back before another one has more", async () => {
    // West is down too, so after the outage east is the only candidate.
    const result = await run({
      hosts: {
        east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "refused" }, { from: 20 * MIN + 3 * S, to: 0 }],
        west: [{ from: 0, to: "refused" }],
      },
    });
    expect(result.violations).toEqual([]);
    expect(new Set(result.checkpoints.map((c) => c.epoch))).toEqual(new Set(["sim"]));
  });

  it("leaves a service that accepts and closes every connection", async () => {
    const result = await run({ hosts: outage("closes") });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
    expect(result.connections.length).toBeLessThan(600);
  });

  it.each<[string, Partial<Instance>]>([
    ["rejects the cursor", { seqBase: 1_000_000 }],
    ["is behind the cursor", { seqBase: 1 }],
    ["accepts the cursor at another event", { seqBase: 4_990 }],
    ["accepts the cursor far too late", { seqBase: 4_900, seqStep: 1 }],
    ["has no event at the cursor", { seqBase: 4_000, seqStep: 7 }],
  ])("recovers when the host is repointed and the new instance %s", async (_name, target) => {
    const result = await run({
      instances: [east(), west(), east({ skew: 700_000, delay: 400_000, ...target })],
      hosts: outage(2),
    });
    expect(result.violations).toEqual([]);
    expect(result.checkpoints.at(-1)!.epoch).not.toBe("sim");
  });

  it("re-anchors on the repointed host itself when nothing else is up", async () => {
    const result = await run({
      instances: [east(), west(), east({ seqBase: 1 })],
      hosts: { ...outage(2), west: [{ from: 0, to: "refused" }] },
    });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
    expect(result.checkpoints.at(-1)!.epoch).not.toBe("sim");
  });

  it("returns to the first service by time, not by its old seq", async () => {
    const result = await run({
      hosts: {
        east: [{ from: 0, to: 0 }, { from: 8 * MIN, to: "refused" }, { from: 20 * MIN, to: 0 }],
        west: [{ from: 0, to: 1 }, { from: 25 * MIN, to: "refused" }],
      },
    });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST, EAST]);
    expect(new Set(result.checkpoints.map((c) => c.epoch)).size).toBe(3);
    const back = result.connections.filter((c) => c.host === "east" && c.at > 25 * MIN);
    expect(back.find((c) => c.instance !== null)!.cursor).toBeGreaterThan(1e15);
  });

  it("makes progress when the replay does not fit one budget", async () => {
    const result = await run({
      ops: history(8, 700, 2 * S),
      hosts: outage("refused", 10 * MIN),
    }, { budget: { maxCandidates: 40, maxAccountUpdates: 10 }, batchSize: 1, until: 60 * MIN });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it("refuses a service that no longer holds the missing range", async () => {
    const result = await run({
      instances: [east(), west({ retention: 4 * MIN })],
      hosts: { east: [{ from: 0, to: 0 }, { from: 10 * MIN, to: "refused" }], west: [{ from: 0, to: "refused" }, { from: 25 * MIN, to: 1 }] },
    }, { partial: true });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
    expect(result.errors.length).toBeGreaterThan(0);
    // Keeps trying, but not in a tight loop.
    expect(result.connections.length).toBeLessThan(600);
  });

  it("does not start on a service that sends no witnessed time", async () => {
    const result = await run({ instances: [east({ noWitnessedAt: true }), west()] }, { partial: true });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
    expect(result.checkpoints.every((c) => c.time_us > 1e15)).toBe(true);
    expect(result.errors.join()).toContain("without a witnessedAt");
  });

  it("does not move to a service it could not leave again", async () => {
    const result = await run({
      instances: [east(), west({ noWitnessedAt: true })],
      hosts: outage("refused", 10 * MIN, 30 * MIN),
    });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
  });

  it.each([-20, 4])("moves to a service whose clock is %s minutes off, and stays there", async (minutes) => {
    const result = await run({
      instances: [east(), west({ skew: minutes * MIN })],
      hosts: outage("refused", 10 * MIN, 30 * MIN),
    });
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST, WEST]);
  });

  it.each(["before", "after"] as const)("survives transactions that fail %s commit during the switch", async (kind) => {
    for (let at = 0; at < 60; at += 6) {
      const result = await run({ hosts: outage("refused", 6 * MIN), ops: history(5, 120, 12 * S) }, {
        faults: Array.from({ length: 4 }, (_, n) => ({ at: at + n, kind })),
        until: 45 * MIN,
      });
      expect(result.violations, `faults from ${at}`).toEqual([]);
      expect(result.services).toEqual([EAST, WEST]);
    }
  });

  it("survives overlapping ticks and restarts around the switch", async () => {
    const result = await run({ hosts: outage("refused", 10 * MIN, 24 * MIN) }, {
      overlaps: Array.from({ length: 12 }, (_, n) => (9 + n) * MIN + 30 * S),
    });
    expect(result.violations).toEqual([]);
  });
});

const ONE = process.env.CONTRAIL_SIM_SEED;
const SEEDS = Number(process.env.CONTRAIL_SIM_SEEDS ?? (TEST_POSTGRES ? 4 : 60));
describe("two services, slow cron", () => {
  it("still uses the whole drain time while the service delivers", async () => {
    // Every tick is more than two minutes after the last one.
    const result = await runScenario(scenario("scheduled", { ops: history(3, 1_200, 2 * S) }, {
      every: 5 * MIN,
      deliveryMs: 120,
      budget: { maxDrainMs: 25_000, maxCandidates: 10_000, maxAccountUpdates: 10_000 },
      partial: true,
      until: 21 * MIN,
    }));
    expect(result.violations).toEqual([]);
    expect(result.services).toEqual([EAST]);
    // About 140 events arrive per tick and take 17 s to deliver.
    expect(result.checkpoints.at(-1)!.time_us).toBeGreaterThan(5_000 + 580);
  });
});

/** Violations, less those of an end state that could not be reached because no
 * service could be verified. It has to go on failing visibly then. */
function unexplained(result: Outcome, scenario: Scenario): string[] {
  if (!result.stopped) return result.violations;
  const last = Math.max(0, ...result.errors.map((error) => Number(/^(\d+)s /.exec(error)?.[1] ?? 0)));
  return [
    ...result.violations.filter((violation) => !/^[FN]\d/.test(violation)),
    ...(last * S < scenario.until - 5 * MIN ? [`X2 stopped (${result.stopped}) without an error since ${last}s`] : []),
  ];
}

describe("incidents with gaps, kept from failures", () => {
  it.each([152, 168])("persistent %s reaches the end, where 4dcde2f was stuck", async (seed) => {
    const result = await runScenario(generateGapScenario(seed, "persistent"));
    expect(result.violations).toEqual([]);
  });

  it.each([["persistent", 43]] as const)("%s %s stops, because no service can be verified, and loses nothing", async (mode, seed) => {
    const scenario = generateGapScenario(seed, mode);
    const result = await runScenario(scenario);
    expect(result.stopped).toContain("no witnessedAt");
    expect(unexplained(result, scenario)).toEqual([]);
  });

  // Open: each connection of the search lasts three seconds and starts ten seconds
  // before what it looks for. Documented in docs/advanced/jetstream-failover.md.
  it.each([[151, true], [172, true], [191, true], [193, true], [202, false]])("persistent %s reaches the end with 300 ms per event; with 600 ms it stays without losing anything: %s", async (seed, stays) => {
    const scenario = generateGapScenario(seed, "persistent");
    expect((await runScenario({ ...scenario, deliveryMs: 300 })).violations).toEqual([]);
    const slow = await runScenario({ ...scenario, deliveryMs: 600 });
    if (stays) expect(slow.stopped).toContain("delivers too slowly");
    else expect(slow.stopped).toBeNull();
    expect(unexplained(slow, scenario)).toEqual([]);
  });
});

describe.each(MODES.flatMap((mode) => [[mode, "incidents", generateScenario], [mode, "hard incidents", generateHardScenario], [mode, "incidents with gaps", generateGapScenario]] as const))("random, %s %s", (mode, name, generate) => {
  it(`holds every invariant over ${ONE ? 1 : SEEDS} sequences`, async () => {
    const failures: string[] = [];
    const stopped: string[] = [];
    const seen = { switched: 0, returned: 0, reanchored: 0, stayed: 0 };
    const start = ONE ? Number(ONE) : 1;
    for (let seed = start; seed < start + (ONE ? 1 : SEEDS); seed++) {
      const scenario = generate(seed, mode);
      const result = await runScenario(scenario);
      // Only gaps can leave no service that could be verified.
      const wrong = generate === generateGapScenario ? unexplained(result, scenario) : result.violations;
      if (result.stopped) stopped.push(`${seed} ${result.stopped}`);
      const epochs = new Set(result.checkpoints.map((c) => c.epoch)).size;
      if (result.services.length > 1) seen.switched++;
      if (result.services.length > 2) seen.returned++;
      if (epochs > result.services.length) seen.reanchored++;
      if (epochs === 1) seen.stayed++;
      if (wrong.length) failures.push(`seed ${seed}: ${wrong.slice(0, 3).join("\n  ")}`);
    }
    console.log(`[failover-sim] ${mode} ${name} ${JSON.stringify(seen)}${stopped.length ? `, stopped: ${stopped.join(", ")}` : ""}`);
    expect(stopped.length).toBeLessThanOrEqual(Math.max(1, SEEDS / 20));
    expect(failures.slice(0, 5).join("\n")).toBe("");
    if (!ONE && SEEDS >= 60) for (const key of ["switched", "returned", "stayed"] as const) expect(seen[key], key).toBeGreaterThan(0);
  }, 1_800_000);
});

it("uses real timestamps", () => expect(BASE).toBeGreaterThan(1e15));
