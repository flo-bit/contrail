import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Jetstream, websocketTransport } from "@bsky/jetstream";
import { isIdleTimeout } from "../src/core/failover";
import { beforeEach, describe, expect, it } from "vitest";
import {
  assertServingSourceCompatibility,
  compareRecordVersions,
  getLastCursor,
  getServingSourcePosition,
  resolveConfig,
  type Database,
} from "../src/index";
import {
  assertJetstreamServiceCompatibility,
  getLivePosition,
  isNamespaceReplacedError,
  type CursorFence,
} from "../src/core/db";
import { accountTimeUs, jetstreamCheckpointStatements } from "../src/core/live-ingest";
import { JetstreamLiveSubscription, JetstreamPositionError } from "../src/core/jetstream-live";
import { createTestDbWithSchema } from "./helpers";

const EAST = "https://east.test";
const WEST = "https://west.test";
const SOURCE = { source: "jetstream", epoch: "e" };
const CONFIG = resolveConfig({
  namespace: "com.example",
  orderedSource: SOURCE,
  collections: { event: { collection: "com.example.event" } },
});
let db: Database;
const save = (cursor: number, fence: CursorFence) =>
  db.batch([
    db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 0) ON CONFLICT(did) DO NOTHING").bind(`did:plc:${cursor}`),
    ...jetstreamCheckpointStatements(db, CONFIG, cursor, { witnessedSeq: cursor, witnessedUs: 1.7e15 + cursor, portableUs: 1.7e15 }, fence),
  ]);
const stored = async (cursor: number) =>
  Boolean(await db.prepare("SELECT 1 AS n FROM identities WHERE did = ?").bind(`did:plc:${cursor}`).first());
const takeover = (namespace: string, service = WEST): CursorFence => ({
  namespace,
  replaces: { namespace: null, cursor: 500, service },
});

beforeEach(async () => {
  db = await createTestDbWithSchema();
  await assertJetstreamServiceCompatibility(db, [EAST, WEST]);
  await save(500, { namespace: null });
});

describe("seq namespaces", () => {
  it("moves seq, service and served epoch in one transaction, also to a lower seq", async () => {
    await save(7, takeover("n1"));
    expect(await getLivePosition(db, [EAST, WEST])).toMatchObject({ cursor: 7, service: WEST, namespace: "n1", witnessedSeq: 7 });
    expect(await getServingSourcePosition(db)).toMatchObject({ position: { epoch: "e~n1", cursor: "7" } });
    await assertServingSourceCompatibility(db, SOURCE);
    await expect(assertServingSourceCompatibility(db, { ...SOURCE, epoch: "other" })).rejects.toThrow("does not match");
  });

  it.each([1, 501, 900])("rolls back a writer of the old namespace at seq %s, data included", async (cursor) => {
    await save(7, takeover("n1"));
    const error = await save(cursor, { namespace: null }).catch((value) => value);
    expect(isNamespaceReplacedError(error)).toBe(true);
    expect(await stored(cursor)).toBe(false);
    expect(await getLastCursor(db)).toBe(7);
  });

  it("lets one of two takeovers win", async () => {
    await save(7, takeover("n1"));
    const error = await save(9_000, takeover("n2", EAST)).catch((value) => value);
    expect(isNamespaceReplacedError(error)).toBe(true);
    expect(await getLivePosition(db, [EAST, WEST])).toMatchObject({ cursor: 7, service: WEST, namespace: "n1" });
  });

  it("refuses a takeover decided from a position that moved on", async () => {
    await save(501, { namespace: null });
    expect(isNamespaceReplacedError(await save(7, takeover("n1")).catch((value) => value))).toBe(true);
    expect(await getLivePosition(db, [EAST, WEST])).toMatchObject({ cursor: 501, service: EAST, namespace: null });
  });

  it("accepts the same takeover again after an ambiguous commit, and stays monotonic", async () => {
    await save(7, takeover("n1"));
    await save(9, takeover("n1"));
    await save(8, { namespace: "n1" });
    expect(await getLastCursor(db)).toBe(9);
  });

  it("does not take other errors for a lost namespace", () => {
    expect(isNamespaceReplacedError(new Error("NOT NULL constraint failed: records_event.did"))).toBe(false);
    expect(isNamespaceReplacedError(null)).toBe(false);
  });

  it("can be handed to a release without namespaces through the configuration", async () => {
    await save(7, takeover("n1"));
    // What such a release checks: its one service and its epoch are the durable ones.
    const pinned = { ...SOURCE, epoch: "e~n1" };
    await assertServingSourceCompatibility(db, pinned);
    await db.batch(jetstreamCheckpointStatements(db, { ...CONFIG, orderedSource: pinned }, 8, null, { namespace: "n1" }));
    expect(await getServingSourcePosition(db)).toMatchObject({ position: { epoch: "e~n1", cursor: "8" } });
  });
});

