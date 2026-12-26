import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A scheduled cycle saves what it read in parts of 50 candidates. Each part
// commits with the position it reaches, so these tests break a cycle between
// parts and look at what the database holds, and at where the next one reads.

const source = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown> & { seq: number }>,
  requestedCursors: [] as number[],
  /** Throw instead of yielding the n-th event of a connection. */
  dropAfter: null as number | null,
}));

vi.mock("../src/core/jetstream-live", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/jetstream-live")>();
  class MockJetstreamSubscription {
    cursor: number;
    private readonly start: number;
    constructor(options: { cursor?: number }) {
      this.start = options.cursor ?? 0;
      this.cursor = this.start;
    }
    async *[Symbol.asyncIterator]() {
      source.requestedCursors.push(this.start);
      let sent = 0;
      for (const event of source.events) {
        // V2 replay is inclusive at the server and de-duplicated by the client.
        if (event.seq <= this.start) continue;
        if (source.dropAfter !== null && sent >= source.dropAfter) {
          source.dropAfter = null;
          throw new Error("socket dropped");
        }
        sent++;
        this.cursor = event.seq;
        yield event;
      }
    }
  }
  return { ...actual, JetstreamLiveSubscription: MockJetstreamSubscription };
});

vi.mock("../src/core/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/identity")>()),
  refreshStaleIdentities: vi.fn().mockResolvedValue(undefined),
}));

import {
  createIngestState,
  getLastCursor,
  initSchema,
  resolveConfig,
  type Database,
  type Statement,
} from "../src/index";
import { runIngestCycle } from "./scheduled-cycle";
import { queryRecords } from "../src/index";
import { readEvents, DEFAULT_SCHEDULED_INGEST_BUDGET } from "../src/core/jetstream";
import { jetstreamCheckpointStatements } from "../src/core/live-ingest";
import { assertJetstreamServiceCompatibility } from "../src/core/db";
import { TEST_POSTGRES, createTestDb } from "./helpers";

const EVENT = "com.example.event";
const FOLLOW = "app.bsky.graph.follow";

function setup(dependent = false) {
  const lines: string[] = [];
  const push = (...values: unknown[]) => void lines.push(values.map(String).join(" "));
  const config = resolveConfig({
    namespace: "com.example",
    profiles: [],
    orderedSource: { source: "jetstream", epoch: "chunks" },
    collections: dependent
      ? { event: { collection: EVENT }, follow: { collection: FOLLOW, discover: false } }
      : { event: { collection: EVENT } },
    logger: { log: push, warn: push, error: push },
  });
  const summaries = () =>
    lines
      .filter((line) => line.startsWith("[ingest] cycle summary "))
      .map((line) => JSON.parse(line.slice("[ingest] cycle summary ".length)));
  return { config, lines, summaries };
}

function commit(seq: number, extra: { did?: string; collection?: string; rkey?: string } = {}) {
  const rkey = extra.rkey ?? `r${seq}`;
  return {
    kind: "commit" as const,
    seq,
    time_us: seq,
    did: extra.did ?? `did:plc:a${seq % 7}`,
    commit: {
      rev: String(seq).padStart(13, "0"),
      collection: extra.collection ?? EVENT,
      operation: "create" as const,
      rkey,
      cid: `bafy-${rkey}`,
      record: { $type: extra.collection ?? EVENT, value: rkey },
    },
  };
}

const account = (seq: number, did: string, active: boolean) => ({
  kind: "account" as const,
  seq,
  time_us: seq,
  did,
  account: { did, active, time: `1970-01-01T00:00:00.${String(seq).padStart(6, "0")}Z`, ...(active ? {} : { status: "deactivated" }) },
});

const backlog = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => commit(from + index));

/** Fail the n-th write transaction that stores records, before it runs or
 * after it committed, and call `onCommit` after every one that committed. */
