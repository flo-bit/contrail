/**
 * Synchronization correctness simulator. See tests/sync-sim/README.md.
 *
 *   pnpm test:sim                         CI-sized run
 *   pnpm test:sim:extended                thousands of longer sequences
 *   CONTRAIL_SIM_SEED=1234 pnpm test:sim  replay one seed
 *   CONTRAIL_SIM_TRACE=file.json pnpm test:sim   replay a saved trace
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  generateTrace,
  mergeCoverage,
  runTrace,
  shrink,
  type Coverage,
  type Mutant,
  type Trace,
} from "./sync-sim/sim";

// No network and no real backoff: identity refresh is a remote lookup, and
// reconnect delays would only slow the simulated clock.
vi.mock("../src/core/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/identity")>()),
  refreshStaleIdentities: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/core/scheduling", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/scheduling")>()),
  sleepAbortable: vi.fn().mockResolvedValue(undefined),
}));

const here = dirname(fileURLToPath(import.meta.url));
const env = (name: string) => process.env[name];
const SEEDS = Number(env("CONTRAIL_SIM_SEEDS") ?? 250);
const START = Number(env("CONTRAIL_SIM_START") ?? 1);
const SIZE = Number(env("CONTRAIL_SIM_SIZE") ?? 60);
const ONE_SEED = env("CONTRAIL_SIM_SEED");
const TRACE_FILE = env("CONTRAIL_SIM_TRACE");
const OUT_DIR = env("CONTRAIL_SIM_OUT") ?? join(here, "sync-sim", ".failures");
const REPRO_DIR = join(here, "sync-sim", "repros");
const TIMEOUT = Number(env("CONTRAIL_SIM_TIMEOUT_MS") ?? 600_000);

async function minimize(trace: Trace, mutant?: Mutant) {
  const first = (await runTrace(trace, { mutant })).violations[0]!;
  // Hold on to the same invariant so shrinking cannot drift to another bug.
  const code = first.replace(/^\[[^\]]*\] /, "").split(" ")[0]!;
  const fails = async (candidate: Trace) =>
    (await runTrace(candidate, { mutant })).violations.some((v) => v.includes(`] ${code} `) || v.startsWith(`${code} `));
  const shrunk = await shrink(trace, fails);
  const result = await runTrace(shrunk.trace, { mutant });
  return { ...shrunk, code, violations: result.violations };
}

function save(name: string, body: unknown): string {
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, name);
  writeFileSync(path, `${JSON.stringify(body, null, 1)}\n`);
  return path;
}

describe("sync simulator", () => {
  it.skipIf(Boolean(ONE_SEED || TRACE_FILE))(
    `holds every invariant over ${SEEDS} seeded sequences`,
    async () => {
      const coverage: Coverage = {};
      const failures: string[] = [];
      for (let seed = START; seed < START + SEEDS; seed++) {
        const trace = generateTrace(seed, { size: SIZE });
        const result = await runTrace(trace);
        mergeCoverage(coverage, result.coverage);
        if (result.ok) continue;
        const small = await minimize(trace);
        const path = save(`seed-${seed}.json`, { violations: small.violations, trace: small.trace });
        failures.push(
          `seed ${seed}: ${result.violations[0]}\n  minimized to ${small.trace.history.length} ops, ` +
            `${small.trace.steps.length} steps (${small.runs} runs): ${small.violations[0]}\n  ` +
            `replay: CONTRAIL_SIM_SEED=${seed} CONTRAIL_SIM_SIZE=${SIZE} pnpm test:sim\n  trace: ${path}`,
        );
        if (failures.length >= 5) break;
      }
      console.log(`[sync-sim] seeds ${START}..${START + SEEDS - 1} size ${SIZE} coverage ${JSON.stringify(coverage)}`);
      expect(failures.join("\n")).toBe("");
      // The run must actually have exercised what it claims to cover.
      for (const key of [
        "op_create", "op_update", "op_delete", "identity", "recreateAfterDelete",
        "deleteUnseen", "childWithoutParent", "duplicate", "replayed", "oobBatch",
        "faultBefore", "faultAfter", "disconnectError", "disconnectClose",
        "reconnect", "process", "superseded", "tombstones",
      ]) {
        expect(coverage[key] ?? 0, `coverage: ${key}`).toBeGreaterThan(0);
      }
    },
    TIMEOUT,
  );

  it("is deterministic: one seed yields one trace and one outcome", async () => {
    const a = generateTrace(4242, { size: SIZE });
    const b = generateTrace(4242, { size: SIZE });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const [first, second] = [await runTrace(a), await runTrace(b)];
    expect(second).toEqual(first);
  });

  // Each mutant is a deliberate fault in the test database wrapper, standing in
  // for a storage bug. The simulator has to notice it and reduce it.
  it.skipIf(Boolean(ONE_SEED || TRACE_FILE)).each<[Mutant, string]>([
    ["lost-delete", "V2"],
    ["stale-counts", "N1"],
    ["torn-checkpoint", "C1"],
    ["stale-search", "Q"],
  ])("detects and minimizes the deliberate fault %s", async (mutant, code) => {
    let caught: Trace | undefined;
    for (let seed = 1; seed <= 200 && !caught; seed++) {
      const trace = generateTrace(seed, { size: 40 });
      const result = await runTrace(trace, { mutant });
      if (result.violations.some((v) => v.includes(`] ${code}`) || v.startsWith(code))) caught = trace;
    }
    expect(caught, `${mutant} went unnoticed`).toBeDefined();
    const small = await minimize(caught!, mutant);
    console.log(
      `[sync-sim] mutant ${mutant}: seed ${caught!.seed}, ${caught!.history.length} ops / ${caught!.steps.length} steps ` +
        `-> ${small.trace.history.length} ops / ${small.trace.steps.length} steps in ${small.runs} runs: ${small.violations[0]}`,
    );
    expect(small.violations.length).toBeGreaterThan(0);
    expect(small.trace.history.length).toBeLessThanOrEqual(6);
    expect(small.trace.steps.length).toBeLessThanOrEqual(3);
    // The same minimized trace is clean without the fault.
    expect((await runTrace(small.trace)).violations).toEqual([]);
  }, TIMEOUT);

  it.runIf(Boolean(ONE_SEED))("replays CONTRAIL_SIM_SEED", async () => {
    const trace = generateTrace(Number(ONE_SEED), { size: SIZE });
    const result = await runTrace(trace);
    if (!result.ok) {
      const small = await minimize(trace);
      const path = save(`seed-${ONE_SEED}.json`, { violations: small.violations, trace: small.trace });
      console.log(`[sync-sim] minimized trace: ${path}\n${JSON.stringify(small.trace)}`);
    }
    expect(result.violations).toEqual([]);
  }, TIMEOUT);

  it.runIf(Boolean(TRACE_FILE))("replays CONTRAIL_SIM_TRACE", async () => {
    const body = JSON.parse(readFileSync(TRACE_FILE!, "utf8"));
    expect((await runTrace(body.trace ?? body)).violations).toEqual([]);
  }, TIMEOUT);

  // Minimized traces of genuine findings, kept as executable reproductions.
  // A file with `"expect": "fail"` documents an open bug: the test passes
  // while the bug reproduces and fails once it is fixed, so it gets promoted.
  const repros = (() => {
    try {
      return readdirSync(REPRO_DIR).filter((name) => name.endsWith(".json"));
    } catch {
      return [];
    }
  })();
  it.each(repros)("reproduction %s", async (name) => {
    const body = JSON.parse(readFileSync(join(REPRO_DIR, name), "utf8"));
    const result = await runTrace(body.trace);
    if (body.expect === "fail") {
      expect(result.violations.join("\n")).toContain(body.invariant);
    } else {
      expect(result.violations).toEqual([]);
    }
  });
});
