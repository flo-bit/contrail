import { encode } from "@atcute/cbor";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDb, makeEvent, TEST_CONFIG } from "./helpers";
import { labelsBackfillDatabase } from "../src/workers/backfill";
import { runLabelBackfillQueue } from "../src/core/moderation-sync";
import {
  hydrateLabels,
  ingestRecords,
  initSchema,
  queryRecords,
  resolveConfig,
  runLabelIngestCycle,
  type Database,
} from "../src/index";

const src = "did:plc:external";
const did = "did:plc:test";
const label = { src, uri: did, val: "!hide", cts: "2026-01-01T00:00:00Z" };

class LabelSocket extends EventTarget {
  static instances: LabelSocket[] = [];
  binaryType = "arraybuffer";
  closed = false;
  constructor(readonly url: string) {
    super();
    LabelSocket.instances.push(this);
  }
  frame(payload: object, type = "#labels") {
    const header = encode({ op: 1, t: type });
    const body = encode(payload);
    const bytes = new Uint8Array(header.length + body.length);
    bytes.set(header);
    bytes.set(body, header.length);
    this.dispatchEvent(new MessageEvent("message", { data: bytes.buffer }));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.dispatchEvent(new Event("close")));
  }
}

function policy(values: string[]) {
  return resolveConfig({
    ...TEST_CONFIG,
    profiles: [],
    logger: { log() {}, warn() {}, error() {} },
    labels: { sources: [{ did: src, endpoint: "https://labels.example", enforce: true, values }] },
  });
}

async function setup(config = policy(["!hide"])) {
  LabelSocket.instances = [];
  vi.stubGlobal("WebSocket", LabelSocket);
  const db = createTestDb();
  await initSchema(db, config);
  await ingestRecords(db, [makeEvent()], config);
  await db.prepare("INSERT INTO labeler_cursors (did, cursor, endpoint, resolved_at) VALUES (?, 10, ?, ?)")
    .bind(src, "https://labels.example", Date.now()).run();
  return { db, config };
}

async function socket() {
  await vi.waitFor(() => expect(LabelSocket.instances).toHaveLength(1));
  return LabelSocket.instances[0]!;
}

