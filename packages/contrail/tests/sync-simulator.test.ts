/**
 * Synchronization correctness simulator. See tests/sync-sim/README.md.
 *
 *   pnpm test:sim                         CI-sized run
 *   pnpm test:sim:extended                thousands of longer sequences
 *   CONTRAIL_SIM_SEED=1234 pnpm test:sim  replay one seed
 *   CONTRAIL_SIM_TRACE=file.json pnpm test:sim   replay a saved trace
 *
 * A trace file is self-contained and needs no other flag. A seed replay needs
 * the same CONTRAIL_SIM_SIZE and schedule flags; the failure output prints them.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { TEST_POSTGRES } from "./helpers";
import {
  generateTrace,
  mergeCoverage,
  runTrace,
  shrink,
  violationCode,
  type Coverage,
  type Mutant,
  type Trace,
} from "./sync-sim/sim";

// No network and no real backoff: identity refresh is a remote lookup, and
// reconnect delays would only slow the simulated clock.
vi.mock("../src/core/profile-backfill", () => ({ drainActorWork: vi.fn() }));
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
// PGlite boots one WASM PostgreSQL per sequence, so its default is small.
const SEEDS = Number(env("CONTRAIL_SIM_SEEDS") ?? (TEST_POSTGRES ? 12 : 250));
const START = Number(env("CONTRAIL_SIM_START") ?? 1);
const SIZE = Number(env("CONTRAIL_SIM_SIZE") ?? 60);
// Backfill schedules that race live ingestion are on by default; `=0` turns
// one off to narrow down a failure.
const GEN = {
  size: SIZE,
  staleSnapshots: env("CONTRAIL_SIM_STALE_SNAPSHOTS") !== "0",
  arrivalLag: env("CONTRAIL_SIM_ARRIVAL_LAG") !== "0",
};
const FLAGS =
  (GEN.staleSnapshots ? "" : "CONTRAIL_SIM_STALE_SNAPSHOTS=0 ") +
  (GEN.arrivalLag ? "" : "CONTRAIL_SIM_ARRIVAL_LAG=0 ");
const ONE_SEED = env("CONTRAIL_SIM_SEED");
const TRACE_FILE = env("CONTRAIL_SIM_TRACE");
const OUT_DIR = env("CONTRAIL_SIM_OUT") ?? join(here, "sync-sim", ".failures");
const REPRO_DIR = join(here, "sync-sim", "repros");
const TIMEOUT = Number(env("CONTRAIL_SIM_TIMEOUT_MS") ?? 600_000);

async function minimize(trace: Trace, mutant?: Mutant) {
  const first = (await runTrace(trace, { mutant })).violations[0]!;
  // Hold on to the same invariant so shrinking cannot drift to another bug.
  const code = violationCode(first);
  const fails = async (candidate: Trace) =>
    (await runTrace(candidate, { mutant })).violations.some((v) => violationCode(v) === code);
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
        const trace = generateTrace(seed, GEN);
        const result = await runTrace(trace);
        mergeCoverage(coverage, result.coverage);
        if (result.ok) continue;
        const small = await minimize(trace);
        const path = save(`seed-${seed}.json`, { violations: small.violations, trace: small.trace });
        failures.push(
          `seed ${seed}: ${result.violations[0]}\n  minimized to ${small.trace.history.length} ops, ` +
            `${small.trace.steps.length} steps (${small.runs} runs): ${small.violations[0]}\n  ` +
            `replay: ${FLAGS}CONTRAIL_SIM_SEED=${seed} CONTRAIL_SIM_SIZE=${SIZE} pnpm test:sim\n  trace: ${path}`,
        );
        if (failures.length >= 5) break;
      }
      console.log(`[sync-sim] seeds ${START}..${START + SEEDS - 1} size ${SIZE} coverage ${JSON.stringify(coverage)}`);
      expect(failures.join("\n")).toBe("");
      // The run must actually have exercised what it claims to cover.
      for (const key of [
        "op_create", "op_update", "op_delete", "identity", "recreateAfterDelete",
        "deleteUnseen", "childWithoutParent", "duplicate", "replayed", "oobBatch",
        "snapshot", "snapshotRecords", "snapshotMultiPage", "snapshotAlreadyComplete",
        "snapshotStale", "snapshotLagged",
        "faultBefore", "faultAfter", "disconnectError", "disconnectClose",
        "reconnect", "process", "superseded", "tombstones",
      ]) {
        if (SEEDS < 100) break;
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
  // The mutants match SQLite statement text, so they run on SQLite only.
  it.skipIf(Boolean(ONE_SEED || TRACE_FILE || TEST_POSTGRES)).each<[Mutant, string]>([
    ["lost-delete", "V2"],
    ["stale-counts", "N1"],
    ["torn-checkpoint", "C1"],
    ["stale-search", "Q"],
  ])("detects and minimizes the deliberate fault %s", async (mutant, code) => {
    let caught: Trace | undefined;
    for (let seed = 1; seed <= 200 && !caught; seed++) {
      const trace = generateTrace(seed, { size: 40 });
      const result = await runTrace(trace, { mutant });
      if (result.violations.some((v) => violationCode(v).startsWith(code))) caught = trace;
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
    const trace = generateTrace(Number(ONE_SEED), GEN);
    const result = await runTrace(trace);
    if (!result.ok) {
      const small = await minimize(trace);
      const path = save(`seed-${ONE_SEED}.json`, { violations: small.violations, trace: small.trace });
      console.log(
        `[sync-sim] replay: ${FLAGS}CONTRAIL_SIM_SEED=${ONE_SEED} CONTRAIL_SIM_SIZE=${SIZE} pnpm test:sim\n` +
          `[sync-sim] minimized trace: ${path}\n${JSON.stringify(small.trace)}`,
      );
    }
    expect(result.violations).toEqual([]);
  }, TIMEOUT);

  it.runIf(Boolean(TRACE_FILE))("replays CONTRAIL_SIM_TRACE", async () => {
    const body = JSON.parse(readFileSync(TRACE_FILE!, "utf8"));
    expect((await runTrace(body.trace ?? body)).violations).toEqual([]);
  }, TIMEOUT);

  // Minimized traces of genuine findings, kept as executable regressions: a
  // fixed finding's trace must hold every invariant.
  // A file with an `openInvariants` list documents a bug that is still open.
  // Its trace gets two tests: an ordinary one that fails on a broken file, an
  // unexpected error or any violation outside that exact list, and an
  // `it.fails` one holding the correct expectation (none of the listed
  // invariants is violated). When the bug is fixed the `it.fails` test turns
  // red; drop `openInvariants` from the file to promote it.
  const repros = (() => {
    try {
      return readdirSync(REPRO_DIR).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return [];
    }
  })();
  describe.each(repros)("reproduction %s", (name) => {
    const body = JSON.parse(readFileSync(join(REPRO_DIR, name), "utf8"));
    const open: string[] = body.openInvariants ?? [];
    const codes = async () => (await runTrace(body.trace)).violations.map(violationCode);

    it(open.length ? "runs with no violation outside its open invariants" : "holds every invariant", async () => {
      expect(body.trace?.history?.length).toBeGreaterThan(0);
      expect((await codes()).filter((code) => !open.includes(code))).toEqual([]);
    });

    if (open.length) {
      it.fails(`open finding: holds ${open.join(", ")}`, async () => {
        expect((await codes()).filter((code) => open.includes(code))).toEqual([]);
      });
    }
  });
});
