import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = vi.hoisted(() => ({ events: [] as Array<Record<string, unknown>> }));

vi.mock("../src/core/jetstream-live", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/jetstream-live")>();
  class MockJetstreamSubscription {
    cursor: number | null = 0;
    async *[Symbol.asyncIterator]() {
      for (const event of source.events) {
        this.cursor = event.seq as number;
        yield event;
      }
    }
  }
  return { ...actual, JetstreamLiveSubscription: MockJetstreamSubscription };
});

vi.mock("../src/core/identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/identity")>();
  return { ...actual, refreshStaleIdentities: vi.fn().mockResolvedValue(undefined) };
});

import {
  backfillPending,
  backfillUser,
  createApp,
  getIngestDiagnostics,
  ingestRecords,
  initSchema,
  processNotifyUris,
  resolveConfig,
  retryPendingBackfills,
  runIngestCycle,
  runPersistent,
  type ContrailConfig,
  type Database,
} from "../src/index";
import { loadAlluviumExport } from "../src/adapters/alluvium";
import { __resetPdsCachesForTests } from "../src/core/client";
import { loadKnownActorDids } from "../src/core/db/records";
import { createTestDb, makeEvent } from "./helpers";

const EVENT = "community.lexicon.calendar.event";
const GOOD = "did:plc:good";
const BULK = "did:plc:bulk";
const BRIDGED = "did:plc:bridged";
const SEEDED = "did:plc:seededbridge";
const GONE = "did:plc:gone";
const BRIDGY = "https://atproto.brid.gy";
const HOSTS: Record<string, string> = {
  [GOOD]: "https://pds.good.test",
  [BRIDGED]: BRIDGY,
  [SEEDED]: BRIDGY,
  [BULK]: "https://pds.good.test",
};

function config(excludeRepos: ContrailConfig["excludeRepos"] = { dids: [BULK, SEEDED], pds: [BRIDGY] }) {
  return resolveConfig({
    namespace: "com.example", profiles: [], constellation: false, notify: true,
    relays: ["https://relay.test"],
    excludeRepos,
    collections: {
      event: { collection: EVENT },
      follow: { collection: "app.bsky.graph.follow", discover: false },
    },
  });
}

function event(did: string, rkey = "one", operation: "create" | "update" | "delete" = "create") {
  return makeEvent({
    did, rkey, operation, uri: `at://${did}/${EVENT}/${rkey}`, collection: EVENT,
    record: operation === "delete" ? null : { $type: EVENT, name: rkey },
  });
}

/** Identity lookups answer from HOSTS; PDS record requests return one event. */
function network() {
  const lookups: string[] = [];
  const pdsRequests: URL[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "slingshot.microcosm.blue") {
      const did = url.searchParams.get("identifier")!;
      lookups.push(did);
      return HOSTS[did]
        ? Response.json({ did, handle: `${did.split(":").pop()}.test`, pds: HOSTS[did] })
        : new Response("not found", { status: 404 });
    }
    if (url.hostname === "plc.directory") return new Response("not found", { status: 404 });
    pdsRequests.push(url);
    const did = url.searchParams.get("repo")!;
    const record = { uri: `at://${did}/${EVENT}/one`, cid: "cid-one", value: { $type: EVENT, name: "one" } };
    return Response.json(url.pathname.endsWith("getRecord") ? record : { records: [record] });
  });
  return { lookups, pdsRequests };
}

async function setup(resolved = config()) {
  const db = createTestDb();
  await initSchema(db, resolved);
  return db;
}

/** Everything a rejected record could have left behind. */
async function stored(db: Database) {
  const dids = async (table: string) =>
    (await db.prepare(`SELECT DISTINCT did FROM ${table} ORDER BY did`).all<{ did: string }>())
      .results.map((row) => row.did);
  return {
    records: await dids("records_event"),
    versions: await dids("record_versions"),
    identities: await dids("identities"),
    backfills: await dids("backfills"),
  };
}

async function diagnostic(db: Database, category: string) {
  return (await getIngestDiagnostics(db)).find((row) => row.category === category)?.total;
}

beforeEach(() => { source.events = []; });
afterEach(() => { vi.restoreAllMocks(); __resetPdsCachesForTests(); });

