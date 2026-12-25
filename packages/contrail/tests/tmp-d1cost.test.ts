import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { it, vi } from "vitest";
const src = vi.hoisted(() => ({ events: [] as any[] }));
vi.mock("../src/core/jetstream-live", async (o) => ({ ...(await o<any>()), JetstreamLiveSubscription: class {
  cursor: any; s: any; constructor(p: any) { this.s = p.cursor ?? 0; this.cursor = this.s; }
  async *[Symbol.asyncIterator]() { for (const e of src.events) if (e.seq > this.s) yield e; }
} }));
vi.mock("../src/core/identity", async (o) => ({ ...(await o<any>()), refreshStaleIdentities: vi.fn() }));
import { initSchema, resolveConfig, runIngestCycle } from "../src/index";
it("cost", async () => {
  const { Miniflare, convertV4MiniflareOptions } = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"))("miniflare");
  const o = { cf: false, modules: true, script: "export default {fetch(){return new Response()}}", compatibilityDate: "2026-04-01", d1Databases: ["DB"] };
  const mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(o) : o);
  const d1: any = await mf.getD1Database("DB");
  const c = { r: 0, w: 0, s: 0, trips: 0 };
  const add = (x: any) => { c.r += x.meta.rows_read; c.w += x.meta.rows_written; c.s++; };
  const wrap = (st: any): any => ({ st, bind: (...v: any[]) => wrap(st.bind(...v)), run: async () => { const x = await st.run(); add(x); c.trips++; return x; }, all: async () => { const x = await st.all(); add(x); c.trips++; return x; }, first: async () => { const x = await st.all(); add(x); c.trips++; return x.results[0] ?? null; } });
  const db: any = { prepare: (q: string) => wrap(d1.prepare(q)), batch: async (a: any[]) => { const x = await d1.batch(a.map((y) => y.st)); x.forEach(add); c.trips++; return x; } };
  const cfg = resolveConfig({ namespace: "com.example", profiles: [], constellation: false, logger: { log() {}, warn() {}, error() {} }, orderedSource: { source: "jetstream", epoch: "e" }, collections: { event: { collection: "com.example.event" } } });
  await initSchema(db, cfg);
  const b = (seq: number) => ({ seq, time_us: 1.78e15 + seq, witnessed_us: 1.78e15 + seq });
  const ev = (seq: number) => ({ kind: "commit", ...b(seq), did: `did:plc:x${seq}`, commit: { rev: String(seq), collection: "com.example.event", operation: "create", rkey: `r${seq}`, cid: `b${seq}`, record: { $type: "com.example.event" } } });
  const id = (seq: number, handle?: string) => ({ kind: "identity", ...b(seq), did: `did:plc:z${seq}`, identity: { did: `did:plc:z${seq}`, handle } });
  const ac = (seq: number, n: number, active: boolean) => ({ kind: "account", ...b(seq), did: `did:plc:x${100 + n}`, account: { did: `did:plc:x${100 + n}`, active } });
  const step = async (name: string) => { Object.assign(c, { r: 0, w: 0, s: 0, trips: 0 }); await runIngestCycle(db, cfg, { maxDrainMs: 2000 }); appendFileSync("/tmp/d1cost.log", `${name} ${JSON.stringify(c)}\n`); };
  src.events = [ev(1)]; await step("first");
  await step("idle");
  src.events = [id(50)]; await step("filtered only");
  src.events = Array.from({ length: 50 }, (_, i) => ev(100 + i)); await step("50 records");
  src.events = Array.from({ length: 200 }, (_, i) => ev(200 + i)); await step("200 records");
  src.events = Array.from({ length: 100 }, (_, i) => id(500 + i, `h${i}.test`)); await step("100 handles");
  src.events = Array.from({ length: 20 }, (_, i) => ac(700 + i, i, false)); await step("20 takedowns");
  src.events = Array.from({ length: 20 }, (_, i) => ac(800 + i, i, true)); await step("20 reactivations");
  await mf.dispose();
}, 60000);
