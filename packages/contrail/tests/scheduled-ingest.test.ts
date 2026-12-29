import { beforeEach, describe, expect, it, vi } from "vitest";

const source = vi.hoisted(() => ({
  initialCursor: 0,
  requestedCursors: [] as Array<number | null>,
  events: [] as Array<{
    kind: "commit";
    seq?: number;
    time_us: number;
    did: string;
    commit: {
      rev: string;
      collection: string;
      operation: "create";
      rkey: string;
      cid: string;
      record: unknown;
    };
  }>,
}));

vi.mock("../src/core/jetstream-live", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/jetstream-live")>();
  class MockJetstreamSubscription {
    cursor: number | null;
    private readonly start: number | null;

    constructor(options: { cursor?: number }) {
      this.start = options.cursor ?? source.initialCursor;
      this.cursor = this.start;
    }

    async *[Symbol.asyncIterator]() {
      source.requestedCursors.push(this.start);
      for (const event of source.events) {
        const seq = (event as { seq?: number }).seq ?? event.time_us;
        // V2 replay is inclusive at the server and de-duplicated by the client.
        if (
          this.start !== null &&
          this.start < 1_000_000_000_000_000 &&
          seq <= this.start
        ) continue;
        this.cursor = seq;
        yield { ...event, seq };
      }
    }
  }

  return { ...actual, JetstreamLiveSubscription: MockJetstreamSubscription };
});

// These cycles store records of made-up authors. Their identity lookups are
// not what is tested here, and went to the real resolver and PLC directory.
vi.mock("../src/core/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/identity")>()),
  refreshStaleIdentities: vi.fn().mockResolvedValue(undefined),
}));

import {
  getLastCursor,
  initSchema,
  resolveConfig,
  type Database,
  type Logger,
} from "../src/index";
import { runIngestCycle } from "./scheduled-cycle";
import {
  loadKnownActorDids,
  lookupKnownActorDids,
  saveJetstreamCursor,
} from "../src/core/db/records";
import { createTestDb } from "./helpers";

const COLLECTION = "com.example.event";

function commit(time_us: number, rkey: string, seq = time_us) {
  return {
    kind: "commit" as const,
    seq,
    time_us,
    did: "actor",
    commit: {
      rev: String(time_us),
      collection: COLLECTION,
      operation: "create" as const,
      rkey,
      cid: `bafy-${rkey}`,
      record: { $type: COLLECTION, value: rkey },
    },
  };
}

function config(logger: Logger, dependent = false) {
  return resolveConfig({
    namespace: "com.example",
    profiles: [],
    collections: dependent
      ? {
          event: { collection: COLLECTION },
          follow: { collection: "app.bsky.graph.follow", discover: false },
        }
      : { event: { collection: COLLECTION } },
    logger,
  });
}

function logger() {
  const lines: Array<{ level: "log" | "warn" | "error"; text: string }> = [];
  return {
    lines,
    value: {
      log: (...values: unknown[]) =>
        lines.push({ level: "log" as const, text: values.map(String).join(" ") }),
      warn: (...values: unknown[]) =>
        lines.push({ level: "warn" as const, text: values.map(String).join(" ") }),
      error: (...values: unknown[]) =>
        lines.push({ level: "error" as const, text: values.map(String).join(" ") }),
    },
  };
}

const budget = {
  maxDrainMs: 5_000,
  maxCandidates: 2,
  maxSerializedBytes: 1024 * 1024,
};