function faulty(
  inner: Database,
  options: {
    fail?: { at: number; kind: "before" | "after" };
    onCommit?: (n: number) => void | Promise<void>;
  },
): Database {
  const sqlOf = new WeakMap<object, string>();
  const track = (statement: Statement, sql: string): Statement => {
    sqlOf.set(statement, sql);
    const bind = statement.bind.bind(statement);
    statement.bind = (...values: unknown[]) => track(bind(...values), sql);
    return statement;
  };
  let n = 0;
  return {
    dialect: inner.dialect,
    prepare: (sql) => track(inner.prepare(sql), sql),
    async batch(statements) {
      if (!statements.some((s) => /INTO records_/.test(sqlOf.get(s) ?? ""))) {
        return inner.batch(statements);
      }
      n++;
      const fail = options.fail?.at === n ? options.fail.kind : null;
      if (fail === "before") throw new Error("injected: failed before commit");
      const result = await inner.batch(statements);
      await options.onCommit?.(n);
      if (fail === "after") throw new Error("injected: connection lost after commit");
      return result;
    },
  };
}

const rkeys = async (db: Database, table = "records_event") =>
  (await db.prepare(`SELECT rkey FROM ${table}`).all<{ rkey: string }>()).results
    .map((row) => row.rkey)
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
const expected = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `r${from + index}`);

beforeEach(() => {
  source.events = [];
  source.requestedCursors = [];
  source.dropAfter = null;
});
afterEach(() => {
  vi.useRealTimers();
});

// The tests below that pass a bound (`maxCandidates`, `maxSerializedBytes`)
// do so through `tests/scheduled-cycle.ts`, the internal seam, to cut a read
// with a few events and look at what that leaves. Applications cannot set
// these; that their options are ignored is in `scheduled-ingest-reads`.
describe("default budget under a backlog", () => {
  it("has no fixed number of records: it reads 2,000 at a time, and on from there", async () => {
    // What one read holds, not what a cycle takes.
    expect(DEFAULT_SCHEDULED_INGEST_BUDGET.maxCandidates).toBe(2_000);
    const db = createTestDb();
    const { config, summaries } = setup();
    source.events = backlog(2_300);

    await runIngestCycle(db, config);
    expect(await getLastCursor(db)).toBe(2_300);
    expect(await rkeys(db)).toEqual(expected(1, 2_300));
    expect(summaries()[0]).toMatchObject({
      stop_reason: "idle",
      reads: 2,
      retained_candidates: 2_300,
      max_candidates: 2_000,
      database_sub_batches_committed: 46,
      projected_mutations_accepted: 2_300,
      candidates_deferred: 0,
      safe_ending_cursor: 2_300,
    });
    // The second read starts at the position the first was saved at.
    expect(source.requestedCursors).toEqual([0, 2_000]);
  });

  it("finishes in one cycle and without an extra transaction once caught up", async () => {
    const db = createTestDb();
    const { config, summaries } = setup();
    source.events = backlog(100);

    await runIngestCycle(db, config);
    // Two full parts. The position of the second is the end of the stream.
    expect(summaries()[0]).toMatchObject({
      stop_reason: "idle",
      database_sub_batches_committed: 2,
      safe_ending_cursor: 100,
    });
    expect(await getLastCursor(db)).toBe(100);

    await runIngestCycle(db, config);
    expect(summaries()[1]).toMatchObject({
      observed_source_items: 0,
      database_sub_batches_committed: 0,
      safe_ending_cursor: 100,
    });
  });

  it.each([250, 2_000])("a read that is cut at %i candidates saves that many, and the position", async (maxCandidates) => {
    const db = createTestDb();
    const { config, summaries } = setup();
    source.events = backlog(2_300);

    await runIngestCycle(db, config, { maxDrainMs: 20_000, maxCandidates });
    expect(await getLastCursor(db)).toBe(maxCandidates);
    expect(await rkeys(db)).toEqual(expected(1, maxCandidates));
    expect(summaries()[0]).toMatchObject({
      stop_reason: "count",
      retained_candidates: maxCandidates,
      max_candidates: maxCandidates,
    });
  });

  it("a read that is cut for its bytes saves what it holds, and the position", async () => {
    const db = createTestDb();
    const { config, summaries } = setup();
    source.events = backlog(300);

    await runIngestCycle(db, config, { maxSerializedBytes: 60_000 });
    const [summary] = summaries();
    expect(summary.stop_reason).toBe("bytes");
    expect(summary.retained_candidates).toBeLessThan(300);
    expect(await getLastCursor(db)).toBe(summary.retained_candidates);
    expect(await rkeys(db)).toEqual(expected(1, summary.retained_candidates));
  });
});

