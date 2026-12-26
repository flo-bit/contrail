// Local-only: a real scheduled Worker with D1 leaves a dead Jetstream service
// for another one. Real sockets and the built package, no external network.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { create as createTid } from "@atcute/tid";

const ROOT = resolve(import.meta.dirname, "..");
const STATE_DIR = await mkdtemp(resolve(tmpdir(), "contrail-workerd-failover-"));
const NSID = "network.bsky.jetstream.subscribeEvents";
const START = Date.now() * 1000 - 20 * 60_000_000;

function textFrame(text) {
  const payload = Buffer.from(text);
  const header =
    payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
  return Buffer.concat([header, payload]);
}
const iso = (us) =>
  `${new Date(Math.floor(us / 1000)).toISOString().slice(0, -1)}${String(us % 1000).padStart(3, "0")}Z`;

/** Twenty posts, one a minute, numbered by each service in its own way. */
async function startJetstream(seqOf) {
  const state = { up: true, visible: 20, cursors: [] };
  const posts = Array.from({ length: 20 }, (_, n) => ({ n, seq: seqOf(n), us: START + n * 60_000_000 }));
  const server = createHttpServer((_request, response) => {
    response.writeHead(state.up ? 426 : 503).end();
  });
  const sockets = new Set();
  server.on("upgrade", (request, socket) => {
    socket.on("error", () => {});
    if (!state.up) return socket.destroy();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const cursor = Number(new URL(request.url, "http://x").searchParams.get("cursor"));
    state.cursors.push(cursor);
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    for (const { n, seq, us } of posts.slice(0, state.visible)) {
      if ((cursor < 1e15 ? seq : us) < cursor) continue;
      socket.write(textFrame(JSON.stringify({
        $type: "message",
        payload: {
          $type: `${NSID}#commit`, seq, did: "did:plc:workerdfailover0000000000",
          time: iso(us), witnessedAt: iso(us), rev: createTid(us, 1), operation: "create",
          collection: "com.example.post", rkey: `p${n}`, cid: `bafyreib${n}`,
          record: { $type: "com.example.post", text: `post ${n}`, createdAt: iso(us) },
        },
      })));
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => { for (const socket of sockets) socket.destroy(); server.close(); },
  };
}

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const east = await startJetstream((n) => 5_000 + n);
const west = await startJetstream((n) => 90 + n * 3);
east.state.visible = 8;
const origin = `http://127.0.0.1:${await freePort()}`;
let output = "";
const child = spawn(
  resolve(ROOT, "node_modules/.bin/wrangler"),
  [
    "dev", "--config", "tests/workerd/failover.wrangler.jsonc",
    "--port", new URL(origin).port, "--inspector-port", String(await freePort()),
    "--var", `EAST:${east.url}`, "--var", `WEST:${west.url}`, "--var", `START_US:${START}`,
    "--test-scheduled", "--persist-to", STATE_DIR,
  ],
  {
    cwd: ROOT,
    // No banner means no check for a newer Wrangler at the npm registry, and no
    // usage reports: this test is local only.
    env: { ...process.env, CI: "true", NO_COLOR: "1", WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });

const read = async (path = "/state") => {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(20_000) });
  assert(response.ok, `${path} returned ${response.status}`);
  return response.json();
};
async function until(label, attempt) {
  const deadline = Date.now() + 60_000;
  let last;
  while (Date.now() < deadline) {
    assert(child.exitCode === null, "wrangler exited early");
    try {
      const value = await attempt();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((done) => setTimeout(done, 300));
  }
  throw new Error(`timed out: ${label} ${last ?? ""}`);
}
const tick = () => fetch(`${origin}/__scheduled`, { signal: AbortSignal.timeout(30_000) });

try {
  await until("startup", () => read());
  await tick();
  const before = await until("east cursor", async () => {
    const state = await read();
    return state.time_us === 5_007 && state;
  });
  assert(before.service === east.url && before.epoch === "smoke", `unexpected start ${JSON.stringify(before)}`);
  assert(before.witnessed_us === START + 7 * 60_000_000, "witnessedAt was not saved");

  east.state.up = false;
  // One failed run is not an outage. Then two minutes of it, without waiting.
  await tick();
  await until("the first failure", async () => (await read()).failing_since !== null);
  assert((await read()).service === east.url, "moved after one failed run");
  await read("/age");
  await tick();
  const after = await until("the switch", async () => {
    const state = await read();
    return state.service === west.url && state;
  });
  assert(after.time_us === 90 + 19 * 3, `expected the last seq of west, got ${after.time_us}`);
  assert(after.records === 20, `expected 20 records, got ${after.records}`);
  assert(after.epoch === `smoke~${after.namespace}`, `served epoch ${after.epoch}`);
  assert(west.state.cursors.every((cursor) => cursor > 1e15 || cursor < 5_000), "a seq of east was sent to west");

  // A writer that still belongs to east, with a higher seq, on real D1.
  const stale = await read("/stale");
  assert(/NOT NULL constraint failed: cursor\.time_us/.test(stale.error), `stale writer: ${stale.error}`);
  assert(stale.state.time_us === after.time_us && stale.marker === null, "a stale transaction was not rolled back");

  await tick();
  await until("the exact resume", () => west.state.cursors.at(-1) === after.time_us);
  // tests/workerd/offline.mjs logs every request it refuses.
  assert(!output.includes("[offline] refused"), `the Worker tried to reach the network:\n${
    output.split("\n").filter((line) => line.includes("[offline] refused")).slice(0, 10).join("\n")}`);
  console.log("workerd failover passed: seq 5007 on one service, by time to seq 147 on the other, stale writer rolled back");
} catch (error) {
  console.error(output.split("\n").filter((line) => !line.includes("GET /state")).join("\n").slice(-6_000));
  throw error;
} finally {
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((done) => child.once("exit", done)),
    new Promise((done) => setTimeout(done, 5_000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
  east.close();
  west.close();
  await rm(STATE_DIR, { recursive: true, force: true });
}