async function cursor(db: Database) {
  return Number((await db.prepare("SELECT cursor FROM labeler_cursors WHERE did = ?").bind(src).first<any>())?.cursor);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("scheduled label ingestion", () => {
  it("one-off backfill ignores moving live-only cursors and moderator sources, even with history enabled elsewhere", async () => {
    const config = resolveConfig({ ...policy(["!hide"]),
      moderation: { moderators: ["did:plc:mod"], reports: false },
      labels: { sources: [{ did: src, endpoint: "https://labels.example", subjects: "known", scope: "accounts", backfill: false }] },
    });
    const { db } = await setup(config);
    expect(await labelsBackfillDatabase({ db, config, cycleTimeoutMs: 10 })).toEqual({ cycles: 0, ran: false });
    expect(LabelSocket.instances).toHaveLength(0);
    expect(await db.prepare("SELECT completed FROM label_backfill_queue").first()).toEqual({ completed: 0 });
    const mixed = resolveConfig({ ...config, labels: { sources: [...config.labels!.sources,
      { did: "did:plc:historic", endpoint: "https://history.example" }] } });
    vi.stubGlobal("WebSocket", class extends LabelSocket {
      constructor(url: string) {
        super(url);
        void db.prepare("UPDATE labeler_cursors SET cursor = cursor + 1 WHERE did = ?").bind(src).run().then(() => this.close());
      }
    });
    const result = await labelsBackfillDatabase({ db, config: mixed, cycleTimeoutMs: 1000,
      onCycle: ({ cycle }) => { if (cycle > 3) throw new Error("busy stream stalled backfill"); } });
    expect(result).toEqual({ cycles: 2, ran: true });
    expect(await cursor(db)).toBe(12);
    expect(LabelSocket.instances.map((ws) => new URL(ws.url).hostname)).toEqual(["history.example", "history.example"]);
  });

  it("anchors before CLI checks, applies intervening retractions and resumes without another lookup", async () => {
    const config = policy(["!hide"]);
    Object.assign(config.labels!.sources[0]!, { subjects: "known", scope: "accounts", backfill: false });
    const { db } = await setup(config);
    await db.prepare("DELETE FROM labeler_cursors").run();
    // Even a previous quiet live attempt must not trigger a replay from zero.
    await db.prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, ?)")
      .bind(`labeler_live_since:${src}`, String(Date.now())).run();
    vi.stubGlobal("WebSocket", class extends LabelSocket {
      constructor(url: string) {
        super(url);
        queueMicrotask(() => {
          if (!new URL(url).searchParams.has("cursor")) this.frame({ seq: 100, labels: [] });
          else this.frame({ seq: 101, labels: [{ ...label, neg: true, cts: "2026-01-01T00:00:00.001Z" }] });
          this.close();
        });
      }
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      expect(await cursor(db)).toBe(100);
      expect(new URL(String(input)).searchParams.getAll("uriPatterns")).toEqual([did]);
      return Response.json({ labels: [label] });
    });
    for (let i = 0; i < 2; i++) {
      const result = await labelsBackfillDatabase({ db, config, accounts: true });
      expect(result.accounts).toEqual([{ source: src, checked: 1, hidden: 0, pending: 0, failed: 0, seeded: true, stream: true, complete: true }]);
      expect(result.ran).toBe(false);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(LabelSocket.instances.map(ws => new URL(ws.url).searchParams.get("cursor"))).toEqual([null, "100", "101"]);
    expect(await cursor(db)).toBe(101);
  });

  it.each(["quiet", "error", "outdated"])("does not certify a %s CLI anchor or consume cron's quiet replay", async probe => {
    const config = policy(["!hide"]);
    Object.assign(config.labels!.sources[0]!, { subjects: "known", scope: "accounts", backfill: false });
    const { db } = await setup(config);
    await db.prepare("DELETE FROM labeler_cursors").run();
    vi.stubGlobal("WebSocket", class extends LabelSocket {
      constructor(url: string) {
        super(url);
        queueMicrotask(() => {
          if (LabelSocket.instances.length === 1 && probe === "error") this.dispatchEvent(new Event("error"));
          if (LabelSocket.instances.length === 1 && probe === "outdated") this.frame({ name: "OutdatedCursor" }, "#info");
          if (new URL(url).searchParams.get("cursor") === "0") this.frame({ seq: 50, labels: [] });
          this.close();
        });
      }
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ labels: [] }));
    expect((await labelsBackfillDatabase({ db, config, accounts: true })).accounts?.[0])
      .toMatchObject({ checked: 0, pending: 1, stream: false, complete: false });
    expect(fetch).not.toHaveBeenCalled();
    await runLabelIngestCycle(db, config, 1000);
    await runLabelIngestCycle(db, config, 1000);
    expect(LabelSocket.instances.map(ws => new URL(ws.url).searchParams.get("cursor"))).toEqual([null, null, "0"]);
    expect(await cursor(db)).toBe(50);
    expect((await labelsBackfillDatabase({ db, config, accounts: true })).accounts?.[0]?.complete).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops a failing source without starving another labeler's seed or lookups", async () => {
    const config = policy(["!hide"]);
    const other = "did:plc:healthy";
    const source = config.labels!.sources[0]!;
    Object.assign(source, { subjects: "known", scope: "accounts", backfill: false });
    config.labels!.sources.push({ ...source, did: other });
    const { db } = await setup(config);
    await db.prepare("INSERT INTO labeler_cursors (did, cursor) VALUES (?, 9)").bind(other).run();
    for (let n = 0; n < 12; n++) await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 0)")
      .bind(`did:plc:known${n}`).run();
    vi.stubGlobal("WebSocket", class extends LabelSocket {
      constructor(url: string) { super(url); this.close(); }
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => Response.json({ labels: [] }, {
      status: new URL(String(input)).searchParams.get("sources") === src ? 503 : 200,
    }));
    const result = await labelsBackfillDatabase({ db, config, accounts: true });
    expect(result.accounts?.[0]?.complete).toBe(false);
    // The second worker may already have started one more lookup.
    expect([8, 9]).toContain(result.accounts?.[0]?.failed);
    expect(result.accounts?.[1]).toMatchObject({ checked: 13, pending: 0, seeded: true, complete: true });
  });

  it("fails a rejected handoff and rechecks completed accounts after rejoining the tip", async () => {
    const config = policy(["!hide"]);
    Object.assign(config.labels!.sources[0]!, { subjects: "known", scope: "accounts", backfill: false });
    const { db } = await setup(config);
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ labels: [label] }))
      .mockImplementation(async () => Response.json({ labels: [{ ...label, neg: true }] }));
    vi.stubGlobal("WebSocket", class extends LabelSocket {
      constructor(url: string) {
        super(url);
        queueMicrotask(() => {
          const cursor = new URL(url).searchParams.get("cursor");
          if (cursor === "10") this.frame({ name: "OutdatedCursor" }, "#info");
          else if (!cursor) this.frame({ seq: 100, labels: [] });
          else this.frame({ seq: 101, labels: [label] }); // stale assertion tied with the retraction
          this.close();
        });
      }
    });
    const run = async () => (await labelsBackfillDatabase({ db, config, accounts: true })).accounts?.[0];
    expect(await run()).toMatchObject({ checked: 1, hidden: 1, complete: false, stream: false });
    expect(await cursor(db)).toBe(0);
    expect(await run()).toMatchObject({ checked: 1, hidden: 0, complete: true, stream: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await cursor(db)).toBe(101);
  });

  it("limits continuously moving historical streams", async () => {
    const { db, config } = await setup();
    vi.stubGlobal("WebSocket", class extends LabelSocket {
      constructor(url: string) {
        super(url);
        queueMicrotask(() => { this.frame({ seq: 10 + LabelSocket.instances.length, labels: [] }); this.close(); });
      }
    });
    expect(await labelsBackfillDatabase({ db, config, cycleTimeoutMs: 1000 }))
      .toEqual({ cycles: 10, ran: true, limited: true });
  });

  it.each(["failed", "interrupted", "outdated"])("rejoins live after a %s start and rechecks known authors", async (failure) => {
    const config = policy(["!hide"]);
    Object.assign(config.labels!.sources[0]!, { subjects: "known", scope: "accounts", backfill: false });
    const { db } = await setup(config);
    await db.prepare("UPDATE label_backfill_queue SET completed = 1").run();
    if (failure !== "outdated") await db.prepare("UPDATE labeler_cursors SET cursor = 0").run();
    if (failure === "interrupted") {
      await db.prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, 'connecting')").bind(`labeler_live_since:${src}`).run();
    } else {
      const first = runLabelIngestCycle(db, config, 1000);
      const ws = await socket();
      if (failure === "failed") ws.dispatchEvent(new Event("error"));
      else ws.frame({ name: "OutdatedCursor" }, "#info");
      await first;
      expect(await cursor(db)).toBe(0);
    }
    LabelSocket.instances = [];
    const retry = runLabelIngestCycle(db, config, 1000);
    const live = await socket();
    expect(new URL(live.url).searchParams.has("cursor")).toBe(false);
    live.frame({ seq: 23, labels: [{ ...label, uri: makeEvent().uri }] });
    live.close();
    await retry;
    expect(await cursor(db)).toBe(23);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ labels: [label] }));
    await runLabelBackfillQueue(db, config);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await queryRecords(db, config, { collection: "event" })).records).toHaveLength(0);
  });

  it("retries live when the deadline expires before the socket opens", async () => {
    const config = policy(["!hide"]);
    config.labels!.sources[0]!.backfill = false;
    const { db } = await setup(config);
    await db.prepare("UPDATE labeler_cursors SET cursor = 0").run();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const first = runLabelIngestCycle(db, config, 1000);
    const connecting = await socket();
    Object.defineProperty(connecting, "readyState", { get: () => connecting.closed ? 3 : 0 });
    await vi.advanceTimersByTimeAsync(1000);
    await first;
    expect(connecting.closed).toBe(true);
    LabelSocket.instances = [];
    const retry = runLabelIngestCycle(db, config, 1000);
    const live = await socket();
    expect(new URL(live.url).searchParams.has("cursor")).toBe(false);
    live.close();
    await retry;
  });

  it("preserves a newer worker's replay cutoff when a stale socket reports OutdatedCursor", async () => {
    const config = policy(["!hide"]);
    config.labels!.sources[0]!.backfill = false;
    const { db } = await setup(config);
    const since = String(Date.now());
    const key = `labeler_live_since:${src}`;
    await db.prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, ?)").bind(key, since).run();
    const stale = runLabelIngestCycle(db, config, 5000);
    const lagging = await socket();
    const newer = runLabelIngestCycle(db, config, 5000);
    await vi.waitFor(() => expect(LabelSocket.instances).toHaveLength(2));
    const current = LabelSocket.instances[1]!;
    current.frame({ seq: 11, labels: [] });
    current.close();
    await newer;
    lagging.frame({ name: "OutdatedCursor" }, "#info");
    await stale;
    expect(await cursor(db)).toBe(11);
    expect(await db.prepare("SELECT value FROM _contrail_meta WHERE key = ?").bind(key).first()).toEqual({ value: since });
    LabelSocket.instances = [];
    const next = runLabelIngestCycle(db, config, 1000);
    const resumed = await socket();
    expect(new URL(resumed.url).searchParams.get("cursor")).toBe("11");
    resumed.frame({ seq: 12, labels: [{ ...label, cts: new Date(Number(since) - 3_600_000).toISOString() }] });
    resumed.close();
    await next;
    expect(await cursor(db)).toBe(12);
    expect(await db.prepare("SELECT uri FROM labels").first()).toBeNull();
  });

  it("does not keep replaying zero when a quiet replay is rejected", async () => {
    const config = policy(["!hide"]);
    config.labels!.sources[0]!.backfill = false;
    const { db } = await setup(config);
    await db.prepare("UPDATE labeler_cursors SET cursor = 0").run();
    for (const expected of [null, "0", null, null]) {
      LabelSocket.instances = [];
      const work = runLabelIngestCycle(db, config, 1000);
      const ws = await socket();
      expect(new URL(ws.url).searchParams.get("cursor")).toBe(expected);
      if (expected === "0") ws.frame({ name: "OutdatedCursor" }, "#info");
      ws.close();
      await work;
    }
  });

  it("advances record-only frames without lookups and enforces known authors without identities", async () => {
    const config = policy(["!takedown", "!warn"]);
    Object.assign(config.labels!.sources[0]!, { subjects: "known", scope: "accounts", backfill: false });
    const { db } = await setup(config);
    expect(await db.prepare("SELECT did FROM identities").first()).toBeNull();
    const record = { ...label, uri: makeEvent().uri, val: "!takedown" };
    const account = { ...record, uri: did, cts: new Date().toISOString() };
    const cycle = async (seq: number, labels: object[]) => {
      LabelSocket.instances = [];
      const work = runLabelIngestCycle(db, config, 1_000);
      const ws = await socket();
      ws.frame({ seq, labels });
      ws.close();
      await work;
      expect(await cursor(db)).toBe(seq);
    };
    const prepare = vi.spyOn(db, "prepare");
    await cycle(11, [{ ...record, cts: account.cts, neg: true }]);
    expect(prepare.mock.calls.map(([sql]) => sql).join(" ")).not.toMatch(/FROM (identities|records_event|labels)\b/i);
    await cycle(12, [account, { ...account, uri: "did:plc:unknown" }, { ...account, uri: record.uri }]);
    expect((await db.prepare("SELECT uri FROM labels").all()).results).toEqual([{ uri: did }]);
    expect((await queryRecords(db, config, { collection: "event" })).records).toHaveLength(0);
    await cycle(13, [
      { ...account, neg: true, cts: new Date(Date.now() + 1000).toISOString() },
      { ...account, val: "!warn" },
    ]);
    expect((await queryRecords(db, config, { collection: "event" })).records).toHaveLength(1);
    expect((await hydrateLabels(db, [did], [src]))[did]?.map((l) => l.val)).toEqual(["!warn"]);
    await ingestRecords(db, [makeEvent({ operation: "delete", time_us: Date.now() * 1000 + 1 })], config);
    expect(await db.prepare("SELECT did FROM records_event").first()).toBeNull();
    await cycle(14, [{ ...account, val: "!warn", neg: true, cts: new Date(Date.now() + 2000).toISOString() }]);
    expect(await hydrateLabels(db, [did], [src])).toEqual({});
  });

  it("pumps every external source each cycle and resumes cursor-only checkpoints", async () => {
    const { db, config: initial } = await setup();
    const second = "did:plc:second";
    const config = resolveConfig({
      ...initial,
      moderation: { moderators: ["did:plc:moderator"], reports: false },
      labels: { sources: [
        ...initial.labels!.sources,
        { did: second, endpoint: "https://second.example", enforce: true },
      ] },
    });
    await initSchema(db, config);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

    for (let cycle = 0; cycle < 2; cycle++) {
      const work = runLabelIngestCycle(db, config, 25_000);
      await vi.waitFor(() => expect(LabelSocket.instances).toHaveLength((cycle + 1) * 2));
      const sockets = LabelSocket.instances.slice(cycle * 2);
      expect(sockets.map((ws) => new URL(ws.url).hostname)).toEqual(["labels.example", "second.example"]);
      if (cycle) {
        expect(sockets.map((ws) => new URL(ws.url).searchParams.get("cursor"))).toEqual(["11", "11"]);
      }
      sockets.forEach((ws, index) => ws.frame({
        seq: 11 + cycle,
        labels: [{ ...label, src: index ? second : src }],
      }));
      // Neither server closes after catching up; both must get the deadline.
      await vi.advanceTimersByTimeAsync(25_000);
      await work;
      expect(sockets.every((ws) => ws.closed)).toBe(true);
    }

    expect(await cursor(db)).toBe(12);
    expect(Number((await db.prepare("SELECT cursor FROM labeler_cursors WHERE did = ?").bind(second).first<any>())?.cursor)).toBe(12);
    expect((await db.prepare("SELECT DISTINCT src FROM labels ORDER BY src").all()).results)
      .toEqual([{ src }, { src: second }]);
    expect((await queryRecords(db, config, { collection: "event" })).records).toEqual([]);
  });

  it("does not let one failed source prevent another from ingesting", async () => {
    const { db, config: initial } = await setup();
    const config = resolveConfig({ ...initial, labels: { sources: [
      ...initial.labels!.sources,
      { did: "did:plc:second", endpoint: "https://second.example", enforce: true },
    ] } });
    await initSchema(db, config);
    const work = runLabelIngestCycle(db, config, 1_000);
    await vi.waitFor(() => expect(LabelSocket.instances).toHaveLength(2));
    LabelSocket.instances[0]!.dispatchEvent(new Event("error"));
    const ws = LabelSocket.instances[1]!;
    ws.frame({ seq: 11, labels: [{ ...label, src: "did:plc:second" }] });
    ws.close();
    await work;
    expect((await queryRecords(db, config, { collection: "event" })).records).toEqual([]);
    expect(await cursor(db)).toBe(10);
  });

  it("does not skip a quiet backfill:false labeler's labels issued between cycles", async () => {
    LabelSocket.instances = [];
    vi.stubGlobal("WebSocket", LabelSocket);
    const db = createTestDb();
    const config = resolveConfig({
      ...policy(["!hide"]),
      labels: { sources: [{ did: src, endpoint: "https://labels.example", enforce: true, backfill: false }] },
    });
    await initSchema(db, config);
    await ingestRecords(db, [makeEvent()], config);

    // First cycle follows from now and sees no frame, so no cursor exists.
    let work = runLabelIngestCycle(db, config, 1_000);
    let ws = await socket();
    expect(new URL(ws.url).searchParams.has("cursor")).toBe(false);
    ws.close();
    await work;
    const startedAt = Date.now();

    // Next cycle replays, dropping history from before the first connection.
    LabelSocket.instances = [];
    work = runLabelIngestCycle(db, config, 1_000);
    ws = await socket();
    expect(new URL(ws.url).searchParams.get("cursor")).toBe("0");
    const old = new Date(startedAt - 60 * 60_000).toISOString();
    ws.frame({ seq: 1, labels: [{ ...label, uri: "did:plc:old", cts: old }] });
    ws.close();
    await work;
    expect(await cursor(db)).toBe(1);
    expect((await db.prepare("SELECT * FROM labels").all()).results).toEqual([]);

    // Replay may span multiple cycles. A nonzero cursor does not mean it has
    // caught up: old hides must still be dropped after reconnecting.
    LabelSocket.instances = [];
    work = runLabelIngestCycle(db, config, 1_000);
    ws = await socket();
    expect(new URL(ws.url).searchParams.get("cursor")).toBe("1");
    ws.frame({ seq: 2, labels: [{ ...label, cts: old }] });
    ws.close();
    await work;
    expect(await cursor(db)).toBe(2);
    expect((await db.prepare("SELECT * FROM labels").all()).results).toEqual([]);
    expect((await queryRecords(db, config, { collection: "event" })).records).toHaveLength(1);

    // A later cycle still admits labels issued after the first connection.
    LabelSocket.instances = [];
    work = runLabelIngestCycle(db, config, 1_000);
    ws = await socket();
    expect(new URL(ws.url).searchParams.get("cursor")).toBe("2");
    ws.frame({ seq: 3, labels: [{ ...label, cts: new Date(startedAt + 1_000).toISOString() }] });
    ws.close();
    await work;
    expect(await cursor(db)).toBe(3);
    expect((await db.prepare("SELECT uri FROM labels").all()).results).toEqual([{ uri: did }]);
    expect((await queryRecords(db, config, { collection: "event" })).records).toEqual([]);
  });

  it("resumes an existing backfill:false cursor without inventing a live cutoff", async () => {
    const { db, config: initial } = await setup();
    const config = resolveConfig({ ...initial, labels: { sources: [
      { ...initial.labels!.sources[0]!, backfill: false },
    ] } });
    const work = runLabelIngestCycle(db, config, 1_000);
    const ws = await socket();
    expect(new URL(ws.url).searchParams.get("cursor")).toBe("10");
    ws.frame({ seq: 11, labels: [label] });
    ws.close();
    await work;
    expect(await cursor(db)).toBe(11);
    expect((await queryRecords(db, config, { collection: "event" })).records).toEqual([]);
    expect(await db.prepare("SELECT 1 FROM _contrail_meta WHERE key = ?")
      .bind(`labeler_live_since:${src}`).first()).toBeNull();
  });

  it("ignores a saved live cutoff when historical backfill is enabled", async () => {
    const { db, config } = await setup();
    await db.prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, ?)")
      .bind(`labeler_live_since:${src}`, String(Date.now())).run();
    const work = runLabelIngestCycle(db, config, 1_000);
    const ws = await socket();
    expect(new URL(ws.url).searchParams.get("cursor")).toBe("10");
    ws.frame({ seq: 11, labels: [label] });
    ws.close();
    await work;
    expect(await cursor(db)).toBe(11);
    expect((await queryRecords(db, config, { collection: "event" })).records).toEqual([]);
  });

  it("commits labels, visibility and the source cursor", async () => {
    const { db, config } = await setup();
    const work = runLabelIngestCycle(db, config, 1_000);
    const ws = await socket();
    ws.frame({ seq: 11, labels: [label] });
    ws.close();
    await work;
    expect(await cursor(db)).toBe(11);
    expect((await queryRecords(db, config, { collection: "event" })).records).toEqual([]);
  });

  it("checkpoints filter-only frames", async () => {
    const { db, config } = await setup();
    const work = runLabelIngestCycle(db, config, 1_000);
    const ws = await socket();
    ws.frame({ seq: 11, labels: [{ ...label, val: "spam" }] });
    ws.close();
    await work;
    expect(await cursor(db)).toBe(11);
    expect((await db.prepare("SELECT * FROM labels").all()).results).toEqual([]);
  });

  it("resets the current cursor without a close-time flush restoring the old sequence", async () => {
    const { db, config } = await setup();
    const work = runLabelIngestCycle(db, config, 1_000);
    const ws = await socket();
    ws.frame({ seq: 11, labels: [label] });
    ws.frame({ name: "OutdatedCursor" }, "#info");
    await work;
    expect(await cursor(db)).toBe(0);
    expect((await queryRecords(db, config, { collection: "event" })).records).toEqual([]);
  });
});