describe("bounded scheduled ingest cycles", () => {
  beforeEach(() => {
    source.initialCursor = 0;
    source.requestedCursors = [];
    source.events = [];
  });

  it("filters repository-scoped traffic before candidate budgets without restricting other collections", async () => {
    const db = createTestDb();
    const output = logger();
    const items = "app.bsky.graph.listitem";
    const configured = resolveConfig({
      namespace: "com.example", profiles: [],
      collections: { event: { collection: COLLECTION }, item: { collection: items, repos: ["did:plc:bot"] } },
      logger: output.value,
    });
    await initSchema(db, configured);
    await db.prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind("did:plc:bot", "bot.test", "https://pds.test", Date.now()).run();
    source.events = [
      { ...commit(1, "filtered"), did: "did:plc:other", commit: { ...commit(1, "filtered").commit, collection: items } },
      { ...commit(2, "bot"), did: "did:plc:bot", commit: { ...commit(2, "bot").commit, collection: items } },
      commit(3, "network"),
    ];
    await runIngestCycle(db, configured, budget);
    expect(await getLastCursor(db)).toBe(3);
    expect((await db.prepare("SELECT did FROM records_item").all()).results).toEqual([{ did: "did:plc:bot" }]);
    expect((await db.prepare("SELECT rkey FROM records_event").all()).results).toEqual([{ rkey: "network" }]);
  });

  it("commits a capped cycle cursor and converges after restart", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value);
    const first = commit(1_000_001, "one");
    source.events = [first, first, commit(1_000_002, "two"), commit(1_000_003, "three")];

    await runIngestCycle(db, configured, budget);

    expect(await getLastCursor(db)).toBe(1_000_002);
    expect(
      (await db.prepare(`SELECT rkey FROM records_event ORDER BY time_us`).all<{ rkey: string }>())
        .results?.map((row) => row.rkey),
    ).toEqual(["one", "two"]);

    const firstSummary = output.lines.filter((line) =>
      line.text.startsWith("[ingest] cycle summary "),
    );
    expect(firstSummary).toHaveLength(1);
    expect(firstSummary[0]?.text).toContain('"stop_reason":"count"');
    expect(firstSummary[0]?.text).toContain('"exact_duplicates_dropped":1');
    expect(output.lines.some((line) => /candidate:|DUPLICATE/.test(line.text))).toBe(false);

    await runIngestCycle(db, configured, budget);

    expect(await getLastCursor(db)).toBe(1_000_003);
    expect(
      (await db.prepare(`SELECT rkey FROM records_event ORDER BY time_us`).all<{ rkey: string }>())
        .results?.map((row) => row.rkey),
    ).toEqual(["one", "two", "three"]);
  });

  it("uses unique v2 seqs when display timestamps are equal", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value);
    source.events = [
      commit(1_100_000, "same-time-a", 1_100_001),
      commit(1_100_000, "same-time-b", 1_100_002),
      commit(1_100_001, "after", 1_100_003),
    ];
    const oneCandidate = { ...budget, maxCandidates: 1 };

    for (const cursor of [1_100_001, 1_100_002, 1_100_003]) {
      await runIngestCycle(db, configured, oneCandidate);
      expect(await getLastCursor(db)).toBe(cursor);
    }
    expect(
      (await db.prepare("SELECT rkey FROM records_event ORDER BY rkey").all<{ rkey: string }>())
        .results?.map((row) => row.rkey),
    ).toEqual(["after", "same-time-a", "same-time-b"]);
    expect(source.requestedCursors).toEqual([0, 1_100_001, 1_100_002]);
  });

  it("restores actor scope from a projected record before replaying dependent siblings", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value, true);
    const timeUs = 1_200_000;
    source.events = [
      commit(timeUs, "discover-actor", 1_200_001),
      {
        ...commit(timeUs, "dependent-sibling", 1_200_002),
        commit: {
          ...commit(timeUs, "dependent-sibling", 1_200_002).commit,
          collection: "app.bsky.graph.follow",
        },
      },
    ];
    const oneCandidate = { ...budget, maxCandidates: 1 };

    await runIngestCycle(db, configured, oneCandidate);
    expect(
      await db.prepare("SELECT did FROM identities WHERE did = ?").bind("actor").first(),
    ).toBeNull();
    expect(
      await db.prepare("SELECT rkey FROM records_event").first<{ rkey: string }>(),
    ).toEqual({ rkey: "discover-actor" });

    // runIngestCycle receives no shared IngestState, modeling a fresh scheduled
    // isolate. The exact discovery event is dropped at the cursor boundary, so
    // durable projection scope must still admit its dependent sibling.
    await runIngestCycle(db, configured, oneCandidate);
    expect(
      await db.prepare("SELECT rkey FROM records_follow").first<{ rkey: string }>(),
    ).toEqual({ rkey: "dependent-sibling" });
  });

  it("persists a timestamp bridge, then transitions to a v2 seq", async () => {
    const db = createTestDb();
    const output = logger();
    const timestampCursor = 1_788_000_000_000_000;
    source.initialCursor = timestampCursor;

    await runIngestCycle(db, config(output.value), budget);

    expect(await getLastCursor(db)).toBe(timestampCursor);
    const summary = output.lines.find((line) =>
      line.text.startsWith("[ingest] cycle summary "),
    );
    expect(summary?.text).toContain(`"starting_cursor":${timestampCursor}`);
    expect(summary?.text).toContain(`"safe_ending_cursor":${timestampCursor}`);

    source.events = [commit(timestampCursor, "between-empty-cycles", 7_000_000)];
    await runIngestCycle(db, config(output.value), budget);
    expect(source.requestedCursors).toEqual([timestampCursor, timestampCursor]);
    expect(await getLastCursor(db)).toBe(7_000_000);
    expect(
      await db
        .prepare("SELECT rkey FROM records_event WHERE rkey = ?")
        .bind("between-empty-cycles")
        .first<{ rkey: string }>(),
    ).toEqual({ rkey: "between-empty-cycles" });
  });

  it("rejects a raw-entry ordered-source mismatch before opening the stream", async () => {
    const db = createTestDb();
    const output = logger();
    const original = {
      ...config(output.value),
      orderedSource: { source: "jetstream", epoch: "original-epoch" },
    };
    await initSchema(db, original);
    await saveJetstreamCursor(db, 42, original.orderedSource);

    await expect(
      runIngestCycle(
        db,
        {
          ...original,
          orderedSource: { source: "jetstream", epoch: "changed-epoch" },
        },
        budget,
      ),
    ).rejects.toThrow("does not match durable source position");
    expect(source.requestedCursors).toHaveLength(0);
  });

  it("rejects an existing seq cursor whose originating service was never bound", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value);
    await initSchema(db, configured);
    await saveJetstreamCursor(db, 42);

    await expect(runIngestCycle(db, configured, budget)).rejects.toThrow(
      "has no pinned service identity",
    );
    expect(source.requestedCursors).toHaveLength(0);
  });

  it("binds seq cursors to one normalized durable service origin", async () => {
    const db = createTestDb();
    const output = logger();
    const base = config(output.value);
    source.initialCursor = 0;

    await runIngestCycle(
      db,
      { ...base, jetstreams: ["https://pinned.example/"] },
      budget,
    );
    expect(await getLastCursor(db)).toBe(0);

    // WS(S) and HTTP(S) spellings normalize to the same client origin.
    await runIngestCycle(
      db,
      { ...base, jetstreams: ["wss://pinned.example"] },
      budget,
    );
    const opened = source.requestedCursors.length;

    await expect(
      runIngestCycle(
        db,
        { ...base, jetstreams: ["https://different.example"] },
        budget,
      ),
    ).rejects.toThrow("does not match durable service");
    expect(source.requestedCursors).toHaveLength(opened);
  });

  it("rejects the same service twice, and a pool without the durable service", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = resolveConfig({
      ...config(output.value),
      jetstreams: ["wss://one.test", "https://one.test/"],
    });

    await expect(runIngestCycle(db, configured, budget)).rejects.toThrow(
      "one or more different services",
    );
    await initSchema(db, configured);
    await db
      .prepare("INSERT INTO _contrail_meta (key, value) VALUES ('jetstream_v2_service', 'https://three.test')")
      .run();
    await expect(
      runIngestCycle(db, { ...configured, jetstreams: ["https://one.test", "https://two.test"] }, budget),
    ).rejects.toThrow("does not match durable service https://three.test");
    expect(source.requestedCursors).toHaveLength(0);
  });

  it("does not lose known identities behind global traffic or a retained-update cut", async () => {
    const db = createTestDb();
    const configured = config(logger().value);
    await initSchema(db, configured);
    await db.prepare("INSERT INTO identities(did, resolved_at) VALUES ('did:plc:a', 0), ('did:plc:b', 0)").run();
    const change = (seq: number, did: string) => ({
      kind: "identity", seq, time_us: seq, did, identity: { did, handle: `h${seq}.test` },
    });
    source.events = [
      ...Array.from({ length: 510 }, (_, i) => change(i + 1, `did:plc:stranger${i}`)),
      change(511, "did:plc:a"), change(512, "did:plc:b"), commit(513, "after"),
    ] as unknown as typeof source.events;
    await runIngestCycle(db, configured, { ...budget, maxIdentityUpdates: 1, maxReads: 1 });
    expect(await getLastCursor(db)).toBe(511);
    await runIngestCycle(db, configured, budget);
    expect(await getLastCursor(db)).toBe(513);
    expect((await db.prepare("SELECT handle FROM identities WHERE handle IS NOT NULL ORDER BY did").all()).results)
      .toEqual([{ handle: "h511.test" }, { handle: "h512.test" }]);
  });

  it("re-resolves a known handle-less event even without dependent collections", async () => {
    const db = createTestDb();
    const configured = config(logger().value);
    await initSchema(db, configured);
    const did = "did:plc:moving";
    await db.prepare("INSERT INTO identities(did, handle, pds, resolved_at) VALUES (?, 'old.test', 'https://old.test', 1)").bind(did).run();
    source.events = [{ kind: "identity", time_us: 1, did, identity: { did } }] as unknown as typeof source.events;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ did, handle: "moved.test", pds: "https://new.test" }));
    try {
      await runIngestCycle(db, configured, budget);
      expect(await db.prepare("SELECT handle, pds FROM identities").first()).toEqual({ handle: "moved.test", pds: "https://new.test" });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally { fetcher.mockRestore(); }
  });

  it("saves the independently capped identity updates with the position, in one batch", async () => {
    const real = createTestDb();
    const output = logger();
    const configured = config(output.value);
    await initSchema(real, configured);
    await real
      .prepare(
        "INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, NULL, NULL, 0), (?, NULL, NULL, 0)",
      )
      .bind("actor-a", "actor-b")
      .run();

    let batchCalls = 0;
    const db: Database = {
      ...real,
      batch(statements) {
        batchCalls++;
        return real.batch(statements);
      },
    };
    source.events = [
      {
        kind: "identity",
        time_us: 1_000_001,
        did: "actor-a",
        identity: {
          did: "actor-a",
          handle: "a.test",
          seq: 1,
          time: "2026-04-01T10:00:00Z",
        },
      },
      {
        kind: "identity",
        time_us: 1_000_002,
        did: "actor-b",
        identity: {
          did: "actor-b",
          handle: "b.test",
          seq: 2,
          time: "2026-04-01T10:00:00Z",
        },
      },
    ] as unknown as typeof source.events;

    await runIngestCycle(db, configured, {
      ...budget,
      maxIdentityUpdates: 2,
    });

    expect(batchCalls).toBe(1);
    expect(
      (await real.prepare("SELECT did, handle FROM identities ORDER BY did").all())
        .results,
    ).toEqual([
      { did: "actor-a", handle: "a.test" },
      { did: "actor-b", handle: "b.test" },
    ]);
  });

  it("keeps admission diagnostics bounded as source volume grows", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value);
    source.events = Array.from({ length: 20 }, (_, index) => ({
      ...commit(1_250_000 + index, `invalid-${index}`),
      commit: {
        ...commit(1_250_000 + index, `invalid-${index}`).commit,
        record: `not-an-object-${index}`,
      },
    }));

    await runIngestCycle(db, configured, {
      ...budget,
      maxCandidates: 20,
    });

    expect(output.lines.filter((line) => line.level === "warn")).toHaveLength(0);
    const summaryLine = output.lines.find((line) =>
      line.text.startsWith("[ingest] cycle summary "),
    );
    const summary = JSON.parse(
      summaryLine!.text.slice("[ingest] cycle summary ".length),
    ) as {
      admission_policy_filtered: number;
      diagnostic_samples: string[];
      diagnostic_samples_omitted: number;
    };
    expect(summary.admission_policy_filtered).toBe(20);
    expect(summary.diagnostic_samples).toHaveLength(5);
    expect(summary.diagnostic_samples_omitted).toBe(15);
  });

  it("retains and orders two genuine revisions of one URI", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value);
    source.events = [
      commit(1_500_001, "same"),
      {
        ...commit(1_500_002, "same"),
        commit: {
          ...commit(1_500_002, "same").commit,
          cid: "bafy-newer",
          record: { $type: COLLECTION, value: "newer" },
        },
      },
    ];

    await runIngestCycle(db, configured, budget);

    const row = await db
      .prepare("SELECT cid, record FROM records_event WHERE rkey = ?")
      .bind("same")
      .first<{ cid: string; record: string }>();
    expect(row?.cid).toBe("bafy-newer");
    expect(JSON.parse(row!.record)).toMatchObject({ value: "newer" });
    expect(await getLastCursor(db)).toBe(1_500_002);
  });

  it("checkpoints a filtered-only accounted range", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value, true);
    source.events = [
      {
        ...commit(2_000_001, "filtered"),
        did: "unknown-actor",
        commit: {
          ...commit(2_000_001, "filtered").commit,
          collection: "app.bsky.graph.follow",
        },
      },
    ];

    await runIngestCycle(db, configured, budget);

    expect(await getLastCursor(db)).toBe(2_000_001);
    const summary = output.lines.find((line) =>
      line.text.startsWith("[ingest] cycle summary "),
    );
    expect(summary?.text).toContain('"retained_candidates":0');
    expect(summary?.text).toContain('"source_scope_filtered":1');
    expect(summary?.text).toContain('"safe_ending_cursor":2000001');
  });
});

