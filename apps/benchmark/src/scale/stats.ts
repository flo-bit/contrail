/** Timing summaries and baseline comparison for scale reports. Pure functions. */
export interface Timing { n: number; minMs: number; p50Ms: number; p95Ms: number; maxMs: number; meanMs: number }
const round = (value: number) => Math.round(value * 1000) / 1000;

export function summarize(samples: number[]): Timing {
  if (!samples.length) throw new Error("No timing samples");
  const sorted = [...samples].sort((a, b) => a - b);
  // Nearest-rank percentile: never interpolates beyond observed values.
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
  return {
    n: sorted.length, minMs: round(sorted[0]!), p50Ms: round(at(0.5)), p95Ms: round(at(0.95)),
    maxMs: round(sorted.at(-1)!), meanMs: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
}

export interface BaselineCase {
  fingerprint: string; statementsPerRequest: number; rowsReturnedPerRequest: number;
  rowsReadPerRequest: number | null; p50Ms: number;
}
export interface BaselineRun {
  backend: string; records: number; seed: number; datasetDigest: string;
  cases: Record<string, BaselineCase>;
}
export interface Baseline { format: "contrail.scale-baseline"; version: 1; datasetVersion: number; runs: BaselineRun[] }
export interface ReportLike {
  datasetVersion: number;
  runs: Array<{
    backend: string; completed: boolean; dataset: { records: number; seed: number; digest: string };
    queries: Array<{ name: string; fingerprint: string; perRequest: { statements: number; rowsReturned: number; rowsRead: number | null }; timing: Timing }>;
  }>;
}

export function createBaseline(report: ReportLike): Baseline {
  return {
    format: "contrail.scale-baseline", version: 1, datasetVersion: report.datasetVersion,
    runs: report.runs.filter((run) => run.completed).map((run) => ({
      backend: run.backend, records: run.dataset.records, seed: run.dataset.seed, datasetDigest: run.dataset.digest,
      cases: Object.fromEntries(run.queries.map((query) => [query.name, {
        fingerprint: query.fingerprint, statementsPerRequest: query.perRequest.statements,
        rowsReturnedPerRequest: query.perRequest.rowsReturned, rowsReadPerRequest: query.perRequest.rowsRead, p50Ms: query.timing.p50Ms,
      }])),
    })),
  };
}

/** Deterministic facts must match exactly; counters may not grow beyond tolerance.
 * Timings are machine-dependent and only compared when timeFactor is given. */
export function compareBaseline(report: ReportLike, baseline: Baseline, options: { rowTolerance?: number; timeFactor?: number } = {}): string[] {
  const failures: string[] = [];
  const tolerance = options.rowTolerance ?? 0.1;
  if (baseline.datasetVersion !== report.datasetVersion) return [`dataset version ${report.datasetVersion} != baseline ${baseline.datasetVersion}`];
  let matched = 0;
  for (const run of report.runs.filter((entry) => entry.completed)) {
    const expected = baseline.runs.find((entry) => entry.backend === run.backend && entry.records === run.dataset.records && entry.seed === run.dataset.seed);
    if (!expected) continue;
    matched++;
    const label = `${run.backend}/${run.dataset.records}`;
    if (expected.datasetDigest !== run.dataset.digest) failures.push(`${label}: dataset digest changed`);
    for (const [name, base] of Object.entries(expected.cases)) {
      const query = run.queries.find((entry) => entry.name === name);
      if (!query) { failures.push(`${label} ${name}: case missing`); continue; }
      if (query.fingerprint !== base.fingerprint) failures.push(`${label} ${name}: result fingerprint changed`);
      const grew = (now: number, then: number) => now > then * (1 + tolerance) + 1e-9;
      if (grew(query.perRequest.statements, base.statementsPerRequest)) failures.push(`${label} ${name}: statements/request ${query.perRequest.statements} > ${base.statementsPerRequest}`);
      if (grew(query.perRequest.rowsReturned, base.rowsReturnedPerRequest)) failures.push(`${label} ${name}: rowsReturned/request ${query.perRequest.rowsReturned} > ${base.rowsReturnedPerRequest}`);
      if (base.rowsReadPerRequest != null && query.perRequest.rowsRead != null && grew(query.perRequest.rowsRead, base.rowsReadPerRequest)) {
        failures.push(`${label} ${name}: rowsRead/request ${query.perRequest.rowsRead} > ${base.rowsReadPerRequest}`);
      }
      if (options.timeFactor && query.timing.p50Ms > base.p50Ms * options.timeFactor + 1) failures.push(`${label} ${name}: p50 ${query.timing.p50Ms}ms > ${options.timeFactor}x baseline ${base.p50Ms}ms`);
    }
  }
  if (!matched) failures.push("no completed run matches a baseline run (backend, records, seed)");
  return failures;
}