describe("a position with every part", () => {
  it("never saves a position ahead of the records", async () => {
    const inner = createTestDb();
    const { config } = setup(true);
    await initSchema(inner, config);
    // Filtered traffic between the candidates: follows of unknown actors.
    source.events = Array.from({ length: 360 }, (_, index) =>
      index % 3 === 2
        ? commit(index + 1, { did: `did:plc:stranger${index}`, collection: FOLLOW })
        : commit(index + 1),
    );
    const candidates = source.events.filter((event) => (event as any).commit.collection === EVENT);
    const cursors: number[] = [];
    const db = faulty(inner, {
      async onCommit() {
        const cursor = (await getLastCursor(inner))!;
        cursors.push(cursor);
        const stored = await rkeys(inner);
        expect(stored).toEqual(
          candidates.filter((event) => event.seq <= cursor).map((event) => `r${event.seq}`),
        );
        expect(
          await inner.prepare("SELECT cursor FROM source_position WHERE id = 1").first(),
        ).toEqual({ cursor: String(cursor) });
      },
    });

    await runIngestCycle(db, config);
    // 240 candidates: four full parts, each ending at its last candidate, and
    // the rest with the filtered tail.
    expect(cursors).toEqual([74, 149, 224, 299, 360]);
    expect(await rkeys(inner)).toHaveLength(240);
  });

  it.each([
    { kind: "before" as const, cursor: 100 },
    { kind: "after" as const, cursor: 150 },
  ])("keeps the parts saved when the third fails $kind its commit, and reads on after them", async ({ kind, cursor }) => {
    const inner = createTestDb();
    const { config, summaries } = setup();
    source.events = backlog(420);

    await expect(
      runIngestCycle(faulty(inner, { fail: { at: 3, kind } }), config),
    ).rejects.toThrow("injected");
    expect(await getLastCursor(inner)).toBe(cursor);
    expect(await rkeys(inner)).toEqual(expected(1, cursor));

    // A new isolate: no shared state, and it starts at the saved position.
    await runIngestCycle(inner, config);
    expect(source.requestedCursors).toEqual([0, cursor]);
    expect(await getLastCursor(inner)).toBe(420);
    expect(await rkeys(inner)).toEqual(expected(1, 420));
    expect(summaries().at(-1)).toMatchObject({
      observed_source_items: 420 - cursor,
      candidates_superseded: 0,
      projected_mutations_accepted: 420 - cursor,
    });
  });

  it.skipIf(TEST_POSTGRES)("rolls a part back together with its position", async () => {
    const db = createTestDb();
    const { config } = setup();
    await initSchema(db, config);
    source.events = backlog(180);
    await db
      .prepare(
        `CREATE TRIGGER interrupt BEFORE UPDATE ON source_position WHEN NEW.cursor = '100'
         BEGIN SELECT RAISE(ABORT, 'checkpoint interrupted'); END`,
      )
      .run();

    await expect(runIngestCycle(db, config)).rejects.toThrow("checkpoint interrupted");
    expect(await getLastCursor(db)).toBe(50);
    expect(await rkeys(db)).toEqual(expected(1, 50));

    await db.prepare("DROP TRIGGER interrupt").run();
    await runIngestCycle(db, config);
    expect(await getLastCursor(db)).toBe(180);
    expect(await rkeys(db)).toEqual(expected(1, 180));
  });

  it("saves nothing of a drain whose socket dropped, as before", async () => {
    const db = createTestDb();
    const { config } = setup();
    source.events = backlog(20);
    await runIngestCycle(db, config);
    source.events = backlog(220);
    source.dropAfter = 130;

    await expect(runIngestCycle(db, config)).rejects.toThrow("socket dropped");
    expect(await getLastCursor(db)).toBe(20);
    expect(await rkeys(db)).toEqual(expected(1, 20));

    await runIngestCycle(db, config);
    expect(await getLastCursor(db)).toBe(220);
    expect(await rkeys(db)).toEqual(expected(1, 220));
  });

  it("does not put a position between two events that share a seq", async () => {
    const inner = createTestDb();
    const { config } = setup();
    // The 50th and 51st candidate have the same seq.
    source.events = [
      ...backlog(49),
      commit(50, { rkey: "r50" }),
      commit(50, { rkey: "r51" }),
      ...backlog(60, 52),
    ];
    const result = await readEvents(config, 0);
    expect(result.chunks.map((chunk) => [chunk.events.length, chunk.lastCursor])).toEqual([
      [51, 50],
      [50, 101],
      [10, 111],
    ]);

    await expect(
      runIngestCycle(faulty(inner, { fail: { at: 2, kind: "before" } }), config),
    ).rejects.toThrow("injected");
    expect(await getLastCursor(inner)).toBe(50);
    expect(await rkeys(inner)).toEqual(expected(1, 51));
    await runIngestCycle(inner, config);
    expect(await rkeys(inner)).toEqual(expected(1, 111));
  });

  it("rejects a legacy writer that advances the marked cursor between batches", async () => {
    const inner = createTestDb();
    const { config } = setup();
    source.events = backlog(180);
    const db = faulty(inner, {
      async onCommit(n) {
        if (n === 1) await inner.prepare("UPDATE cursor SET time_us = 101").run();
      },
    });
    await expect(runIngestCycle(db, config)).rejects.toThrow(/older release.*restore.*rebuild/);
    expect(await rkeys(inner)).toEqual(expected(1, 50));
    expect(await getLastCursor(inner)).toBe(101);
  });

  it("drops the rest once another writer moved to a different namespace", async () => {
    const inner = createTestDb();
    const { config, lines } = setup();
    source.events = backlog(180);
    const db = faulty(inner, {
      async onCommit(n) {
        if (n === 1) await inner.prepare("UPDATE cursor SET namespace = 'other'").run();
      },
    });

    await runIngestCycle(db, config);
    expect(lines.some((line) => line.includes("an overlapping cycle moved ingestion"))).toBe(true);
    expect(await rkeys(inner)).toEqual(expected(1, 50));
    expect(
      await inner.prepare("SELECT time_us, namespace FROM cursor WHERE id = 1").first(),
    ).toEqual({ time_us: 50, namespace: "other" });
  });
});