describe("scheduled known-actor lookup", () => {
  beforeEach(() => {
    source.initialCursor = 0;
    source.requestedCursors = [];
    source.events = [];
  });

  const FOLLOW = "app.bsky.graph.follow";
  const follow = (seq: number, did: string, rkey = `follow-${seq}`) => ({
    ...commit(seq, rkey),
    did,
    commit: { ...commit(seq, rkey).commit, collection: FOLLOW },
  });
  const seedEvent = (db: Database, did: string, rkey: string) =>
    db
      .prepare(
        "INSERT INTO records_event (uri, did, rkey, cid, record, time_us, indexed_at) VALUES (?, ?, ?, ?, ?, 1, 1)",
      )
      .bind(`at://${did}/${COLLECTION}/${rkey}`, did, rkey, `cid-${rkey}`, "{}")
      .run();
  const followers = async (db: Database) =>
    (
      await db
        .prepare("SELECT did, rkey FROM records_follow ORDER BY time_us, rkey")
        .all<{ did: string; rkey: string }>()
    ).results;

  it("never scans the record tables, however large the index is", async () => {
    const db = createTestDb();
    const configured = config(logger().value, true);
    await initSchema(db, configured);
    for (let i = 0; i < 40; i++) await seedEvent(db, `did:plc:author${i}`, `e${i}`);
    source.events = [
      follow(10, "did:plc:author7"),
      follow(11, "did:plc:stranger"),
    ];

    const prepare = db.prepare.bind(db);
    const statements: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      statements.push(sql);
      return prepare(sql);
    });
    try {
      await runIngestCycle(db, configured, { ...budget, maxCandidates: 50 });
    } finally {
      vi.restoreAllMocks();
    }

    expect(statements.filter((sql) => /SELECT DISTINCT did FROM/.test(sql))).toEqual([]);
    expect(statements.filter((sql) => /FROM identities UNION/.test(sql))).toEqual([]);
    expect(await followers(db)).toEqual([
      { did: "did:plc:author7", rkey: "follow-10" },
    ]);
    expect(await getLastCursor(db)).toBe(11);
  });

  it("recognises an actor from a record, an identity, or a relay backfill row", async () => {
    const db = createTestDb();
    const configured = config(logger().value, true);
    await initSchema(db, configured);
    await seedEvent(db, "did:plc:record", "e1");
    await db
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind("did:plc:identity", "identity.test", "https://pds.test", Date.now())
      .run();
    await db
      .prepare("INSERT INTO backfills (did, collection, completed) VALUES (?, ?, 1)")
      .bind("did:plc:backfill", COLLECTION)
      .run();
    const asked = [
      "did:plc:record",
      "did:plc:identity",
      "did:plc:backfill",
      "did:plc:stranger",
    ];

    const found = await lookupKnownActorDids(db, configured, asked);
    const all = await loadKnownActorDids(db, configured);
    expect([...found].sort()).toEqual(asked.filter((did) => all.has(did)).sort());
    expect(found.has("did:plc:stranger")).toBe(false);
    expect(found.size).toBe(3);

    source.events = asked.map((did, index) => follow(20 + index, did));
    await runIngestCycle(db, configured, { ...budget, maxCandidates: 50 });
    expect((await followers(db)).map((row) => row.did)).toEqual([
      "did:plc:record",
      "did:plc:identity",
      "did:plc:backfill",
    ]);
  });

  it("does not treat the publisher of an exact repository scope as known", async () => {
    const db = createTestDb();
    const items = "app.bsky.graph.listitem";
    const configured = resolveConfig({
      namespace: "com.example", profiles: [],
      collections: {
        event: { collection: COLLECTION },
        follow: { collection: FOLLOW, discover: false },
        item: { collection: items, repos: ["did:plc:bot"] },
      },
      logger: logger().value,
    });
    await initSchema(db, configured);

    expect(await loadKnownActorDids(db, configured)).not.toContain("did:plc:bot");
    expect(await lookupKnownActorDids(db, configured, ["did:plc:bot"])).toEqual(new Set());
  });

  it("keeps unknown actors out of the candidate budget and preserves source order", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value, true);
    await initSchema(db, configured);
    await seedEvent(db, "did:plc:known", "seed");
    source.events = [
      ...Array.from({ length: 150 }, (_, index) =>
        follow(100 + index, `did:plc:stranger${index}`),
      ),
      follow(300, "did:plc:known", "first"),
      commit(301, "between"),
      follow(302, "did:plc:known", "second"),
    ];

    await runIngestCycle(db, configured, { ...budget, maxCandidates: 3 });

    expect(await followers(db)).toEqual([
      { did: "did:plc:known", rkey: "first" },
      { did: "did:plc:known", rkey: "second" },
    ]);
    expect(
      (await db.prepare("SELECT rkey FROM records_event ORDER BY rkey").all()).results,
    ).toEqual([{ rkey: "between" }, { rkey: "seed" }]);
    expect(await getLastCursor(db)).toBe(302);
    const summary = JSON.parse(
      output.lines
        .find((line) => line.text.includes("[ingest] cycle summary"))!
        .text.replace(/^.*cycle summary /, ""),
    );
    expect(summary.retained_candidates).toBe(3);
    // 151 unconfirmed authors, one query.
    expect(summary.actor_lookups).toBe(1);
  });

  it("stops at the lookup cap and continues from there on the next cycle", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value, true);
    await initSchema(db, configured);
    await seedEvent(db, "did:plc:known", "seed");
    source.events = [
      ...Array.from({ length: 600 }, (_, index) =>
        follow(1_000 + index, `did:plc:stranger${index}`),
      ),
      follow(1_600, "did:plc:known", "after"),
    ];
    const capped = { ...budget, maxCandidates: 50, maxActorLookups: 1 };
    const summaries = () =>
      output.lines
        .filter((line) => line.text.includes("[ingest] cycle summary"))
        .map((line) => JSON.parse(line.text.replace(/^.*cycle summary /, "")));

    await runIngestCycle(db, configured, capped);
    expect(summaries()[0]).toMatchObject({
      stop_reason: "actor-lookups",
      actor_lookups: 1,
      max_actor_lookups: 1,
    });
    // The first 500 authors were resolved; the 501st event is not accounted.
    expect(await getLastCursor(db)).toBe(1_499);
    expect(await followers(db)).toEqual([]);

    await runIngestCycle(db, configured, capped);
    expect(summaries()[1]).toMatchObject({ stop_reason: "idle", actor_lookups: 1 });
    expect(await getLastCursor(db)).toBe(1_600);
    expect(await followers(db)).toEqual([{ did: "did:plc:known", rkey: "after" }]);
  });

  it("makes no lookup when no dependent event arrives", async () => {
    const db = createTestDb();
    const output = logger();
    const configured = config(output.value, true);
    source.events = [commit(2_000, "plain")];

    await runIngestCycle(db, configured, { ...budget, maxActorLookups: 1 });
    const summary = JSON.parse(
      output.lines
        .find((line) => line.text.includes("[ingest] cycle summary"))!
        .text.replace(/^.*cycle summary /, ""),
    );
    expect(summary.actor_lookups).toBe(0);
    expect(summary.stop_reason).toBe("idle");
  });

  it("replays what a held window could not fit under the candidate cap", async () => {
    const db = createTestDb();
    const configured = config(logger().value, true);
    await initSchema(db, configured);
    await seedEvent(db, "did:plc:known", "seed");
    source.events = [
      follow(400, "did:plc:known", "one"),
      follow(401, "did:plc:known", "two"),
      follow(402, "did:plc:known", "three"),
    ];
    const capped = { ...budget, maxCandidates: 2 };

    await runIngestCycle(db, configured, capped);
    expect((await followers(db)).map((row) => row.rkey)).toEqual(["one", "two"]);
    expect(await getLastCursor(db)).toBe(401);

    await runIngestCycle(db, configured, capped);
    expect((await followers(db)).map((row) => row.rkey)).toEqual(["one", "two", "three"]);
    expect(await getLastCursor(db)).toBe(402);
  });

  it("admits a dependent record whose author is discovered in the same cycle", async () => {
    const db = createTestDb();
    const configured = config(logger().value, true);
    source.events = [
      { ...commit(500, "discovers"), did: "did:plc:fresh" },
      follow(501, "did:plc:fresh", "dependent"),
    ];

    await runIngestCycle(db, configured, { ...budget, maxCandidates: 50 });
    expect(await followers(db)).toEqual([
      { did: "did:plc:fresh", rkey: "dependent" },
    ]);
  });
});
