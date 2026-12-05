// Local-only: the built Alluvium adapter in workerd loads a real multi-frame
// zstd export into D1, decoding it frame by frame, and falls back to
// uncompressed lines when told to.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const FIXTURE = readFileSync(resolve(import.meta.dirname, "fixtures/alluvium/calendar-events.zst"));
const RECORDS = 2_000;

/** The fixture's lines, decoded frame by frame with the walker's source
 * (Node strips its types). */
async function plainFixture() {
  const { zstdFrames } = await import("../src/adapters/zstd-frames.ts");
  const parts = [];
  for await (const frame of zstdFrames((async function* () { yield FIXTURE; })())) {
    parts.push(zstdDecompressSync(frame));
  }
  return Buffer.concat(parts);
}

async function availablePort() {
  const server = createServer();
  await new Promise((r, j) => { server.once("error", j); server.listen(0, "127.0.0.1", r); });
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

const plain = await plainFixture();
const lines = plain.toString("utf8").trimEnd().split("\n");
const end = JSON.parse(lines.at(-1));
const served = [];
const alluvium = createHttpServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/alluvium/head") {
    res.writeHead(200, { "content-type": "application/json" });
    // Fresh enough for the adapter's age checks.
    res.end(JSON.stringify({ cursor: end.cursor, time_us: Date.now() * 1000 - 60e6, excludes: [] }));
    return;
  }
  if (url.pathname !== "/export") { res.writeHead(404); res.end(); return; }
  const framed = (req.headers.accept ?? "").includes("application/zstd");
  served.push(framed ? "application/zstd" : "application/x-ndjson");
  res.writeHead(200, {
    "content-type": framed ? "application/zstd" : "application/x-ndjson",
    "alluvium-cursor": String(end.cursor),
    "alluvium-time-us": String(Date.now() * 1000),
  });
  // Odd-sized writes, so frames straddle chunks.
  const body = framed ? FIXTURE : plain;
  for (let at = 0; at < body.length; at += 7_777) res.write(body.subarray(at, at + 7_777));
  res.end();
});
await new Promise((r) => alluvium.listen(0, "127.0.0.1", r));
const alluviumUrl = `http://127.0.0.1:${alluvium.address().port}`;

const port = await availablePort();
const inspectorPort = await availablePort();
const stateDir = await mkdtemp(resolve(tmpdir(), "contrail-workerd-alluvium-"));
let output = "";
const child = spawn(
  resolve(PACKAGE_ROOT, "node_modules/.bin/wrangler"),
  ["dev", "--config", "tests/workerd-alluvium/wrangler.jsonc", "--port", String(port),
    "--inspector-port", String(inspectorPort), "--persist-to", stateDir, "--log-level", "log"],
  { cwd: PACKAGE_ROOT, env: { ...process.env, CI: "true", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] },
);
child.stdout.on("data", (c) => { output += c; });
child.stderr.on("data", (c) => { output += c; });

async function run(query) {
  const deadline = Date.now() + 60_000;
  let last;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler exited with ${child.exitCode}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/?endpoint=${encodeURIComponent(alluviumUrl)}${query}`);
      const text = await res.text();
      if (res.ok) return JSON.parse(text);
      last = new Error(`${res.status} ${text.slice(0, 500)}`);
      if (res.status !== 503) throw last;
    } catch (error) {
      last = error;
      if (!/ECONNREFUSED|fetch failed/.test(String(error?.cause ?? error))) throw error;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw last ?? new Error("timed out");
}

try {
  const zstd = await run("");
  if (zstd.count !== RECORDS || zstd.recordsLoaded !== RECORDS || served[0] !== "application/zstd") {
    throw new Error(`zstd load: ${JSON.stringify({ zstd, served })}`);
  }
  // The uncompressed fallback, into a second, fresh database.
  const plainRun = await run("&zstd=off&db=DB2");
  if (plainRun.count !== RECORDS || served.at(-1) !== "application/x-ndjson") {
    throw new Error(`uncompressed load: ${JSON.stringify({ plainRun, served })}`);
  }
  console.log(
    `workerd alluvium passed: ${zstd.count} records from ${served[0]}, ` +
      `${plainRun.count} from ${served.at(-1)}`,
  );
} catch (error) {
  console.error(error);
  console.error("\n--- Wrangler output ---\n" + output.slice(-20_000));
  process.exitCode = 1;
} finally {
  child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 500));
  if (child.exitCode === null) child.kill("SIGKILL");
  alluvium.close();
  await rm(stateDir, { recursive: true, force: true });
}