describe("excludeRepos", () => {
  it.each([
    { dids: ["bulk.test"] }, { dids: "did:plc:bulk" }, { pds: ["https://"] }, { pds: [1] },
  ])("rejects an invalid exclusion: %j", (exclude) => {
    expect(() => config(exclude as ContrailConfig["excludeRepos"])).toThrow(/excludeRepos/);
  });

  it("creates the PDS cache only for a configuration with a PDS rule", async () => {
    const exists = async (db: Database) =>
      db.prepare("SELECT 1 FROM repo_hosts LIMIT 1").first().then(() => true, () => false);
    const byDid = config({ dids: [BULK] });
    const db = await setup(byDid);
    expect(await exists(db)).toBe(false);
    await initSchema(db, config());
    expect(await exists(db)).toBe(true);
    await initSchema(db, config());
  });

  it("drops a named repository's creates, updates and deletes without a lookup or a row", async () => {
    const resolved = config({ dids: [BULK] });
    const db = await setup(resolved);
    const { lookups } = network();
    const result = await ingestRecords(db, [
      event(GOOD), event(BULK), event(BULK, "two", "update"), event(BULK, "three", "delete"),
    ], resolved);
    expect(result.accepted.map((accepted) => accepted.did)).toEqual([GOOD]);
    expect(result.dropped.excludedRepository).toBe(3);
    expect(result.discoveredDids).toEqual([]);
    expect(await stored(db)).toEqual({ records: [GOOD], versions: [GOOD], identities: [], backfills: [] });
    expect(await diagnostic(db, "excluded_repository")).toBe(3);
    expect(lookups).toEqual([]);
  });

  it("resolves each author's PDS once, caches it durably, and never looks up a listed DID", async () => {
    const resolved = config();
    const db = await setup(resolved);
    const { lookups } = network();
    const batch = () => [event(GOOD), event(BRIDGED), event(BRIDGED, "two"), event(SEEDED), event(BULK)];
    const first = await ingestRecords(db, batch(), resolved, { knownDids: new Set() });
    expect(first.dropped.excludedRepository).toBe(4);
    expect(first.discoveredDids).toEqual([GOOD]);
    await ingestRecords(db, batch(), resolved);
    expect(lookups.sort()).toEqual([BRIDGED, GOOD].sort());
    // A new process has an empty memory cache and reads the saved decision.
    await ingestRecords(db, [event(BRIDGED, "three"), event(GOOD, "three")], config());
    expect(lookups).toHaveLength(2);
    expect(await stored(db)).toEqual({ records: [GOOD], versions: [GOOD], identities: [], backfills: [] });
    expect(await diagnostic(db, "excluded_repository")).toBe(9);
    expect(await loadKnownActorDids(db, resolved)).not.toContain(BRIDGED);
  });

  it("uses an already-resolved identity instead of a lookup", async () => {
    const resolved = config();
    const db = await setup(resolved);
    const { lookups } = network();
    await db.prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind(BRIDGED, "someone.brid.gy", `${BRIDGY}/`, Date.now()).run();
    const result = await ingestRecords(db, [event(BRIDGED)], resolved);
    expect(result.dropped.excludedRepository).toBe(1);
    expect(lookups).toEqual([]);
  });

  it("admits an author whose PDS cannot be resolved, and decides again on a later record", async () => {
    const resolved = config();
    const db = await setup(resolved);
    let outage = true;
    const lookups: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const did = url.searchParams.get("identifier") ?? url.pathname.slice(1);
      lookups.push(did);
      if (outage) throw new TypeError("network down");
      return Response.json({ did, handle: "someone.brid.gy", pds: BRIDGY });
    });
    const first = await ingestRecords(db, [event(GONE)], resolved);
    expect(first.accepted).toHaveLength(1);
    expect(first.dropped.excludedRepository).toBe(0);
    expect((await stored(db)).records).toEqual([GONE]);
    // The failure is not a decision: once the resolver answers (here in a new
    // process, past the per-process backoff), the next record is excluded.
    outage = false;
    const later = await ingestRecords(db, [event(GONE, "two")], config());
    expect(later.accepted).toEqual([]);
    expect(later.dropped.excludedRepository).toBe(1);
    expect(await diagnostic(db, "excluded_repository")).toBe(1);
    expect((await stored(db)).records).toEqual([GONE]);
  });

  it("stops looking up for the rest of a batch during a resolver outage", async () => {
    const resolved = config();
    const db = await setup(resolved);
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls++;
      throw new TypeError("network down");
    });
    const authors = Array.from({ length: 200 }, (_, index) => `did:plc:author${index}`);
    const result = await ingestRecords(db, authors.map((did) => event(did)), resolved);
    expect(result.accepted).toHaveLength(200);
    expect(calls).toBeLessThan(100);
  });

  it("looks up only authors with something to store, and leaves no filter tombstone for excluded ones", async () => {
    const filtered = (tombstones: boolean) => {
      const resolved = config();
      resolved.collections.event = {
        ...resolved.collections.event,
        recordFilter: (record) => record.name !== "rejected",
        recordFilterTombstones: tombstones,
      };
      return resolved;
    };
    const rejected = (did: string) => makeEvent({
      did, rkey: "rejected", uri: `at://${did}/${EVENT}/rejected`, collection: EVENT,
      record: { $type: EVENT, name: "rejected" },
    });
    const { lookups } = network();
    const quiet = filtered(false);
    const quietDb = await setup(quiet);
    await ingestRecords(quietDb, [rejected(GOOD), rejected(BRIDGED)], quiet);
    expect(lookups).toEqual([]);
    expect((await stored(quietDb)).versions).toEqual([]);

    const loud = filtered(true);
    const loudDb = await setup(loud);
    const result = await ingestRecords(loudDb, [rejected(GOOD), rejected(BRIDGED)], loud);
    expect(result.dropped).toMatchObject({ recordFilter: 2, excludedRepository: 0 });
    expect((await stored(loudDb)).versions).toEqual([GOOD]);
  });

  it("applies a changed list to new records only", async () => {
    const before = config({ dids: [SEEDED] });
    const db = await setup(before);
    await ingestRecords(db, [event(BULK)], before);
    const after = config({ dids: [SEEDED, BULK] });
    await initSchema(db, after);
    const result = await ingestRecords(db, [event(BULK, "two"), event(BULK, "one", "delete")], after);
    expect(result.dropped.excludedRepository).toBe(2);
    expect((await stored(db)).records).toEqual([BULK]);
    // Removing the exclusion admits new records; nothing is backfilled.
    await ingestRecords(db, [event(SEEDED)], config({ dids: [BULK] }));
    expect((await stored(db)).records).toEqual([BULK, SEEDED]);
  });

  it("live Jetstream ingest stores nothing for excluded repositories and reports the drops", async () => {
    const lines: string[] = [];
    const resolved = { ...config(), logger: { log: (...v: unknown[]) => lines.push(v.join(" ")), warn() {}, error() {} } };
    const db = await setup(resolved);
    network();
    source.events = [GOOD, BULK, BRIDGED, SEEDED].map((did, index) => ({
      kind: "commit", seq: index + 1, time_us: 1_000_000 + index, did,
      commit: { rev: `rev${index}`, collection: EVENT, operation: "create", rkey: "one", cid: `bafy-${index}`,
        record: { $type: EVENT, name: "one" } },
    }));
    await runIngestCycle(db, resolved, { maxDrainMs: 5_000, maxCandidates: 10, maxSerializedBytes: 1024 * 1024 });
    expect(await stored(db)).toMatchObject({ records: [GOOD], versions: [GOOD] });
    expect(await diagnostic(db, "excluded_repository")).toBe(3);
    const summary = JSON.parse(lines.find((line) => line.includes("cycle summary"))!.split("cycle summary ")[1]!);
    expect(summary).toMatchObject({ excluded_repository: 3, projected_mutations_accepted: 1 });
  });

  it("the persistent consumer stores nothing for excluded repositories", async () => {
    const resolved = config();
    const db = await setup(resolved);
    network();
    const events = [GOOD, BULK, BRIDGED].map((did, index) => ({
      kind: "commit", seq: index + 1, time_us: 2_000_000 + index, did,
      commit: { rev: `rev${index}`, collection: EVENT, operation: "create", rkey: "one", cid: `bafy-${index}`,
        record: { $type: EVENT, name: "one" } },
    }));
    const controller = new AbortController();
    const running = runPersistent(db, resolved, {
      batchSize: 100, flushIntervalMs: 20, signal: controller.signal,
      createSubscription: () => ({
        cursor: 0,
        [Symbol.asyncIterator]() {
          let index = 0;
          return {
            next: async () => index < events.length
              ? { value: events[index++], done: false as const }
              : new Promise<IteratorResult<never>>(() => {}),
            return: async () => ({ value: undefined, done: true as const }),
          };
        },
      }) as never,
    });
    await vi.waitFor(async () => expect((await stored(db)).records).toEqual([GOOD]), { timeout: 3_000 });
    await vi.waitFor(async () => expect(await diagnostic(db, "excluded_repository")).toBe(2));
    controller.abort();
    await running;
    expect(await stored(db)).toMatchObject({ records: [GOOD], versions: [GOOD] });
  });

  it("the Alluvium bootstrap stores nothing for excluded repositories", async () => {
    const resolved = resolveConfig({ ...config(), orderedSource: { source: "jetstream", epoch: "test" } });
    const db = await setup(resolved);
    const { lookups } = network();
    const nowMs = 1_800_000_000_000;
    const headUs = nowMs * 1_000 - 2_000_000;
    const rows = [GOOD, BULK, BRIDGED, SEEDED, BULK, BRIDGED].map((did, index) => ({
      uri: `at://${did}/${EVENT}/r${index}`, cid: `bafy-${index}`, rev: "3kabcdefghij2",
      time_us: headUs - 1_000 + index, record: { $type: EVENT, name: `r${index}` },
    }));
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/alluvium/head") {
        return Response.json({ cursor: 1_000, time_us: headUs, excludes: [], snapshot: "1000" });
      }
      const after = url.searchParams.get("after");
      const rest = rows.slice(after ? rows.findIndex((row) => row.uri === after) + 1 : 0);
      const lines = [...rest, { end: true, cursor: 1_000, time_us: headUs, records: rest.length }];
      return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
        headers: { "alluvium-cursor": "1000", "alluvium-time-us": String(headUs) },
      });
    };
    const result = await loadAlluviumExport(db, resolved, {
      endpoint: "https://alluvium.test", source: { id: "jetstream", epoch: "test" },
      fetch: fetchImpl, now: () => nowMs, transport: { batchSize: 2, maxAttempts: 1 },
    });
    expect(result.recordsLoaded).toBe(6);
    expect(await stored(db)).toMatchObject({ records: [GOOD], versions: [GOOD] });
    expect(await diagnostic(db, "excluded_repository")).toBe(5);
    expect(lookups.sort()).toEqual([BRIDGED, GOOD].sort());
  });

  it("PDS backfill retires excluded repositories without resolving or fetching them", async () => {
    const resolved = config();
    for (const run of [backfillPending, retryPendingBackfills]) {
      const db = await setup(resolved);
      const { pdsRequests } = network();
      for (const did of [GOOD, BULK, BRIDGED, SEEDED]) {
        await db.prepare("INSERT INTO backfills (did, collection, completed) VALUES (?, ?, 0)").bind(did, EVENT).run();
      }
      await run(db, resolved);
      expect(pdsRequests.map((url) => url.searchParams.get("repo"))).toEqual([GOOD]);
      expect(await stored(db)).toEqual({ records: [GOOD], versions: [GOOD], identities: [GOOD], backfills: [GOOD] });
      vi.restoreAllMocks();
      __resetPdsCachesForTests();
    }
  });

  it("actor read-through and single-repository backfill skip excluded repositories", async () => {
    const resolved = config();
    const db = await setup(resolved);
    const { pdsRequests } = network();
    expect(await backfillUser(db, BULK, EVENT, Infinity, resolved)).toBe(0);
    expect(await backfillUser(db, BRIDGED, EVENT, Infinity, resolved)).toBe(0);
    const response = await createApp(db, resolved).request(`/xrpc/com.example.event.listRecords?actor=${BRIDGED}`);
    expect((await response.json<{ records: unknown[] }>()).records).toEqual([]);
    expect(pdsRequests).toEqual([]);
    expect(await stored(db)).toEqual({ records: [], versions: [], identities: [], backfills: [] });
  });

  it("notify refuses excluded repositories before any PDS request and says so", async () => {
    const resolved = config();
    const db = await setup(resolved);
    const { pdsRequests } = network();
    const result = await processNotifyUris(db, resolved, [event(BULK).uri, event(BRIDGED).uri, event(GOOD).uri]);
    expect(result.errors).toEqual([
      `repository excluded from this index: ${BULK}`,
      `repository excluded from this index: ${BRIDGED}`,
    ]);
    expect(pdsRequests.map((url) => url.searchParams.get("repo"))).toEqual([GOOD]);
    expect(await stored(db)).toMatchObject({ records: [GOOD], versions: [GOOD] });
  });
});