describe("what a part carries besides records", () => {
  it("admits a dependent record after the part that discovered its author", async () => {
    const inner = createTestDb();
    const { config } = setup(true);
    // The 50th candidate makes the actor known, the 51st depends on it.
    source.events = [
      ...backlog(49),
      commit(50, { did: "did:plc:fresh" }),
      commit(51, { did: "did:plc:fresh", collection: FOLLOW }),
      ...backlog(20, 52),
    ];

    await expect(
      runIngestCycle(faulty(inner, { fail: { at: 2, kind: "before" } }), config),
    ).rejects.toThrow("injected");
    expect(await getLastCursor(inner)).toBe(50);
    expect(await rkeys(inner, "records_follow")).toEqual([]);

    // The discovery is below the position now and not read again.
    await runIngestCycle(inner, config, undefined, createIngestState());
    expect(await rkeys(inner, "records_follow")).toEqual(["r51"]);
    expect(await getLastCursor(inner)).toBe(71);
  });

  it("applies an account event with the part it arrived in", async () => {
    const inner = createTestDb();
    const { config } = setup();
    const states = async () =>
      (
        await inner
          .prepare("SELECT did, active, cursor FROM account_state ORDER BY did")
          .all<{ did: string; active: number; cursor: number }>()
      ).results.map((row) => ({ ...row, active: Number(row.active), cursor: Number(row.cursor) }));
    // Candidates 1..60, a deactivation, 62..130, another one, 132..160.
    source.events = [
      ...backlog(60),
      account(61, "did:plc:a1", false),
      ...backlog(69, 62),
      account(131, "did:plc:a2", false),
      // Not known here: it never costs a statement.
      account(132, "did:plc:stranger", false),
      ...backlog(28, 133),
    ];

    await expect(
      runIngestCycle(faulty(inner, { fail: { at: 3, kind: "before" } }), config),
    ).rejects.toThrow("injected");
    // The second part ends at the 100th candidate, after the first account event.
    expect(await getLastCursor(inner)).toBe(101);
    expect(await states()).toEqual([{ did: "did:plc:a1", active: 0, cursor: 61 }]);

    await runIngestCycle(inner, config);
    expect(await getLastCursor(inner)).toBe(160);
    expect(await states()).toEqual([
      { did: "did:plc:a1", active: 0, cursor: 61 },
      { did: "did:plc:a2", active: 0, cursor: 131 },
    ]);
  });

  it("looks account events of several parts up at once, and applies each with its part", async () => {
    const inner = createTestDb();
    const { config } = setup();
    await initSchema(inner, config);
    // Known, but without a commit in this drain: only the lookup can tell.
    await inner
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind("did:plc:quiet", "quiet.test", "https://pds.test", Date.now())
      .run();
    source.events = [
      ...backlog(60),
      account(61, "did:plc:quiet", false),
      account(62, "did:plc:stranger1", false),
      ...backlog(60, 63),
      account(123, "did:plc:quiet", true),
      account(124, "did:plc:stranger2", false),
      ...backlog(30, 125),
    ];
    const failing = faulty(inner, { fail: { at: 3, kind: "before" } });
    let lookups = 0;
    const db: Database = {
      ...failing,
      prepare(sql) {
        if (/SELECT DISTINCT did FROM account_state WHERE did IN/.test(sql)) lookups++;
        return failing.prepare(sql);
      },
    };
    const quiet = () =>
      inner
        .prepare("SELECT active, cursor FROM account_state WHERE did = 'did:plc:quiet'")
        .first<{ active: number; cursor: number }>()
        .then((row) => row && { active: Number(row.active), cursor: Number(row.cursor) });

    await expect(runIngestCycle(db, config)).rejects.toThrow("injected");
    // No lookup while the stream is read for a part that ends: one for all.
    expect(lookups).toBe(1);
    // The second part ends at its 50th candidate, between the two events. The
    // later one is not merged into the earlier part.
    expect(await getLastCursor(inner)).toBe(102);
    expect(await quiet()).toEqual({ active: 0, cursor: 61 });
    expect(
      (await inner.prepare("SELECT did FROM account_state").all<{ did: string }>()).results,
    ).toEqual([{ did: "did:plc:quiet" }]);

    await runIngestCycle(inner, config);
    expect(await quiet()).toEqual({ active: 1, cursor: 123 });
    expect(await getLastCursor(inner)).toBe(154);
  });

  it("counts account events of all parts against maxAccountUpdates", async () => {
    const { config } = setup();
    source.events = [
      ...backlog(60),
      account(61, "did:plc:a1", false),
      ...backlog(60, 62),
      account(122, "did:plc:a2", false),
      ...backlog(60, 123),
    ];
    const result = await readEvents(config, 0, { maxAccountUpdates: 2 });
    expect(result.stats.stopReason).toBe("count");
    expect(result.lastCursor).toBe(122);
    expect(result.chunks.flatMap((chunk) => chunk.accountUpdates).map((update) => update.did)).toEqual(["did:plc:a1", "did:plc:a2"]);
    expect(result.chunks.map((chunk) => chunk.accountUpdates.length)).toEqual([0, 1, 1]);
  });
});

