/**
 * Portable recovery position: the real `witnessedAt` of the last fully
 * accounted event, saved in the same statement as the seq cursor.
 *
 * Frames go through the installed `@bsky/jetstream` client. Only its socket is
 * replaced, so these tests also pin what the client does to a frame.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const wire = vi.hoisted(() => ({
  frames: [] as unknown[],
  urls: [] as string[],
  /** Keep the connection open after the last frame, as a live service does. */
  hold: false,
}));

vi.mock("@bsky/jetstream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@bsky/jetstream")>()),
  websocketTransport: () => ({
    async *stream(getUrl: () => string, signal: AbortSignal) {
      wire.urls.push(getUrl());
      for (const frame of wire.frames) yield JSON.stringify(frame);
      if (wire.hold && !signal.aborted) {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      }
    },
  }),
}));
vi.mock("../src/core/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/identity")>()),
  refreshStaleIdentities: vi.fn().mockResolvedValue(undefined),
}));

import { Jetstream, websocketTransport } from "@bsky/jetstream";
import { create as createTid } from "@atcute/tid";
import {
  JetstreamLiveSubscription,
  jetstreamDatetimeToMicroseconds,
} from "../src/core/jetstream-live";
import {
  getLastCursor,
  initSchema,
  resolveConfig,
  runIngestCycle,
  runPersistent,
  type Database,
} from "../src/index";
import { createTestDb } from "./helpers";

const NSID = "network.bsky.jetstream.subscribeEvents";
const EVENT = "com.example.event";
const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const quiet = { log() {}, warn() {}, error() {} };
const CONFIG = resolveConfig({
  namespace: "com.example",
  profiles: [],
  constellation: false,
  jetstreams: ["https://one.example"],
  orderedSource: { source: "jetstream", epoch: "e" },
  collections: { event: { collection: EVENT } },
  logger: quiet,
});

const BASE_US = 1_788_008_906_865_272;
const iso = (us: number) =>
  `${new Date(Math.floor(us / 1000)).toISOString().slice(0, -1)}${String(us % 1000).padStart(3, "0")}Z`;

function envelope(kind: string, seq: number, witnessedUs: number | null, body: object, displayUs = witnessedUs ?? BASE_US) {
  return {
    $type: "message",
    payload: {
      $type: `${NSID}#${kind}`,
      seq,
      did: DID,
      time: iso(displayUs),
      ...(witnessedUs === null ? {} : { witnessedAt: iso(witnessedUs) }),
      ...body,
    },
  };
}
const commit = (seq: number, witnessedUs: number | null, extra: { displayUs?: number; lagUs?: number; record?: object } = {}) =>
  envelope(
    "commit",
    seq,
    witnessedUs,
    {
      rev: createTid((witnessedUs ?? BASE_US) - (extra.lagUs ?? 0), 0),
      operation: "create",
      collection: EVENT,
      rkey: `r${seq}`,
      cid: `bafy${seq}`,
      record: { $type: EVENT, value: seq, ...extra.record },
    },
    extra.displayUs,
  );
const identity = (seq: number, witnessedUs: number) =>
  envelope("identity", seq, witnessedUs, { identity: { did: DID, handle: "a.test", time: iso(witnessedUs) } });

const position = (db: Database) =>
  db
    .prepare("SELECT time_us, witnessed_seq, witnessed_us, portable_us FROM cursor WHERE id = 1")
    .first<{ time_us: number; witnessed_seq: number | null; witnessed_us: number | null; portable_us: number | null }>();

beforeEach(() => {
  wire.frames = [];
  wire.urls = [];
  wire.hold = false;
  vi.stubGlobal("fetch", async () => new Response("Upgrade required", { status: 426 }));
});

