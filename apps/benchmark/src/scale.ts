/** Scalable synthetic performance suite: `pnpm bench:scale --help`. Local only. */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BACKENDS, openBackend, type BackendName } from "./scale/backends.ts";
import { DATASET_VERSION } from "./scale/dataset.ts";
import { compareBaseline, createBaseline, type Baseline } from "./scale/stats.ts";
import { runScale } from "./scale/suite.ts";

const ROOT = resolve(import.meta.dirname, "..");
const HELP = `Local-only scalable synthetic benchmark (deterministic skewed corpus, real routes)

Usage: pnpm bench:scale [options]
  --sizes 10000,100000        Total records per corpus (default 10000). 200..2,000,000
  --backends sqlite,d1,pglite Default: sqlite. d1 = local workerd emulator; pglite = in-process Postgres
  --seed 42                   Corpus seed
  --warmups 3 --iterations 20 Per query case
  --operations 200            Units per mutation workload
  --batch-size 25             Records per ingestion batch
  --max-seconds 900           Wall-clock budget per (backend, size); the run is reported incomplete beyond it
  --max-db-gb 6               Abort a seed whose database directory grows beyond this
  --min-free-gb 12            Abort when the scratch volume has less free space
  --work-dir DIR              Scratch parent (default: OS temp dir). Fixture databases are always deleted
  --skip-optimize             Do not refresh planner statistics after seeding
  --output FILE               JSON report (default: results/scale-latest.json)
  --baseline FILE             Fail on changed fingerprints or grown per-request counters
  --time-factor N             With --baseline: also fail when p50 exceeds N x baseline (off by default)
  --write-baseline FILE       Write a reviewed machine-readable baseline

Counters: rowsRead/rowsWritten appear only for the local D1 emulator and are not billed
Cloudflare D1 usage. Other backends report labelled proxies (rowsReturned, driver changes).`;

const { values } = parseArgs({ options: {
  sizes: { type: "string", default: "10000" }, backends: { type: "string", default: "sqlite" }, seed: { type: "string", default: "42" },
  warmups: { type: "string", default: "3" }, iterations: { type: "string", default: "20" }, operations: { type: "string", default: "200" },
  "batch-size": { type: "string", default: "25" }, "max-seconds": { type: "string", default: "900" }, "max-db-gb": { type: "string", default: "6" },
  "min-free-gb": { type: "string", default: "12" }, "work-dir": { type: "string" }, "skip-optimize": { type: "boolean", default: false },
  output: { type: "string" }, baseline: { type: "string" }, "time-factor": { type: "string" }, "write-baseline": { type: "string" }, help: { type: "boolean" },
} });

function integer(name: string, min: number, max: number): number {
  const value = Number((values as Record<string, unknown>)[name]);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`--${name} must be an integer in ${min}..${max}`);
  return value;
}
function number(name: string, min: number): number {
  const value = Number((values as Record<string, unknown>)[name]);
  if (!Number.isFinite(value) || value < min) throw new Error(`--${name} must be a number >= ${min}`);
  return value;
}

async function main() {
  if (values.help) { console.log(HELP); return; }
  const sizes = values.sizes!.split(",").map(Number);
  if (!sizes.length || sizes.some((size) => !Number.isSafeInteger(size)) || new Set(sizes).size !== sizes.length) throw new Error("--sizes must be unique integers");
  const backends = values.backends!.split(",") as BackendName[];
  for (const backend of backends) if (!BACKENDS.includes(backend)) throw new Error(`Unknown backend ${backend} (${BACKENDS.join(", ")})`);
  const options = {
    seed: integer("seed", 0, 0xffff_ffff), warmups: integer("warmups", 0, 1000), iterations: integer("iterations", 1, 100_000),
    operations: integer("operations", 1, 100_000), batchSize: integer("batch-size", 1, 500), maxSeconds: number("max-seconds", 1),
    maxDbBytes: number("max-db-gb", 0.001) * 2 ** 30, minFreeBytes: number("min-free-gb", 0) * 2 ** 30, optimize: !values["skip-optimize"],
  };
  const parent = resolve(values["work-dir"] ?? tmpdir());
  await mkdir(parent, { recursive: true });
  const git = (...args: string[]) => { try { return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return null; } };
  const disk = await statfs(parent);
  const report: Record<string, any> = {
    format: "contrail.scale-benchmark", version: 1, datasetVersion: DATASET_VERSION, generatedAt: new Date().toISOString(),
    git: { commit: git("rev-parse", "HEAD"), dirty: Boolean(git("status", "--porcelain")) },
    environment: {
      node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? null, cpus: cpus().length,
      totalMemoryBytes: totalmem(), freeDiskBytesAtStart: disk.bavail * disk.bsize,
    },
    options: { ...options, sizes, backends },
    billingNotice: "Local measurements only. rowsRead/rowsWritten exist solely for the local workerd D1 emulator and are not billed Cloudflare D1 usage; native SQLite and PGlite report labelled proxies. Remote billing equivalence is uncalibrated.",
    runs: [],
  };
  for (const name of backends) for (const records of sizes) {
    const workDir = await mkdtemp(join(parent, `contrail-scale-${name}-`));
    console.log(`\n${name}: ${records.toLocaleString()} records, seed ${options.seed}`);
    let backend;
    try {
      backend = await openBackend(name, workDir);
      const run = await runScale(backend, { ...options, records, workDir, log: (message) => console.log(message) });
      report.runs.push(run);
      console.log(run.completed
        ? `  completed in ${(run.elapsedMs / 1000).toFixed(1)}s, ${run.verification.assertions} checks, peak RSS ${(run.peakRssBytes / 2 ** 20).toFixed(0)} MiB`
        : `  INCOMPLETE: ${run.incompleteReason}`);
    } catch (error) {
      report.runs.push({ backend: name, dataset: { records, seed: options.seed, digest: null }, completed: false, incompleteReason: error instanceof Error ? error.message : String(error), queries: [] });
      console.log(`  INCOMPLETE: ${report.runs.at(-1).incompleteReason}`);
    } finally {
      await backend?.close().catch(() => {});
      // Fixture databases never outlive the run.
      await rm(workDir, { recursive: true, force: true });
    }
  }
  const output = resolve(values.output ?? join(ROOT, "results/scale-latest.json"));
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(`\nReport: ${output}`);
  const incomplete = report.runs.filter((run: any) => !run.completed);
  const failures: string[] = incomplete.map((run: any) => `${run.backend}/${run.dataset.records}: ${run.incompleteReason}`);
  if (values.baseline) {
    failures.push(...compareBaseline(report as any, JSON.parse(await readFile(resolve(values.baseline), "utf8")) as Baseline,
      { timeFactor: values["time-factor"] ? number("time-factor", 1) : undefined }));
  }
  if (values["write-baseline"] && !incomplete.length) {
    const path = resolve(values["write-baseline"]);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(createBaseline(report as any), null, 2) + "\n");
    console.log(`Baseline written: ${path} (review before committing)`);
  }
  if (failures.length) throw new Error(`Scale suite did not pass:\n${failures.map((failure) => `- ${failure}`).join("\n")}`);
  console.log(`All ${report.runs.length} run(s) completed and validated.${values.baseline ? " Baseline checks passed." : ""}`);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