describe("an account event before the actor's first record", () => {
  const NEW = "did:plc:new";
  // 40 records, the deactivation of an actor nobody knows yet, 20 records, then
  // that actor's first record: the event is in the first part, the record in
  // the second.
  const stream = () => [
    ...backlog(40),
    account(41, NEW, false),
    ...backlog(20, 42),
    commit(62, { did: NEW }),
  ];
  const state = (db: Database) =>
    db
      .prepare("SELECT active, cursor FROM account_state WHERE did = ?")
      .bind(NEW)
      .first<{ active: number; cursor: number }>()
      .then((row) => row && { active: Number(row.active), cursor: Number(row.cursor) });
  const visible = async (db: Database, config: ReturnType<typeof setup>["config"]) =>
    (await queryRecords(db, config, { collection: "event", limit: 100 })).records.length;

  it("does not reach ahead to the first record in another transaction of the same read", async () => {
    const db = createTestDb();
    const { config } = setup();
    source.events = stream();
    const drained = await readEvents(config, 0, undefined, undefined, async () => new Set());
    expect(drained.chunks.map((chunk) => chunk.accountUpdates)).toEqual([[], []]);
    expect(drained.stats.accountUpdatesFiltered).toBe(1);
    await runIngestCycle(db, config);
    expect(await state(db)).toBeNull();
    expect(await rkeys(db)).toHaveLength(61);
    expect(await visible(db, config)).toBe(61);
  });

  it("has the same result after a restart between transactions", async () => {
    const inner = createTestDb();
    const { config } = setup();
    source.events = stream();

    await expect(
      runIngestCycle(faulty(inner, { fail: { at: 2, kind: "before" } }), config),
    ).rejects.toThrow("injected");
    expect(await getLastCursor(inner)).toBe(51);
    expect(await state(inner)).toBeNull();
    await runIngestCycle(inner, config);
    expect(await rkeys(inner)).toHaveLength(61);
    expect(await visible(inner, config)).toBe(61);
  });

  it("uses an admitted first record in the same transaction, even if the takedown came first", async () => {
    const db = createTestDb();
    const { config } = setup();
    source.events = [...backlog(49), account(50, NEW, false), commit(51, { did: NEW })];
    await runIngestCycle(db, config);
    expect(await state(db)).toEqual({ active: 0, cursor: 50 });
    expect(await rkeys(db)).toHaveLength(50);
    expect(await visible(db, config)).toBe(49);
  });

  it("checkpoints discarded account traffic before a later first put without reconnecting", async () => {
    const db = createTestDb();
    const { config, summaries } = setup();
    source.events = [account(1, NEW, false),
      ...Array.from({ length: 99 }, (_, i) => account(2 + i, `did:plc:other${i}`, false)),
      commit(101, { did: NEW })];
    await runIngestCycle(db, config);
    expect(summaries().at(-1)).toMatchObject({
      reads: 1, account_updates_filtered: 100, database_sub_batches_committed: 2,
    });
    expect(await getLastCursor(db)).toBe(101);
    expect(await state(db)).toBeNull();
    expect(await visible(db, config)).toBe(1);
  });

  it("applies both transitions in order before an admitted first record in the same batch", async () => {
    const db = createTestDb();
    const { config } = setup();
    // The activation releases the actor without losing the inactivity mark.
    source.events = [
      ...backlog(40),
      account(41, NEW, false),
      account(42, NEW, true),
      commit(43, { did: NEW }),
    ];

    await runIngestCycle(db, config);
    const row = await db
      .prepare("SELECT active, cursor, inactive_us FROM account_state WHERE did = ?")
      .bind(NEW)
      .first<Record<string, number | null>>();
    expect({
      active: Number(row!.active),
      cursor: Number(row!.cursor),
      inactive_us: Number(row!.inactive_us),
    }).toEqual({ active: 1, cursor: 42, inactive_us: 41 });
    expect(await visible(db, config)).toBe(41);
  });

  it("is not stored when the record only follows in a later cycle", async () => {
    const db = createTestDb();
    const { config } = setup();
    source.events = stream().slice(0, -1);
    await runIngestCycle(db, config);
    expect(await state(db)).toBeNull();

    source.events = stream();
    await runIngestCycle(db, config);
    expect(await state(db)).toBeNull();
    expect(await visible(db, config)).toBe(61);
  });
});

