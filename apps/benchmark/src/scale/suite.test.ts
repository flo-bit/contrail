import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBackend } from "./backends.ts";
import { compareBaseline, createBaseline } from "./stats.ts";
import { runScale, type RunOptions } from "./suite.ts";

async function run(overrides: Partial<RunOptions> = {}) {
  const workDir = await mkdtemp(join(tmpdir(), "contrail-scale-test-"));
  const backend = await openBackend("sqlite", workDir);
  try {
    return await runScale(backend, {
      records: 1500, seed: 7, batchSize: 25, warmups: 1, iterations: 2, operations: 20, maxSeconds: 120,
      maxDbBytes: 2 ** 30, minFreeBytes: 0, optimize: true, workDir, log() {}, ...overrides,
    });
  } finally {
    await backend.close();
    await rm(workDir, { recursive: true, force: true });
  }
}
const report = (runs: any[]) => ({ datasetVersion: 1, runs });

test("small native SQLite run validates every workload and is reproducible", async () => {
  const [a, b] = [await run(), await run()];
  assert.equal(a.incompleteReason, null);
  assert.equal(a.completed, true);
  assert.equal(a.verification.networkAttempts, 0);
  assert.deepEqual(a.verification.warnings, []);
  assert.ok(a.queries.length >= 20 && a.ingestion.length === 6);
  for (const query of a.queries) {
    assert.equal(query.validation, "passed");
    assert.ok(query.plans.length > 0 && query.plans.every((plan: any) => Array.isArray(plan.plan)), `${query.name} has query plans`);
    assert.ok(query.timing.n === 2 && query.timing.p50Ms > 0);
    // Native SQLite has no rows-read counter: it must be absent, never a guess.
    assert.equal(query.perRequest.rowsRead, null);
    assert.ok(query.perRequest.statements >= 1);
  }
  assert.match(a.counterSource, /proxy/);
  assert.ok(a.storage.fileBytes > 0 && a.storage.rows.records_post === a.dataset.plan.posts);
  assert.equal(a.ingestion.find((entry: any) => entry.name === "ingest.exact-replay").accepted, 0);
  // Same seed: identical corpus and identical results, so a baseline of one run passes the other.
  assert.equal(a.dataset.digest, b.dataset.digest);
  assert.deepEqual(compareBaseline(report([b]), createBaseline(report([a]))), []);
  const c = await run({ seed: 8 });
  assert.notEqual(c.dataset.digest, a.dataset.digest);
});

test("an exhausted time budget is reported as incomplete, not as a result", async () => {
  const result = await run({ maxSeconds: 0.001 });
  assert.equal(result.completed, false);
  assert.match(result.incompleteReason, /time budget/);
  assert.equal(result.queries.length, 0);
  assert.equal(createBaseline(report([result])).runs.length, 0);
});

test("fixture databases are removed after a run", async () => {
  const before = (await readdir(tmpdir())).filter((name) => name.startsWith("contrail-scale-test-"));
  await run({ records: 400, operations: 5 });
  const after = (await readdir(tmpdir())).filter((name) => name.startsWith("contrail-scale-test-"));
  assert.deepEqual(after, before);
});
