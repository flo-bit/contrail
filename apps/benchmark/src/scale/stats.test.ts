import assert from "node:assert/strict";
import { test } from "node:test";
import { compareBaseline, createBaseline, summarize, type ReportLike } from "./stats.ts";

const report = (overrides: Partial<{ fingerprint: string; statements: number; rowsRead: number | null; p50: number; digest: string; completed: boolean }> = {}): ReportLike => ({
  datasetVersion: 1,
  runs: [{
    backend: "sqlite", completed: overrides.completed ?? true, dataset: { records: 1000, seed: 42, digest: overrides.digest ?? "d" },
    queries: [{
      name: "list.first", fingerprint: overrides.fingerprint ?? "f",
      perRequest: { statements: overrides.statements ?? 2, rowsReturned: 50, rowsRead: overrides.rowsRead === undefined ? null : overrides.rowsRead },
      timing: { n: 3, minMs: 1, p50Ms: overrides.p50 ?? 2, p95Ms: 3, maxMs: 3, meanMs: 2 },
    }],
  }],
});

test("summarize uses nearest-rank percentiles", () => {
  const timing = summarize([5, 1, 3, 2, 4]);
  assert.deepEqual(timing, { n: 5, minMs: 1, p50Ms: 3, p95Ms: 5, maxMs: 5, meanMs: 3 });
  assert.equal(summarize([7]).p95Ms, 7);
  assert.throws(() => summarize([]));
});

test("baseline round-trips and flags regressions", () => {
  const baseline = createBaseline(report({ rowsRead: 100 }));
  assert.deepEqual(compareBaseline(report({ rowsRead: 105 }), baseline), []);
  assert.match(compareBaseline(report({ rowsRead: 150 }), baseline)[0]!, /rowsRead/);
  assert.match(compareBaseline(report({ rowsRead: 100, fingerprint: "x" }), baseline)[0]!, /fingerprint/);
  assert.match(compareBaseline(report({ rowsRead: 100, statements: 5 }), baseline)[0]!, /statements/);
  assert.match(compareBaseline(report({ rowsRead: 100, digest: "other" }), baseline)[0]!, /digest/);
  // Timings are informational unless a factor is requested.
  assert.deepEqual(compareBaseline(report({ rowsRead: 100, p50: 500 }), baseline), []);
  assert.match(compareBaseline(report({ rowsRead: 100, p50: 500 }), baseline, { timeFactor: 3 })[0]!, /p50/);
});

test("incomplete or unmatched runs never pass silently", () => {
  const baseline = createBaseline(report());
  assert.match(compareBaseline(report({ completed: false }), baseline)[0]!, /no completed run/);
  assert.equal(createBaseline(report({ completed: false })).runs.length, 0);
  // A proxy-only backend (no rowsRead) is not compared against a D1 counter.
  assert.deepEqual(compareBaseline(report(), createBaseline(report({ rowsRead: 10 }))), []);
});