describe("installed Jetstream client", () => {
  it("drops witnessedAt, and every frame at or below the resume seq", async () => {
    wire.frames = [commit(41, BASE_US), commit(42, BASE_US + 1), commit(43, BASE_US + 2)];
    const events: any[] = [];
    const client = new Jetstream("https://one.example");
    for await (const event of client.live({
      raw: true,
      cursor: { load: async () => 42, async save() {} },
      liveTransport: websocketTransport(),
    })) events.push(event);
    expect(events.map((event) => event.seq)).toEqual([43]);
    expect(events[0]).not.toHaveProperty("witnessedAt");
    expect(events[0].time).toBe(iso(BASE_US + 2));
  });
});

describe("witnessedAt capture", () => {
  const read = async (frames: unknown[], cursor = 1) => {
    wire.frames = frames;
    const events: any[] = [];
    for await (const event of new JetstreamLiveSubscription({ url: "https://one.example", cursor })) {
      events.push(event);
    }
    return events;
  };

  it("carries the wire value in microseconds for every kind, apart from the display time", async () => {
    const events = await read([
      commit(2, BASE_US, { displayUs: BASE_US - 86_400_000_000, record: { witnessedAt: iso(BASE_US + 9), createdAt: iso(BASE_US - 5) } }),
      identity(3, BASE_US + 7),
      envelope("account", 4, BASE_US + 11, { account: { did: DID, active: true, time: iso(BASE_US) } }),
    ]);
    expect(events.map((event) => event.witnessed_us)).toEqual([BASE_US, BASE_US + 7, BASE_US + 11]);
    expect(events[0].time_us).toBe(BASE_US - 86_400_000_000);
  });

  it("stays absent when the service does not send a usable value", async () => {
    const events = await read([
      commit(2, null),
      { ...commit(3, null), payload: { ...commit(3, null).payload, witnessedAt: "yesterday" } },
      { ...commit(4, null), payload: { ...commit(4, null).payload, witnessedAt: 12 } },
      // A clock far ahead of this host is not a position anyone could resume at.
      commit(5, Date.now() * 1000 + 86_400_000_000),
    ]);
    expect(events).toHaveLength(4);
    for (const event of events) expect(event).not.toHaveProperty("witnessed_us");
  });
});

describe.each(["scheduled", "persistent"] as const)("portable position, %s", (mode) => {
  async function ingest(db: Database, frames: unknown[]) {
    wire.frames = frames;
    if (mode === "scheduled") return runIngestCycle(db, CONFIG, { maxDrainMs: 2_000 });
    wire.hold = true;
    const stop = new AbortController();
    const live = runPersistent(db, CONFIG, { signal: stop.signal, flushIntervalMs: 5, logger: quiet });
    const last = (frames.at(-1) as any)?.payload.seq;
    await vi.waitFor(async () => expect(await getLastCursor(db)).toBe(last), { timeout: 3_000, interval: 5 });
    stop.abort();
    await live;
  }

  it("saves the witnessed time of the last accounted event with its seq", async () => {
    const db = createTestDb();
    await ingest(db, [commit(10, BASE_US), commit(11, BASE_US + 5, { displayUs: BASE_US - 1_000 })]);
    expect(await position(db)).toMatchObject({ time_us: 11, witnessed_seq: 11, witnessed_us: BASE_US + 5 });
  });

  it("advances over events that store nothing", async () => {
    const db = createTestDb();
    await ingest(db, [identity(10, BASE_US), identity(11, BASE_US + 9)]);
    expect(await position(db)).toMatchObject({ time_us: 11, witnessed_seq: 11, witnessed_us: BASE_US + 9 });
  });

  it("keeps the last real position when the service stops sending one", async () => {
    const db = createTestDb();
    await ingest(db, [commit(10, BASE_US)]);
    await ingest(db, [commit(11, null)]);
    // No invented value, and no claim that seq 11 was witnessed at that time.
    expect(await position(db)).toMatchObject({ time_us: 11, witnessed_seq: 10, witnessed_us: BASE_US });
  });

  it("moves the portable position back by how far the service is behind", async () => {
    const db = createTestDb();
    const lag = 1_800_000_000;
    await ingest(db, [1, 2, 3].map((n) => commit(n + 9, BASE_US + n, { lagUs: lag })));
    // Witnessed half an hour late: a healthy service had these events back then.
    expect(await position(db)).toMatchObject({ witnessed_us: BASE_US + 3, portable_us: BASE_US + 2 - lag });
  });

  it("is never later than the newest events when the service falls further behind", async () => {
    const db = createTestDb();
    // One event a minute, each witnessed another minute later than the last.
    const minute = 60_000_000;
    await ingest(db, Array.from({ length: 40 }, (_, n) =>
      commit(n + 10, BASE_US - 80 * minute + 2 * n * minute, { lagUs: n * minute })));
    const saved = (await position(db))!;
    const newestUpstream = BASE_US - 80 * minute + 39 * minute;
    expect(saved.portable_us).toBeLessThanOrEqual(newestUpstream);
    expect(saved.portable_us).toBeGreaterThan(newestUpstream - 10 * minute);
  });

  it("does not move when the checkpoint transaction fails", async () => {
    const db = createTestDb();
    await ingest(db, [commit(10, BASE_US)]);
    const batch = db.batch.bind(db);
    let failures = 0;
    db.batch = async (statements) => {
      if (failures++ < 1) {
        const during = await position(db);
        expect(during).toMatchObject({ time_us: 10, witnessed_us: BASE_US });
        throw new Error("injected");
      }
      return batch(statements);
    };
    const next = ingest(db, [commit(11, BASE_US + 3)]);
    if (mode === "scheduled") {
      await expect(next).rejects.toThrow("injected");
      expect(await position(db)).toMatchObject({ time_us: 10, witnessed_seq: 10, witnessed_us: BASE_US });
    } else {
      await next;
      expect(await position(db)).toMatchObject({ time_us: 11, witnessed_seq: 11, witnessed_us: BASE_US + 3 });
    }
  });
});