describe("handle changes", () => {
  const ACTOR = "did:plc:renamed";
  const identity = (seq: number, handle: string) => ({
    kind: "identity" as const,
    seq,
    time_us: seq,
    did: ACTOR,
    identity: { did: ACTOR, handle },
  });
  const handle = (db: Database) =>
    db
      .prepare("SELECT handle FROM identities WHERE did = ?")
      .bind(ACTOR)
      .first<{ handle: string }>()
      .then((row) => row!.handle);

  it("are saved with the position of their part, so a handle never goes back", async () => {
    const inner = createTestDb();
    const { config } = setup();
    await initSchema(inner, config);
    await inner
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind(ACTOR, "zero.test", "https://pds.test", Date.now())
      .run();
    // Two changes of one actor in one read, in the second and the third part.
    source.events = [
      ...backlog(60),
      identity(61, "old.test"),
      ...backlog(60, 62),
      identity(122, "new.test"),
      ...backlog(20, 123),
    ];
    expect((await readEvents(config, 0)).chunks.map((chunk) => chunk.identityUpdates)).toEqual([
      [],
      [[ACTOR, "old.test"]],
      [[ACTOR, "new.test"]],
    ]);

    // Every cycle is cut after its first part.
    const seen: Array<[number, string]> = [];
    for (let run = 0; run < 3; run++) {
      await runIngestCycle(faulty(inner, { fail: { at: 2, kind: "before" } }), config).catch(() => {});
      seen.push([(await getLastCursor(inner))!, await handle(inner)]);
    }
    expect(seen).toEqual([
      [50, "zero.test"],
      [101, "old.test"],
      [142, "new.test"],
    ]);
  });

  it("roll back with the part they belong to", async () => {
    const inner = createTestDb();
    const { config } = setup();
    await initSchema(inner, config);
    await inner
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind(ACTOR, "zero.test", "https://pds.test", Date.now())
      .run();
    source.events = [...backlog(10), identity(11, "new.test"), ...backlog(10, 12)];

    await expect(
      runIngestCycle(faulty(inner, { fail: { at: 1, kind: "before" } }), config),
    ).rejects.toThrow("injected");
    expect(await handle(inner)).toBe("zero.test");
    await runIngestCycle(inner, config);
    expect(await handle(inner)).toBe("new.test");
    expect(await getLastCursor(inner)).toBe(21);
  });
});