it("orders the same commit seen on two services as equal", () => {
  const seen = (time: number, epoch: string, extra = {}) => ({
    uri: "at://a/b/c", did: "a", collection: "b", rkey: "c", operation: "update" as const, cid: "x",
    source_id: "jetstream", source_epoch: epoch, source_revision: "3a", source_time_us: time,
    source_cursor: "1", indexed_at: 0, ...extra,
  });
  expect(compareRecordVersions(seen(9, "e~n1"), seen(5, "e"))).toBe(0);
  expect(compareRecordVersions(seen(9, "e~n1", { source_revision: "3b" }), seen(5, "e"))).toBe(1);
  // A local policy retraction of the same commit is a different decision.
  expect(compareRecordVersions(seen(5, "e", { operation: "delete" }), seen(5, "e"))).toBe(1);
});

it("recognizes the installed client's idle timeout on a real socket", async () => {
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.on("error", () => {});
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const events = new Jetstream(`http://127.0.0.1:${(server.address() as AddressInfo).port}`).live({
      raw: true,
      liveTransport: websocketTransport({ shouldReconnect: false, idleTimeoutMs: 50 }),
    });
    const error = await events[Symbol.asyncIterator]().next().catch((value: unknown) => value);
    expect(isIdleTimeout(error)).toBe(true);
    expect(isIdleTimeout(new Error("connection refused"))).toBe(false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

describe("account time across services", () => {
  const T = 1_788_000_000_000_000;
  const seen = (originUs: number, clockUs: number) =>
    accountTimeUs({
      kind: "account", did: "did:plc:a", seq: 1, time_us: originUs + clockUs,
      account: { did: "did:plc:a", active: true, time: new Date(originUs / 1000).toISOString() },
    });

  it("is the same on every service, so a later event wins under a slower clock", () => {
    expect(seen(T, 20_000_000)).toBe(seen(T, -25_000_000));
    expect(seen(T + 5_000_000, -25_000_000)).toBeGreaterThan(seen(T, 1_000_000));
  });

  it("does not believe an origin far ahead of the service", () => {
    expect(seen(T, -3_600_000_000)).toBe(T - 3_600_000_000);
  });
});

describe("start of a verified connection", () => {
  const W = 1_788_000_000_000_000;
  const at = (us: number) => `${new Date(us / 1000).toISOString().slice(0, -1)}000Z`;
  const read = async (verify: any, cursor: number, seq: number, witnessedUs: number | null) => {
    const subscription = new JetstreamLiveSubscription({
      url: "https://one.test", cursor, verify,
      fetchImpl: (async () => new Response("", { status: 426 })) as typeof fetch,
      liveTransport: {
        async *stream() {
          yield JSON.stringify({ $type: "message", payload: {
            $type: "network.bsky.jetstream.subscribeEvents#identity", seq, did: "did:plc:a", time: at(W),
            ...(witnessedUs === null ? {} : { witnessedAt: at(witnessedUs) }), identity: { did: "did:plc:a" },
          } });
        },
      },
    });
    for await (const _ of subscription);
  };
  const expected = { seq: 9, witnessedUs: W };

  it("accepts the event it left at, and a time start at or after the cursor", async () => {
    await read(expected, 9, 9, W);
    await read("timestamp", W, 4, W);
  });

  it.each<[string, any, number, number, number | null]>([
    ["another seq", expected, 9, 10, W],
    ["the same seq for another event", expected, 9, 9, W + 1000],
    ["the same seq without a time", expected, 9, 9, null],
    ["an event from before the time asked for", "timestamp", W, 4, W - 60_000_000],
    ["no witnessed time", "timestamp", W, 4, null],
  ])("refuses %s", async (_name, verify, cursor, seq, witnessedUs) => {
    await expect(read(verify, cursor, seq, witnessedUs)).rejects.toBeInstanceOf(JetstreamPositionError);
  });
});