describe("existing databases", () => {
  it("adds the columns, keeps the cursor and fills them on the next checkpoint", async () => {
    const db = createTestDb();
    await initSchema(db, CONFIG);
    // The table as every release up to 0.42 created it.
    await db.batch([
      db.prepare("DROP TABLE cursor"),
      db.prepare("CREATE TABLE cursor (id INTEGER PRIMARY KEY CHECK (id = 1), time_us BIGINT NOT NULL)"),
      db.prepare("INSERT INTO cursor (id, time_us) VALUES (1, 77)"),
      db.prepare("INSERT INTO _contrail_meta (key, value) VALUES ('jetstream_v2_service', 'https://one.example')"),
      db.prepare("UPDATE _contrail_meta SET value = 'older' WHERE key = 'schema_fingerprint'"),
    ]);
    await initSchema(db, CONFIG);
    expect(await position(db)).toEqual({ time_us: 77, witnessed_seq: null, witnessed_us: null, portable_us: null });

    wire.frames = [commit(77, BASE_US), commit(78, BASE_US + 1)];
    await runIngestCycle(db, CONFIG, { maxDrainMs: 2_000 });
    expect(new URL(wire.urls.at(-1)!).searchParams.get("cursor")).toBe("77");
    expect(await position(db)).toMatchObject({ time_us: 78, witnessed_seq: 78, witnessed_us: BASE_US + 1 });
  });

  it("survives a writer from before the columns existed", async () => {
    const db = createTestDb();
    wire.frames = [commit(10, BASE_US)];
    await runIngestCycle(db, CONFIG, { maxDrainMs: 2_000 });
    // 0.42's statement: it moves the seq and does not know the new columns.
    await db
      .prepare("INSERT INTO cursor (id, time_us) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET time_us = excluded.time_us")
      .bind(20)
      .run();
    // The position is then older than the seq, which only means more replay.
    expect(await position(db)).toMatchObject({ time_us: 20, witnessed_us: BASE_US, witnessed_seq: 10 });
  });
});

it("test fixtures use real microsecond values", () => {
  expect(jetstreamDatetimeToMicroseconds(iso(BASE_US))).toBe(BASE_US);
});