describe("several services, events without a witnessedAt", () => {
  const SERVICES = ["https://east.test", "https://west.test"];
  const T0 = Date.parse("2026-12-25T00:00:00Z");
  const US = 1_700_000_000_000_000;
  const stretch = (from: number, to: number, witnessed: (seq: number) => boolean = () => false) =>
    Array.from({ length: to - from + 1 }, (_, index) => {
      const seq = from + index;
      return { ...commit(seq), ...(witnessed(seq) ? { witnessed_us: US + seq } : {}) };
    });
  /** A database whose position was last proven at seq 100. */
  async function proven() {
    const inner = createTestDb();
    const { config, summaries, lines } = setup();
    const pooled = { ...config, jetstreams: SERVICES };
    await initSchema(inner, pooled);
    await assertJetstreamServiceCompatibility(inner, SERVICES);
    await inner.batch(
      jetstreamCheckpointStatements(
        inner,
        pooled,
        100,
        { witnessedSeq: 100, witnessedUs: US + 100, anchors: [] },
        { namespace: null },
      ),
    );
    return { inner, config: pooled, summaries, lines };
  }
  type Position = Record<"time_us" | "witnessed_seq" | "saved_at" | "failing_since", number | null>;
  const position = (db: Database) =>
    db
      .prepare("SELECT time_us, witnessed_seq, saved_at, failing_since FROM cursor WHERE id = 1")
      .first<Position>()
      .then(
        (row) =>
          Object.fromEntries(
            Object.entries(row!).map(([k, v]) => [k, v === null ? null : Number(v)]),
          ) as Position,
      );
  type Pace = { readMs?: number; writeMs?: number; limit?: number };
  /** Every database call takes its time on the clock, or fails over a limit. */
  function paced(inner: Database, pace: Pace): Database {
    const raw = new WeakMap<object, Statement>();
    let calls = 0;
    const call = (ms = 0) => {
      if (++calls > (pace.limit ?? Infinity)) {
        throw new Error("Too many API requests by single worker invocation.");
      }
      vi.setSystemTime(Date.now() + ms);
    };
    const wrap = (statement: Statement): Statement => {
      const wrapped: Statement = {
        bind: (...values: unknown[]) => wrap(statement.bind(...values)),
        run: async () => (call(pace.writeMs), statement.run()),
        all: async <T,>() => (call(pace.readMs), statement.all<T>()),
        first: async <T,>() => (call(pace.readMs), statement.first<T>()),
      };
      raw.set(wrapped, statement);
      return wrapped;
    };
    return {
      dialect: inner.dialect,
      prepare: (sql) => wrap(inner.prepare(sql)),
      batch: async (statements) => (call(pace.writeMs), inner.batch(statements.map((s) => raw.get(s)!))),
    };
  }
  /** One cycle a minute until the stream is stored. Returns the position after each. */
  async function cycles(
    inner: Database,
    config: Parameters<typeof runIngestCycle>[1],
    end: number,
    pace: Pace,
    options: Parameters<typeof runIngestCycle>[2] = { maxDrainMs: 5_000 },
  ) {
    const after: Array<Position & { failed: boolean }> = [];
    for (let run = 0; run < 30; run++) {
      vi.setSystemTime(Math.max(Date.now(), T0 + (run + 1) * 60_000));
      const failed = await runIngestCycle(paced(inner, pace), config, options, {
        ...createIngestState(),
        schemaInitialized: true,
      }).then(() => false, () => true);
      after.push({ ...(await position(inner)), failed });
      if (after.at(-1)!.time_us === end) break;
    }
    return after;
  }
  beforeEach(() => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each<[string, Pace]>([
    ["a slow database", { readMs: 500, writeMs: 2_500 }],
    ["35 database calls a cycle", { limit: 35 }],
  ])("%s: every cycle moves the position, and none of it counts as progress", async (_name, pace) => {
    const { inner, config } = await proven();
    const start = await position(inner);
    source.events = stretch(101, 2_100);

    const after = await cycles(inner, config, 2_100, pace);
    // Cut every time, by the deadline or by the limit, until the last one.
    expect(after.length).toBeGreaterThan(2);
    expect(after.at(-1)!.time_us).toBe(2_100);
    let previous = 100;
    expect(after[0]!.failing_since).toBeGreaterThan(T0);
    for (const row of after) {
      expect(row.time_us).toBeGreaterThan(previous);
      previous = row.time_us!;
      // The proof stays, and another service may still take over after two minutes.
      expect(row).toMatchObject({
        witnessed_seq: 100,
        saved_at: start.saved_at,
        failing_since: after[0]!.failing_since,
      });
    }
    if (pace.limit) expect(after.slice(0, -1).every((row) => row.failed)).toBe(true);
    expect(await rkeys(inner)).toEqual(expected(101, 2_100));
  });

  it("stretches with and without: storage advances separately from proof", async () => {
    const { inner, config } = await proven();
    const witnessed = (seq: number) => seq === 221 || seq === 352;
    source.events = stretch(101, 432, witnessed);
    const saved: Array<[number, number]> = [];
    const db = faulty(inner, {
      async onCommit() {
        const row = await position(inner);
        saved.push([row.time_us!, row.witnessed_seq!]);
        // Never a position ahead of the records, proven or not.
        expect(await rkeys(inner)).toEqual(expected(101, row.time_us!));
      },
    });

    await runIngestCycle(db, config);
    // Every part saves its last event, separately from its newest proof.
    expect(saved).toEqual([
      [150, 100], [200, 100], [250, 221], [300, 221], [350, 221], [400, 352], [432, 352],
    ]);
    expect((await position(inner)).saved_at).toBe(T0);

    // Replayed events spend no candidate budget. A new stamp covers the tail.
    vi.setSystemTime(T0 + 60_000);
    source.events.push(...stretch(433, 433, () => true));
    await runIngestCycle(db, config);
    expect(await position(inner)).toMatchObject({ time_us: 433, witnessed_seq: 433, saved_at: T0 + 60_000 });
    expect(await rkeys(inner)).toEqual(expected(101, 433));
  });

  it("stretches with and without, cut after two writes including a new failure marker", async () => {
    const { inner, config } = await proven();
    source.events = stretch(101, 432, (seq) => seq === 221 || seq === 352);

    // A part takes 21 seconds, and none is started after 40 of the 50.
    const after = await cycles(inner, config, 432, { writeMs: 21_000 }, {});
    expect(after.map((row) => [row.time_us, row.witnessed_seq])).toEqual([
      [200, 100], [300, 221], [400, 352], [432, 352],
    ]);
    expect(await rkeys(inner)).toEqual(expected(101, 432));
  });
});

describe("a slow database", () => {
  it("stops saving before the deadline, keeps what is saved and reads the rest again", async () => {
    const inner = createTestDb();
    const { config, summaries } = setup();
    await initSchema(inner, config);
    source.events = backlog(420);
    vi.useFakeTimers({ toFake: ["Date"] });
    // Every transaction with records takes 21 seconds, and none is started
    // after 40 of the 50 a cycle has: two parts.
    const slow = faulty(inner, {
      onCommit: () => void vi.setSystemTime(Date.now() + 21_000),
    });
    const state = { ...createIngestState(), schemaInitialized: true };

    await runIngestCycle(slow, config, {}, state);
    expect(summaries()[0]).toMatchObject({
      stop_reason: "save-time",
      retained_candidates: 420,
      candidates_deferred: 320,
      database_sub_batches_committed: 2,
      safe_ending_cursor: 100,
    });
    expect(await getLastCursor(inner)).toBe(100);
    expect(await rkeys(inner)).toEqual(expected(1, 100));

    // However slow, a cycle saves its first part.
    const slower = faulty(inner, {
      onCommit: () => void vi.setSystemTime(Date.now() + 60_000),
    });
    await runIngestCycle(slower, config, {}, state);
    expect(await getLastCursor(inner)).toBe(150);

    vi.useRealTimers();
    await runIngestCycle(inner, config);
    expect(source.requestedCursors).toEqual([0, 100, 150]);
    expect(await getLastCursor(inner)).toBe(420);
    expect(await rkeys(inner)).toEqual(expected(1, 420));
  });
});
