import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createIngestEvent, getLastCursor, getIngestDiagnostics, ingestRecords, initSchema, queryRecords, resolveConfig, runIngestCycle, runPersistent, saveCursor,
  type ContrailConfig, type Database,
} from "../src/index";
import { assertJetstreamServiceCompatibility, getLivePosition } from "../src/core/db";
import { accountUpdateStatements } from "../src/core/moderation";
import { jetstreamCheckpointStatements } from "../src/core/live-ingest";
import { createTestDb } from "./helpers";
import { runIngestCycle as boundedCycle } from "./scheduled-cycle";
import { refreshStaleIdentities } from "../src/core/identity";
import { bindRecordValidationProvider } from "../src/core/validation";

// Only the wire and post-save identity enrichment are fake. Positions,
// admission, batching, visibility and the response-loss path use the real DB.
const source = vi.hoisted(() => ({
  open: null as null | ((cursor: number, url: string) => AsyncIterable<unknown>),
}));
vi.mock("../src/core/jetstream-live", async (original) => {
  const actual = await original<typeof import("../src/core/jetstream-live")>();
  return {
    ...actual,
    JetstreamLiveSubscription: class {
      cursor: number;
      url: string;
      opened?: () => void;
      constructor(options: { url: string; cursor?: number; onConnectionOpen?: () => void }) {
        this.opened = options.onConnectionOpen;
        this.cursor = new actual.JetstreamLiveSubscription(options).cursor;
        this.url = options.url;
      }
      [Symbol.asyncIterator]() { this.opened?.(); return source.open!(this.cursor, this.url)[Symbol.asyncIterator](); }
    },
  };
});
vi.mock("../src/core/identity", async (original) => ({
  ...(await original<typeof import("../src/core/identity")>()),
  refreshStaleIdentities: vi.fn().mockResolvedValue(undefined),
}));
afterEach(() => { source.open = null; vi.useRealTimers(); });

const X = "did:plc:newactor";
const EAST = "https://east.test";
const WEST = "https://west.test";
const POST = "example.local.post";
const REPLY = "example.local.reply";
const BASE = Date.parse("2025-01-01T00:00:00Z");
const stamp = (seq: number) => ({ seq, time_us: BASE * 1000 + seq, witnessed_us: BASE * 1000 + seq });
const put = (seq: number, did = X, collection = POST, reject = false) => ({
  ...stamp(seq), did, kind: "commit", commit: {
    operation: "create", collection, rev: String(seq).padStart(13, "0"), rkey: `r${seq}`, cid: `cid${seq}`,
    record: { $type: collection, reject },
  },
});
const account = (seq: number, active: boolean, origin?: number) => ({
  ...stamp(seq), did: X, kind: "account", account: {
    did: X, active, ...(!active ? { status: "takendown" } : {}),
    ...(origin === undefined ? {} : { time: new Date(BASE + origin).toISOString() }),
  },
});
const sequence = (events: { seq: number }[], stop?: AbortController) => {
  source.open = async function* (cursor) {
    for (const event of events) if (event.seq > cursor) yield event;
    stop?.abort();
  };
};
function configuration(extra: Partial<ContrailConfig> = {}) {
  return resolveConfig({
    namespace: "example.local", profiles: [], jetstreams: [EAST, WEST],
    orderedSource: { source: "jetstream", epoch: "test" },
    collections: {
      post: { collection: POST, recordFilter: (r) => !r.reject },
      reply: { collection: REPLY, discover: false },
    },
    logger: { log() {}, warn() {}, error() {} }, ...extra,
  });
}
async function start(extra: Partial<ContrailConfig> = {}, validate?: (input: { rkey: string }) => boolean) {
  const db = createTestDb();
  const config = configuration(extra);
  if (validate) bindRecordValidationProvider(config, validate);
  await initSchema(db, config);
  await assertJetstreamServiceCompatibility(db, [EAST, WEST]);
  const save = (seq: number, from?: number) => db.batch(jetstreamCheckpointStatements(db, config, seq,
    { witnessedSeq: seq, witnessedUs: stamp(seq).witnessed_us, anchors: [] },
    from === undefined ? { namespace: null } : { namespace: "west", replaces: { namespace: null, cursor: from, service: WEST } },
  ));
  await save(1);
  const state = () => db.prepare("SELECT active FROM account_state WHERE did = ?").bind(X).first();
  const hidden = async () => !!await db.prepare("SELECT 1 FROM moderation_hidden WHERE subject = ?").bind(X).first();
  const visible = async (collection = "reply") => (await queryRecords(db, config, { collection, limit: 100 })).records.filter((row) => row.did === X);
  return { db, config, save, state, hidden, visible };
}
const filler = Array.from({ length: 50 }, (_, n) => put(4 + n, `did:plc:other${n}`));

type Mode = "scheduled" | "persistent";
async function consume(mode: Mode, db: Database, config: ContrailConfig, events: { seq: number }[]) {
  const stop = new AbortController();
  sequence(events, stop);
  if (mode === "scheduled") await runIngestCycle(db, config);
  else await runPersistent(db, config, { signal: stop.signal });
}
const remove = (seq: number, did: string, collection: string, rkey: string) => {
  const event = put(seq, did, collection);
  return { ...event, commit: { ...event.commit, rkey, operation: "delete", record: undefined } };
};

describe.each(["scheduled", "persistent"] as const)("ordered account evidence, %s", (mode) => {
  it.each([true, false])("preserves pre-delete eligibility but never discovers a scoped publisher, existing=%s", async (existing) => {
    const ITEM = "example.local.item";
    const { db, config, state, hidden, visible } = await start({
      collections: { ...configuration().collections, item: { collection: ITEM, repos: [X] } },
    });
    if (existing) await consume(mode, db, config, [put(2, X, ITEM)]);
    expect(await db.prepare("SELECT did FROM identities WHERE did = ?").bind(X).first()).toBeNull();
    const first = [account(3, false, 90), remove(4, X, ITEM, "r2"), ...filler.slice(1)];
    const replacement = put(54, X, ITEM);
    if (mode === "scheduled" && existing) {
      sequence([...first, replacement]);
      const cut: Database = { ...db, async batch(work) {
        if (await getLastCursor(db) === 53) throw new Error("cut before replacement");
        return db.batch(work);
      } };
      await expect(runIngestCycle(cut, config, { schemaInitialized: true })).rejects.toThrow("cut before replacement");
    } else await consume(mode, db, config, first);
    expect(await getLastCursor(db)).toBe(53);
    expect(await db.prepare("SELECT did FROM records_item").first()).toBeNull();
    const before = [await state(), await hidden()];
    await consume(mode, db, config, [replacement, put(55, X, REPLY)]);
    expect(await db.prepare("SELECT did FROM records_item").first()).toEqual({ did: X });
    expect(await db.prepare("SELECT did FROM records_reply").first()).toBeNull();
    expect(await db.prepare("SELECT did FROM identities WHERE did = ?").bind(X).first()).toBeNull();
    expect(before).toEqual(existing ? [{ active: 0 }, true] : [null, false]);
    expect(await visible("item")).toHaveLength(existing ? 0 : 1);
  });

  it("keeps eligibility established by an earlier batch of the same stream", async () => {
    const ITEM = "example.local.item";
    const { db, config, hidden } = await start({
      collections: { ...configuration().collections, item: { collection: ITEM, repos: [X] } },
    });
    await consume(mode, db, config, [put(2, X, ITEM), ...filler.slice(1), account(54, false, 90), remove(55, X, ITEM, "r2")]);
    expect(await getLastCursor(db)).toBe(55);
    expect(await db.prepare("SELECT did FROM records_item").first()).toBeNull();
    expect(await hidden()).toBe(true);
  });

  it("bounds a repeated actor by transition count and dirties the hide once per batch", async () => {
    const { db, config, hidden } = await start();
    await consume(mode, db, config, [put(2)]);
    let writes = 0, dirty = 0, lookups = 0;
    const traced: Database = { ...db, prepare(sql) {
      if (sql.includes("INSERT INTO account_state")) writes++;
      if (sql.includes("INSERT INTO moderation_dirty")) dirty++;
      if (/SELECT DISTINCT did FROM (account_state|identities|records_\w+) WHERE did IN/.test(sql)) lookups++;
      return db.prepare(sql);
    } };
    const events = Array.from({ length: 501 }, (_, i) => account(3 + i, i % 2 === 1, i));
    await consume(mode, traced, config, events);
    expect(await getLastCursor(db)).toBe(503);
    expect(await hidden()).toBe(true);
    // Only the scheduled run gave the initial post an identity placeholder.
    expect({ writes, dirty, lookups }).toEqual({ writes: 501, dirty: 2, lookups: mode === "scheduled" ? 3 : 4 });
  });

  it("preserves first-service lowering and the subsequent release for every split", async () => {
    const results = [];
    for (const cuts of [3, 1, 2, 0]) {
      const { db, config, hidden, visible, save } = await start();
      await consume(mode, db, config, [put(2)]);
      const events = [account(3, false), account(4, true, 120), account(5, false, 140)].map((e, i) => ({
        ...e, time_us: (BASE + 200 + i) * 1000, witnessed_us: (BASE + 200 + i) * 1000,
      }));
      let group = [];
      for (const [i, event] of events.entries()) {
        group.push(event);
        if (i === 2 || cuts & (1 << i)) {
          await consume(mode, db, config, group);
          group = [];
        }
      }
      expect(await hidden()).toBe(true);
      const mark = await db.prepare("SELECT inactive_us FROM account_state WHERE did = ?").bind(X).first<{ inactive_us: number }>();
      await save(7, 5);
      await consume(mode, db, config, [account(8, true, 160)]);
      results.push([Number(mark?.inactive_us), await hidden(), (await visible("post")).length]);
    }
    expect(results).toEqual(Array(4).fill([(BASE + 140) * 1000, false, 1]));
  });
});

describe.each(["scheduled", "persistent"] as const)("guarded lifecycle predecessors, %s", (mode) => {
  const ITEM = "example.local.item";
  it.each(["local", "peer", "put conflict", "delete conflict", "tombstone"])("scoped deletion: %s", async (kind) => {
    const { db, config, hidden, state, visible } = await start({
      collections: { ...configuration().collections, item: { collection: ITEM, repos: [X] } },
    });
    const item = put(2, X, ITEM);
    const tombstone = kind === "tombstone";
    const deleteOnly = kind === "delete conflict" || tombstone;
    const runPeer = async () => {
      const original = source.open;
      await consume("scheduled", db, config, [tombstone ? remove(2, X, ITEM, "r2") : item]);
      source.open = original;
    };
    const events = [...(deleteOnly ? [] : [item, ...filler.slice(1)]), account(54, false, 90), remove(55, X, ITEM, "r2")];
    let attempts = 0, versionReads = 0, existingReads = 0;
    const writer: Database = { ...db, prepare(sql) {
      const statement = db.prepare(sql);
      if (sql.startsWith("SELECT uri, cid,") && sql.includes("FROM records_item WHERE uri IN")) existingReads++;
      if (!sql.includes("FROM record_versions WHERE uri IN")) return statement;
      return { ...statement, bind: (...values) => {
        const bound = statement.bind(...values);
        return { ...bound, all: async <T,>() => {
          if (++versionReads === 1 && kind === "peer") await runPeer();
          return bound.all<T>();
        } };
      } };
    }, async batch(work) {
      if (++attempts === 1 && (kind.endsWith("conflict") || tombstone)) await runPeer();
      return db.batch(work);
    } };
    await consume(mode, writer, config, events);
    expect(await getLastCursor(db)).toBe(55);
    expect(await db.prepare("SELECT did FROM records_item").first()).toBeNull();
    expect(await db.prepare("SELECT operation, source_revision FROM record_versions WHERE uri = ?").bind(`at://${X}/${ITEM}/r2`).first())
      .toEqual({ operation: "delete", source_revision: put(55).commit.rev });
    const before = [await state(), await hidden()];
    await consume(mode, db, config, [put(56, X, ITEM), put(57, X, REPLY)]);
    expect(await getLastCursor(db)).toBe(57);
    expect(await db.prepare("SELECT did FROM records_item").first()).toEqual({ did: X });
    expect(await db.prepare("SELECT did FROM records_reply").first()).toBeNull();
    expect(await db.prepare("SELECT did FROM identities WHERE did = ?").bind(X).first()).toBeNull();
    expect({ before, visible: (await visible("item")).length }).toEqual(tombstone
      ? { before: [null, false], visible: 1 } : { before: [{ active: 0 }, true], visible: 0 });
    expect(attempts).toBe(kind === "put conflict" ? 3 : 2);
    expect(versionReads).toBe(attempts);
    expect(existingReads).toBe(kind === "peer" ? 1 : 2);
  });
});

describe("scheduled lifecycle evidence across multiple cuts", () => {
  it.each([false, true])("carries the committed deletion's predecessor into an account-only tail, peer=%s", async (peer) => {
    const ITEM = "example.local.item";
    const { db, config, hidden, state, visible } = await start({
      collections: { ...configuration().collections, item: { collection: ITEM, repos: [X] } },
    });
    const item = put(2, X, ITEM);
    const events = [item, ...filler.slice(1), remove(54, X, ITEM, "r2"),
      ...filler.slice(1).map((e) => put(e.seq + 50, e.did)), account(104, false, 90)];
    let raced = false;
    const writer: Database = { ...db, async batch(work) {
      if (!raced && peer) {
        raced = true;
        await consume("scheduled", db, config, [item]);
      }
      return db.batch(work);
    } };
    await consume("scheduled", writer, config, events);
    expect(await getLastCursor(db)).toBe(104);
    expect(await db.prepare("SELECT did FROM records_item").first()).toBeNull();
    await consume("scheduled", db, config, [put(105, X, ITEM)]);
    expect([await state(), await hidden(), await visible("item")]).toEqual([{ active: 0 }, true, []]);
  });
});

describe("subject admission before selection", () => {
  const Y = "did:plc:known";
  const Z = "did:plc:unknown";
  const directed = (seq: number, revision: number, author: string, subject: string) => {
    const event = put(seq, author, REPLY);
    return { ...event, commit: { ...event.commit, rkey: author === X ? "shared" : event.commit.rkey,
      rev: put(revision).commit.rev, record: { subject } } };
  };
  const subjectConfig = {
    post: { collection: POST },
    reply: { collection: REPLY, discover: false, subjectField: "subject" },
  };
  const seed = async (evidence: "only row" | "identity" | "second row") => {
    const fixture = await start({ collections: subjectConfig });
    const { db, config } = fixture;
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 1)").bind(Z).run();
    // No identity placeholder: the post itself is acquisition evidence.
    const post = (rkey: string) => createIngestEvent({
      did: Y, rkey, operation: "create", collection: POST, value: {}, cid: rkey, timeUs: 1,
    });
    await ingestRecords(db, evidence === "second row" ? [post("first"), post("second")] : [post("first")], config);
    expect(await db.prepare("SELECT did FROM identities WHERE did = ?").bind(Y).first()).toBeNull();
    if (evidence === "identity") await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 1)").bind(Y).run();
    return fixture;
  };
  const fill = (from: number) => Array.from({ length: 49 }, (_, n) => put(from + n, `did:plc:filler${from + n}`));
  const threeChunks = [remove(2, Y, POST, "first"), ...fill(3), account(52, false, 90),
    directed(53, 3, X, Y), ...fill(54), directed(103, 2, X, Z)];

  describe.each(["only row", "identity", "second row"] as const)("after deleting a subject's post, %s", (evidence) => {
    it.each([0, 51, 102])("keeps the hold and newest eligible version, restart=%i", async (restart) => {
      const { db, config, hidden, visible } = await seed(evidence);
      const observed = new Map<number, unknown>();
      const snapshot = async () => {
        const version = await db.prepare("SELECT operation, source_revision FROM record_versions WHERE uri = ?")
          .bind(`at://${X}/${REPLY}/shared`).first();
        const hold = await db.prepare("SELECT active, cursor, inactive_us FROM account_state WHERE did = ?").bind(X)
          .first<{ active: number; cursor: number; inactive_us: number }>();
        return {
          version, hold: hold && [hold.active, Number(hold.cursor), Number(hold.inactive_us)],
          hidden: await hidden(), visible: (await visible()).length,
          row: await db.prepare("SELECT cid FROM records_reply WHERE did = ?").bind(X).first(),
        };
      };
      sequence(threeChunks);
      let interrupted = false;
      let actorReads = 0, versionReads = 0, batches = 0;
      const writer: Database = { ...db, prepare(sql) {
        if (sql.includes("SELECT v.value AS did FROM")) actorReads++;
        if (sql.includes("FROM record_versions WHERE uri IN")) versionReads++;
        return db.prepare(sql);
      }, async batch(work) {
        batches++;
        const result = await db.batch(work);
        const cursor = await getLastCursor(db);
        if (cursor === 102 || cursor === 103) observed.set(cursor, await snapshot());
        if (cursor === restart && !interrupted) {
          interrupted = true;
          throw new Error("restart after commit");
        }
        return result;
      } };
      if (restart) {
        await expect(runIngestCycle(writer, config, { schemaInitialized: true })).rejects.toThrow("restart after commit");
        expect(await getLastCursor(db)).toBe(restart);
      }
      await runIngestCycle(writer, config, { schemaInitialized: true });
      expect(await getLastCursor(db)).toBe(103);
      expect(await db.prepare("SELECT did FROM records_post WHERE did = ? AND rkey = 'first'").bind(Y).first()).toBeNull();
      const lost = restart === 51 && evidence === "only row";
      const expected = (revision: 2 | 3 | 4 | null) => ({
        version: revision ? { operation: "create", source_revision: put(revision).commit.rev } : null,
        hold: [0, 52, (BASE + 90) * 1000], hidden: true, visible: 0,
        row: revision ? { cid: ({ 2: "cid103", 3: "cid53", 4: "cid104" })[revision] } : null,
      });
      expect([observed.get(102), observed.get(103)]).toEqual([expected(lost ? null : 3), expected(lost ? 2 : 3)]);
      if (!restart) expect({ actorReads, versionReads, batches }).toEqual({ actorReads: 5, versionReads: 5, batches: 3 });
      // A fresh read cannot keep using evidence which only the earlier read saw.
      await consume("scheduled", db, config, [directed(104, 4, X, Y)]);
      expect(await snapshot()).toEqual(evidence === "only row" ? expected(lost ? 2 : 3) : expected(4));
    });
  });

  it("does not grant lifecycle eligibility on a fresh read without a qualifying arrival", async () => {
    const { db, config, hidden, state } = await seed("only row");
    await consume("scheduled", db, config, threeChunks.filter((e) => e.seq <= 51));
    expect(await getLastCursor(db)).toBe(51);
    // Y is now unknown, X only has a backfill, and this read does not see the reply to Z.
    await consume("scheduled", db, config, threeChunks.filter((e) => e.seq <= 102));
    expect(await getLastCursor(db)).toBe(102);
    expect(await db.prepare("SELECT did FROM records_reply").first()).toBeNull();
    expect(await state()).toBeNull();
    expect(await hidden()).toBe(false);
  });

  it("keeps the subject confirmation if the read itself ends after the account batch", async () => {
    const { db, config, hidden, visible, state } = await seed("only row");
    sequence(threeChunks);
    await boundedCycle(db, config, { maxCandidates: 100 });
    expect(await getLastCursor(db)).toBe(102);
    const before = [await state(), await hidden(), await visible()];
    await runIngestCycle(db, config);
    expect(await getLastCursor(db)).toBe(103);
    expect([before, await state(), await hidden(), await visible()]).toEqual([[{ active: 0 }, true, []], { active: 0 }, true, []]);
    expect(await db.prepare("SELECT cid FROM records_reply").first()).toEqual({ cid: "cid53" });
  });

  it("admits the first reply to a confirmed subject in a later batch, but not in a fresh read", async () => {
    const { db, config, hidden, visible, state } = await seed("only row");
    sequence([account(2, false, 90), remove(3, Y, POST, "first"), ...fill(4), directed(53, 3, X, Y)]);
    await runIngestCycle(db, config);
    expect(await getLastCursor(db)).toBe(53);
    expect([await state(), await hidden(), await visible()]).toEqual([{ active: 0 }, true, []]);
    expect(await db.prepare("SELECT cid FROM records_reply").first()).toEqual({ cid: "cid53" });
    await consume("scheduled", db, config, [directed(54, 4, X, Y)]);
    expect(await db.prepare("SELECT cid FROM records_reply").first()).toEqual({ cid: "cid53" });
  });

  it.each(["future", "peer", "scoped", "excluded", "pds"])("does not share proposed discoveries or cache misses: %s", async (kind) => {
    const ITEM = "example.local.item";
    const { db, config, state, hidden, visible } = await start({
      collections: kind === "scoped" ? { ...subjectConfig, item: { collection: ITEM, repos: [Y] } } : subjectConfig,
      ...(kind === "excluded" ? { excludeRepos: { dids: [Y] } } : {}),
      ...(kind === "pds" ? { excludeRepos: { pds: ["blocked.test"] } } : {}),
    });
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    if (kind === "scoped") expect(await db.prepare("SELECT did FROM backfills WHERE collection = ?").bind(ITEM).first()).toEqual({ did: Y });
    if (kind === "pds") await db.batch([X, Y, ...fill(4).map((e) => e.did)].map((did) =>
      db.prepare("INSERT INTO repo_hosts (did, pds, resolved_at) VALUES (?, ?, ?)").bind(did, did === Y ? "https://blocked.test" : "https://allowed.test", Date.now())));
    const initial = directed(3, 3, X, kind === "peer" ? X : Y);
    const late = directed(54, kind === "peer" ? 4 : 2, X, Y);
    const candidate = kind === "peer" ? [] : [put(53, Y, kind === "scoped" ? ITEM : POST)];
    sequence([account(2, false, 90), initial, ...fill(4), ...candidate, late]);
    const writer: Database = { ...db, async batch(work) {
      const result = await db.batch(work);
      if (kind === "peer" && await getLastCursor(db) === 52) {
        await ingestRecords(db, [createIngestEvent({
          did: Y, rkey: "frompeer", operation: "create", collection: POST, value: {}, cid: "peer", timeUs: 1,
        })], config);
      }
      return result;
    } };
    await runIngestCycle(writer, config, { schemaInitialized: true });
    const admitted = kind === "future" || kind === "peer";
    expect(await getLastCursor(db)).toBe(54);
    expect(await db.prepare("SELECT cid FROM records_reply").first()).toEqual(admitted ? { cid: "cid54" } : null);
    expect(await state()).toEqual(admitted ? { active: 0 } : null);
    expect(await hidden()).toBe(admitted);
    expect(await visible()).toEqual([]);
  });

  it.each(["peer", "winner", "conflict", "restart", "positive restart", "missing", "filtered"])("rechecks a negative arrival when the subject changes: %s", async (kind) => {
    const { db, config, hidden, state, visible } = await start({ collections: {
      ...subjectConfig, post: { collection: POST, recordFilter: (r) => !r.reject },
    } });
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    const discover = () => ingestRecords(db, [createIngestEvent({
      did: Y, rkey: "peer", operation: "create", collection: POST, value: { reject: kind === "filtered" }, cid: "peer", timeUs: 1,
    })], config);
    const reply = directed(54, 4, X, Y);
    const peerWins = () => ingestRecords(db, [createIngestEvent({
      did: X, rkey: "shared", operation: "create", collection: REPLY, value: { subject: Y }, cid: "cid54", timeUs: reply.time_us,
      source: { id: "jetstream", epoch: "test", revision: reply.commit.rev, cursor: "54" },
    })], config, { knownDids: new Set([X, Y]) });
    const positive = kind === "positive restart";
    if (positive) await discover();
    sequence([account(2, false, 90), ...filler, reply]);
    let before, attempts = 0, writes = 0;
    const writer: Database = { ...db, prepare(sql) {
      if (sql.includes("INSERT INTO account_state")) writes++;
      return db.prepare(sql);
    }, async batch(work) {
      attempts++;
      if (attempts === 2 && kind === "conflict") await peerWins();
      const result = await db.batch(work);
      if (attempts === 1) {
        expect(await getLastCursor(db)).toBe(53);
        before = [await state(), await hidden()];
        if (kind !== "missing" && !positive) await discover();
        if (kind === "winner") await peerWins();
        if (kind.endsWith("restart")) throw new Error("restart after first checkpoint");
      }
      return result;
    } };
    const cycle = runIngestCycle(writer, config, { schemaInitialized: true });
    if (kind.endsWith("restart")) {
      await expect(cycle).rejects.toThrow("restart after first checkpoint");
      await runIngestCycle(db, config);
    } else await cycle;
    expect(await getLastCursor(db)).toBe(54);
    expect(before).toEqual(positive ? [{ active: 0 }, true] : [null, false]);
    const admitted = kind !== "missing" && kind !== "filtered";
    const held = admitted && kind !== "restart";
    expect(await db.prepare("SELECT cid FROM records_reply").first()).toEqual(admitted ? { cid: "cid54" } : null);
    expect([await state(), await hidden(), (await visible()).length]).toEqual([held ? { active: 0 } : null, held, admitted && !held ? 1 : 0]);
    expect(attempts).toBe(kind.endsWith("restart") ? 1 : kind === "conflict" ? 3 : 2);
    // A negative read rechecks the transition once per touched attempt, not
    // once per record. Positive previews have already persisted the hold.
    expect(writes).toBe(attempts);
  });

  it("retries only touched transitions and stops carrying them after admission", async () => {
    const { db, config, hidden, visible } = await start({ collections: subjectConfig });
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    const writes: number[] = [];
    let pending = 0;
    const writer: Database = { ...db, prepare(sql) {
      if (sql.includes("INSERT INTO account_state")) pending++;
      return db.prepare(sql);
    }, async batch(work) {
      const result = await db.batch(work);
      writes.push(pending);
      pending = 0;
      if (await getLastCursor(db) === 103) {
        await ingestRecords(db, [createIngestEvent({ did: Y, rkey: "peer", operation: "create", collection: POST,
          value: {}, cid: "peer", timeUs: 1 })], config);
      }
      return result;
    } };
    sequence([account(2, false, 90), ...filler, ...fill(54), put(103, "did:plc:end"),
      directed(104, 3, X, Y), ...fill(105), directed(154, 4, X, Y)]);
    await runIngestCycle(writer, config, { schemaInitialized: true });
    expect(await getLastCursor(db)).toBe(154);
    expect(writes).toEqual([1, 0, 1, 0]);
    expect(await hidden()).toBe(true);
    expect(await visible()).toEqual([]);
    expect(await db.prepare("SELECT cid FROM records_reply").first()).toEqual({ cid: "cid154" });
  });

  describe.each(["alone", "paused", "finished", "conflict"])("overlapping lifecycle checkpoints: %s", (schedule) => {
    it.each(["stale", "missing", "valid", "valid then missing", "weaker hold then stale"])("preserves the full read with a %s release", async (kind) => {
      const { db, config, hidden, visible, save } = await start({ collections: subjectConfig });
      await save(7, 1);
      await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
      const valid = kind.startsWith("valid");
      const weaker = kind === "weaker hold then stale";
      const suffix = weaker ? [account(59, false, 100), account(60, true, 130)]
        : [account(59, true, valid ? 160 : kind === "stale" ? 130 : undefined),
          ...(kind === "valid then missing" ? [account(60, true)] : [])];
      const last = 58 + suffix.length, cut = last + 50;
      sequence([account(8, false, 140), ...fill(9), put(58, "did:plc:end1"), ...suffix,
        ...fill(last + 1), put(cut, "did:plc:end2"), directed(cut + 1, 4, X, Y)]);
      const lifecycle = async () => {
        const row = await db.prepare("SELECT active, held, cursor, inactive_us FROM account_state WHERE did = ?").bind(X)
          .first<{ active: number; held: number; cursor: number; inactive_us: number | null }>();
        return row && [row.active, row.held, Number(row.cursor), row.inactive_us === null ? null : Number(row.inactive_us)];
      };
      const snapshot = async () => [await lifecycle(), await hidden(), (await visible()).length];
      let resume!: () => void, reached!: () => void;
      const wait = new Promise<void>((resolve) => { resume = resolve; });
      const paused = new Promise<void>((resolve) => { reached = resolve; });
      let peer: Promise<void> | undefined, attempts = 0, checks = 0, upserts = 0;
      const b: Database = { ...db, async batch(work) {
        const result = await db.batch(work);
        if (await getLastCursor(db) === cut) {
          expect(await lifecycle()).toEqual([1, 0, last, weaker ? (BASE + 100) * 1000 : null]);
          expect(await db.prepare("SELECT did FROM records_reply").first()).toBeNull();
          reached();
          await wait;
        }
        return result;
      } };
      const a: Database = { ...db, prepare(sql) {
        if (sql.includes("UPDATE account_state SET inactive_us")) checks++;
        if (sql.includes("INSERT INTO account_state")) upserts++;
        return db.prepare(sql);
      }, async batch(work) {
        attempts++;
        if (attempts === 3 && schedule === "conflict") { resume(); await peer; }
        const result = await db.batch(work);
        if (attempts === 1) {
          expect(await getLastCursor(db)).toBe(58);
          expect(await lifecycle()).toBeNull();
          await ingestRecords(db, [createIngestEvent({ did: Y, rkey: "peer", operation: "create", collection: POST,
            value: {}, cid: "peer", timeUs: 1 })], config);
          if (schedule !== "alone") {
            peer = runIngestCycle(b, config, { schemaInitialized: true });
            await Promise.race([paused, peer]);
            if (schedule === "finished") { resume(); await peer; }
          }
        }
        return result;
      } };
      let afterA;
      try {
        await runIngestCycle(a, config, { schemaInitialized: true });
        afterA = await snapshot();
      } finally {
        resume();
        await peer;
      }
      const expected = [[valid ? 1 : 0, valid ? 0 : 1, valid ? last : weaker ? 59 : 8, (BASE + 140) * 1000], !valid, valid ? 1 : 0];
      expect(await getLastCursor(db)).toBe(cut + 1);
      expect(attempts).toBe(schedule === "conflict" ? 4 : 3);
      expect(checks).toBe(attempts * suffix.length);
      expect(upserts).toBe(1 + (attempts - 1) * (1 + suffix.length));
      expect(await db.prepare("SELECT cid FROM records_reply").first()).toEqual({ cid: `cid${cut + 1}` });
      expect([afterA, await snapshot()]).toEqual([expected, expected]);
    });
  });

  it("reconciles an arriving hold if a peer crosses the checkpoint before our first commit", async () => {
    const { db, config, hidden, visible, save } = await start({ collections: subjectConfig });
    await save(7, 1);
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    await ingestRecords(db, [createIngestEvent({ did: Y, rkey: "peer", operation: "create", collection: POST,
      value: {}, cid: "peer", timeUs: 1 })], config);
    const prefix = [account(8, false, 140), ...fill(9), put(58, "did:plc:end1")];
    const suffix = [account(59, true, 130), ...fill(60), put(109, "did:plc:end2"), directed(110, 4, X, Y)];
    sequence([...prefix, ...suffix]);
    let ran = false;
    const writer: Database = { ...db, async batch(work) {
      if (!ran) {
        ran = true;
        sequence(prefix);
        await runIngestCycle(db, config, { schemaInitialized: true });
        expect(await getLastCursor(db)).toBe(58);
        sequence(suffix);
        await runIngestCycle(db, config, { schemaInitialized: true });
        expect(await getLastCursor(db)).toBe(110);
        expect(await visible()).toHaveLength(1);
      }
      return db.batch(work);
    } };
    await runIngestCycle(writer, config, { schemaInitialized: true });
    expect(await hidden()).toBe(true);
    expect(await visible()).toHaveLength(0);
  });

  it.each(["stale", "valid"])("covers a finished peer beyond the first admitted batch: %s", async (kind) => {
    const { db, config, hidden, visible, save } = await start({ collections: subjectConfig });
    await save(7, 1);
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    const discover = (did: string) => ingestRecords(db, [createIngestEvent({ did, rkey: "peer", operation: "create",
      collection: POST, value: {}, cid: "peer", timeUs: 1 })], config);
    const second = directed(161, 5, X, Z);
    second.commit.rkey = "second";
    sequence([account(8, false, 140), ...fill(9), put(58, "did:plc:end1"),
      account(59, true, kind === "valid" ? 160 : 130), directed(60, 4, X, Y), ...fill(61),
      account(110, true), ...fill(111), put(160, "did:plc:end2"), second]);
    let attempts = 0, afterPut;
    const writer: Database = { ...db, async batch(work) {
      const result = await db.batch(work);
      if (++attempts === 1) {
        expect(await getLastCursor(db)).toBe(58);
        await discover(Z);
        await runIngestCycle(db, config, { schemaInitialized: true });
        expect(await getLastCursor(db)).toBe(161);
        expect(await db.prepare("SELECT cursor FROM account_state WHERE did = ?").bind(X).first()).toEqual({ cursor: 110 });
        await discover(Y);
      } else if (attempts === 2) afterPut = [await hidden(), (await visible()).length];
      return result;
    } };
    await runIngestCycle(writer, config, { schemaInitialized: true });
    const expected = kind === "valid" ? [false, 2] : [true, 0];
    expect([afterPut, [await hidden(), (await visible()).length]]).toEqual([expected, expected]);
    expect(await db.prepare("SELECT inactive_us FROM account_state WHERE did = ?").bind(X).first()).toEqual({ inactive_us: (BASE + 140) * 1000 });
  });

  it("does not apply an upcoming release before its checkpoint", async () => {
    const { db, config, hidden, visible, save } = await start({ collections: subjectConfig });
    await save(7, 1);
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    sequence([account(8, false, 140), ...fill(9), put(58, "did:plc:end1"),
      account(59, true, 130), directed(60, 4, X, Y), ...fill(61), account(110, true, 160)]);
    let atPut;
    const writer: Database = { ...db, async batch(work) {
      const result = await db.batch(work);
      if (await getLastCursor(db) === 58) {
        await ingestRecords(db, [createIngestEvent({ did: Y, rkey: "peer", operation: "create", collection: POST,
          value: {}, cid: "peer", timeUs: 1 })], config);
      } else if (await getLastCursor(db) === 109) atPut = [await hidden(), (await visible()).length];
      return result;
    } };
    await runIngestCycle(writer, config, { schemaInitialized: true });
    expect(await getLastCursor(db)).toBe(110);
    expect([atPut, await hidden(), (await visible()).length]).toEqual([[true, 0], false, 1]);
  });

  it.each(["later", "different origin", "stronger", "quarantine", "fenced"])("does not replay a carry over a %s checkpoint", async (kind) => {
    const { db, config, hidden, visible, save } = await start({ collections: subjectConfig });
    await save(7, 1);
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    const quarantine = kind === "quarantine";
    sequence([account(8, false, 140), ...fill(9), put(58, "did:plc:end1"),
      account(59, !quarantine, 130), ...fill(60), put(109, "did:plc:end2"), directed(110, 4, X, Y)]);
    const inspect = () => db.prepare("SELECT active, cursor, origin_us, inactive_us, held FROM account_state WHERE did = ?").bind(X).first();
    let before;
    const writer: Database = { ...db, async batch(work) {
      const result = await db.batch(work);
      if (await getLastCursor(db) === 58) {
        await ingestRecords(db, [createIngestEvent({ did: Y, rkey: "peer", operation: "create", collection: POST,
          value: {}, cid: "peer", timeUs: 1 })], config);
        const cursor = kind === "later" ? 111 : 59;
        await db.batch(accountUpdateStatements(db, [{ did: X, cursor, timeUs: stamp(cursor).time_us, active: !quarantine,
          originUs: (BASE + (kind === "different origin" || kind === "later" ? 160 : 130)) * 1000, arriving: true }], config, "test~west"));
        if (quarantine) await db.prepare("UPDATE account_state SET held = 2 WHERE did = ?").bind(X).run();
        if (kind === "stronger") await db.prepare("UPDATE account_state SET inactive_us = ? WHERE did = ?").bind((BASE + 180) * 1000, X).run();
        if (kind === "fenced") await db.batch(jetstreamCheckpointStatements(db, config, 9, null, {
          namespace: "east-again", replaces: { namespace: "west", cursor: 58, service: EAST },
        }));
        before = await inspect();
      }
      return result;
    } };
    await runIngestCycle(writer, config, { schemaInitialized: true });
    expect(await getLastCursor(db)).toBe(kind === "fenced" ? 9 : 110);
    expect(await inspect()).toEqual(before);
    expect(await hidden()).toBe(quarantine);
    expect(await visible()).toHaveLength(quarantine || kind === "fenced" ? 0 : 1);
  });

  it.each([false, true])("carries ordered transitions through a rejected batch before a peer discovery, released=%s", async (released) => {
    const { db, config, hidden, visible, save } = await start({ collections: subjectConfig });
    await save(7, 1);
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    sequence([account(8, false, 90), account(9, true, 120), ...fill(10), put(59, "did:plc:end"),
      account(60, false, 140), directed(61, 3, X, Y), ...fill(62),
      account(111, true, released ? 160 : 130), directed(112, 4, X, Y)]);
    const writer: Database = { ...db, async batch(work) {
      const result = await db.batch(work);
      if (await getLastCursor(db) === 110) {
        expect(await db.prepare("SELECT did FROM account_state WHERE did = ?").bind(X).first()).toBeNull();
        await ingestRecords(db, [createIngestEvent({ did: Y, rkey: "peer", operation: "create", collection: POST,
          value: {}, cid: "peer", timeUs: 1 })], config);
      }
      return result;
    } };
    await runIngestCycle(writer, config, { schemaInitialized: true });
    expect(await getLastCursor(db)).toBe(112);
    const row = await db.prepare("SELECT active, cursor, inactive_us FROM account_state WHERE did = ?").bind(X)
      .first<{ active: number; cursor: number; inactive_us: number }>();
    expect([row?.active, Number(row?.cursor), Number(row?.inactive_us), await hidden(), (await visible()).length])
      .toEqual([released ? 1 : 0, released ? 111 : 60, (BASE + 140) * 1000, !released, released ? 1 : 0]);
  });

  it.each([false, true])("omits a quiet filter tombstone unless there is an eligible put, known subject=%s", async (known) => {
    const { db, config } = await start({ collections: { ...subjectConfig, reply: {
      ...subjectConfig.reply, recordFilter: (r) => !r.reject, recordFilterTombstones: false,
    } } });
    await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 1)").bind(X).run();
    const first = directed(2, 2, X, known ? X : Z);
    const last = directed(3, 3, X, X);
    const rejected = { ...last, commit: { ...last.commit, record: { subject: X, reject: true } } };
    await consume("scheduled", db, config, [first, rejected]);
    expect(await getLastCursor(db)).toBe(3);
    expect(await db.prepare("SELECT did FROM records_reply").first()).toBeNull();
    expect(await db.prepare("SELECT operation, source_revision FROM record_versions WHERE uri = ?").bind(`at://${X}/${REPLY}/shared`).first())
      .toEqual(known ? { operation: "delete", source_revision: last.commit.rev } : null);
  });

  it("checks a full batch of unknown subjects once, without projecting their puts", async () => {
    const filter = vi.fn(() => true);
    const { db, config } = await start({
      collections: { post: { collection: POST }, reply: { collection: REPLY, discover: false, subjectField: "subject", recordFilter: filter } },
    });
    await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 1)").bind(Y).run();
    let versionReads = 0, actorReads = 0;
    const traced: Database = { ...db, prepare(sql) {
      if (sql.includes("FROM record_versions WHERE uri IN")) versionReads++;
      if (sql.includes("SELECT v.value AS did FROM")) actorReads++;
      return db.prepare(sql);
    } };
    await consume("scheduled", traced, config, filler.map(({ seq, did }) => directed(seq, seq, Y, did)));
    expect(await getLastCursor(db)).toBe(53);
    expect(await db.prepare("SELECT did FROM records_reply").first()).toBeNull();
    expect(await db.prepare("SELECT uri FROM record_versions").first()).toBeNull();
    expect({ versionReads, actorReads, filters: filter.mock.calls.length }).toEqual({ versionReads: 1, actorReads: 2, filters: 50 });
  });

  it.each(["discoverable", "dependent"])("does not let %s filler change a dependent winner or hide", async (kind) => {
    for (const split of ["same", "continuous", "restart"]) for (const newer of [false, true]) {
      const { db, config, state, hidden, visible } = await start({
        collections: { post: { collection: POST }, reply: { collection: REPLY, discover: false, subjectField: "subject" } },
      });
      await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 1)").bind(Y).run();
      await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
      const fill = filler.slice(2, split === "same" ? 49 : 50).map((e) => kind === "discoverable" ? e : directed(e.seq, e.seq, Y, Y));
      const late = directed(54, newer ? 6 : 2, X, Y);
      sequence([account(3, false, 90), remove(4, X, REPLY, "shared"), directed(5, 5, X, Z), ...fill, late]);
      const version = () => db.prepare("SELECT operation, source_revision FROM record_versions WHERE uri = ?").bind(`at://${X}/${REPLY}/shared`).first();
      let before;
      const observed: Database = { ...db, async batch(work) {
        const result = await db.batch(work);
        if (await getLastCursor(db) === 53) {
          before = { version: await version(), state: await state(), hidden: await hidden() };
          if (split === "restart") throw new Error("restart before late put");
        }
        return result;
      } };
      const cycle = runIngestCycle(observed, config, { schemaInitialized: true });
      if (split === "restart") {
        await expect(cycle).rejects.toThrow("restart before late put");
        expect(await getLastCursor(db)).toBe(53);
        await runIngestCycle(db, config);
      } else await cycle;
      expect(await getLastCursor(db)).toBe(54);
      const deletion = { operation: "delete", source_revision: put(4).commit.rev };
      const hold = { state: newer ? { active: 0 } : null, hidden: newer };
      const stored = !!await db.prepare("SELECT did FROM records_reply WHERE did = ?").bind(X).first();
      expect({ version: await version(), state: await state(), hidden: await hidden(), stored, visible: (await visible()).length }, `${split} newer=${newer}`)
        .toEqual({ version: newer ? { operation: "create", source_revision: late.commit.rev } : deletion, ...hold, stored: newer, visible: 0 });
      if (split !== "same") expect(before).toEqual({ version: deletion, ...hold });
    }
  });
});

describe.each(["scheduled", "persistent"] as const)("same-batch subject discovery, %s", (mode) => {
  it.each(["absent", "rejected", "accepted"])("selects the newest eligible mutation when a subject is %s", async (kind) => {
    const subject = "did:plc:subject";
    const { db, config, hidden, visible } = await start({
      collections: { ...configuration().collections, reply: { collection: REPLY, discover: false, subjectField: "subject" } },
    });
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    const reply = put(5, X, REPLY);
    const newer = { ...reply, commit: { ...reply.commit, record: { subject } } };
    const unrelated = put(6, "did:plc:unrelated");
    const discover = kind === "absent" ? unrelated : put(6, subject, POST, kind === "rejected");
    await consume(mode, db, config, [account(3, false, 90), remove(4, X, REPLY, "r5"), newer, discover]);
    const version = () => db.prepare("SELECT operation, source_revision FROM record_versions WHERE uri = ?").bind(`at://${X}/${REPLY}/r5`).first();
    const expected = kind === "accepted" ? { operation: "create", source_revision: reply.commit.rev }
      : { operation: "delete", source_revision: put(4).commit.rev };
    expect(await version()).toEqual(expected);
    expect(await hidden()).toBe(kind === "accepted");
    const stale = { ...newer, ...stamp(7), commit: { ...newer.commit, rev: put(2).commit.rev, record: { subject: discover.did } } };
    await consume(mode, db, config, [stale]);
    expect(await getLastCursor(db)).toBe(7);
    expect(await version()).toEqual(expected);
    expect(await visible()).toEqual([]);
  });
});

describe("same-service peer discovery", () => {
  it("batches missing actor probes and reuses confirmed membership", async () => {
    const { db, config } = await start();
    let probes = 0;
    const traced: Database = { ...db, prepare(sql) {
      if (sql.includes("SELECT v.value AS did FROM")) probes++;
      return db.prepare(sql);
    } };
    const events = [...filler, ...filler.map((event) => put(event.seq + 50, event.did, REPLY))];
    await consume("persistent", traced, config, events);
    expect((await db.prepare("SELECT did FROM records_reply").all()).results).toHaveLength(50);
    expect(probes).toBe(1);
  });

  it.each(["separate", "combined", "reconnect", "conflict", "filtered"])("confirms only durable discoveries: %s", async (kind) => {
    const { db, config, visible } = await start();
    const stop = new AbortController();
    const post = put(2, X, POST, kind === "filtered");
    let raced = false;
    const peer = async () => {
      raced = true;
      const original = source.open;
      await consume("scheduled", db, config, [post]);
      source.open = original;
    };
    const writer: Database = { ...db, async batch(work) {
      // Commit between initial winner selection and the guarded projection.
      if (!raced && kind === "conflict") await peer();
      return db.batch(work);
    } };
    const starts: number[] = [];
    source.open = async function* (cursor) {
      starts.push(cursor);
      if (cursor === 1) {
        if (kind !== "conflict") await peer();
        yield post;
        if (kind === "reconnect") throw idle();
      }
      yield put(3, X, REPLY);
      stop.abort();
    };
    await runPersistent(writer, config, { signal: stop.signal, batchSize: ["combined", "conflict", "filtered"].includes(kind) ? 2 : 1 });
    expect(raced).toBe(true);
    expect(starts).toEqual(kind === "reconnect" ? [1, 2] : [1]);
    expect(await getLastCursor(db)).toBe(3);
    expect(await visible("post")).toHaveLength(kind === "filtered" ? 0 : 1);
    expect(await visible()).toHaveLength(kind === "filtered" ? 0 : 1);
  });
});

describe("ordered arrival preview", () => {
  it.each(["delete", "policy", "subject"])("carries prior %s versions across a cut", async (kind) => {
    for (const newer of [false, true]) for (const cut of [false, true]) {
      const subject = kind === "subject";
      const { db, config, state, hidden } = await start(subject ? {
        collections: { post: { collection: POST }, reply: { collection: REPLY, discover: false, subjectField: "subject" } },
      } : {});
      if (subject) await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
      const author = subject ? "did:plc:subject" : X;
      const first = kind === "policy" ? put(4, author, POST, true) : remove(4, author, POST, "r4");
      const late = put(54, author);
      late.commit.rkey = "r4";
      late.commit.rev = put(newer ? 5 : 2).commit.rev;
      const reply = put(55, X, REPLY);
      const dependent = { ...reply, commit: { ...reply.commit, record: { subject: author } } };
      sequence([account(3, false, 90), first, ...(cut ? filler.slice(1) : []), late, ...(subject ? [dependent] : [])]);
      await runIngestCycle(db, config);
      expect(await getLastCursor(db)).toBe(subject ? 55 : 54);
      expect(!!await db.prepare("SELECT did FROM records_post WHERE did = ?").bind(author).first()).toBe(newer);
      if (subject) expect(!!await db.prepare("SELECT did FROM records_reply").first()).toBe(newer);
      expect(await state(), `newer=${newer}, cut=${cut}`).toEqual(newer ? { active: 0 } : null);
      expect(await hidden()).toBe(newer);
    }
  });
});

describe("scheduled first record and account admission", () => {
  it.each([false, true])("keeps a backfill-only takedown through a cut, held lookup=%s", async (held) => {
    const { db, config, save, state, hidden, visible } = await start();
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    sequence([...(held ? [put(2, "did:plc:unknown", REPLY)] : []), account(3, false, 90), ...filler, put(54, X, REPLY)]);
    const interrupted: Database = { ...db, async batch(work) {
      if (await getLastCursor(db) === 53) throw new Error("batch two");
      return db.batch(work);
    } };
    await expect(runIngestCycle(interrupted, config, { schemaInitialized: true })).rejects.toThrow("batch two");
    expect(await getLastCursor(db)).toBe(53);
    const before = [await state(), await hidden()];
    await runIngestCycle(db, config);
    expect(await db.prepare("SELECT did FROM records_reply").first()).toEqual({ did: X });
    expect(await visible()).toEqual([]);
    expect(before).toEqual([{ active: 0 }, true]);
    await save(7, 54);
    sequence([account(8, true, 80)]);
    await runIngestCycle(db, config);
    expect(await hidden()).toBe(true);
    expect(await visible()).toEqual([]);
  });

  it("uses real validation for a later candidate and runs application checks once", async () => {
    for (const admit of [false, true]) {
      const validate = vi.fn(({ rkey }: { rkey: string }) => admit || rkey !== "r54");
      const filter = vi.fn(() => true);
      const { db, config, hidden } = await start({
        validation: { verifyCid: false },
        collections: { post: { collection: POST, validate: true, recordFilter: filter } },
      }, validate);
      sequence([account(3, false, 90), ...filler, put(54)]);
      await runIngestCycle(db, config);
      expect(await hidden()).toBe(admit);
      expect(validate).toHaveBeenCalledTimes(51);
      expect(filter).toHaveBeenCalledTimes(admit ? 51 : 50);
    }
  });

  it.each([false, true])("keeps a backfill-only hold only for an admitted dependent subject, valid=%s", async (valid) => {
    const { db, config, hidden, visible } = await start({
      collections: { post: { collection: POST }, reply: { collection: REPLY, discover: false, subjectField: "subject" } },
    });
    await db.prepare("INSERT INTO backfills (did, collection) VALUES (?, ?)").bind(X, POST).run();
    const reply = put(54, X, REPLY);
    const subject = valid ? filler[0].did : "did:plc:missing";
    const dependent = { ...reply, commit: { ...reply.commit, record: { subject } } };
    sequence([account(3, false, 90), ...filler, dependent]);
    await runIngestCycle(db, config);
    expect(await hidden()).toBe(valid);
    expect(!!await db.prepare("SELECT did FROM records_reply").first()).toBe(valid);
    expect(await visible()).toEqual([]);
  });

  it.each(["filter", "pds", "did"] as const)("does not discover an account via a %s rejection before or after a cut", async (why) => {
    for (const cut of [false, true]) {
      const { db, config, state, hidden } = await start(why === "pds" ? { excludeRepos: { pds: ["blocked.test"] } }
        : why === "did" ? { excludeRepos: { dids: [X] } } : {});
      if (why === "pds") {
        await db.batch([X, ...filler.map((e) => e.did)].map((did) =>
          db.prepare("INSERT INTO repo_hosts (did, pds, resolved_at) VALUES (?, ?, ?)").bind(did, did === X ? "https://blocked.test" : "https://allowed.test", Date.now())));
      }
      sequence([account(3, false, 90), ...(cut ? filler : []), put(54, X, POST, why === "filter")]);
      await runIngestCycle(db, config);
      expect(await getLastCursor(db)).toBe(54);
      expect(await db.prepare("SELECT 1 FROM records_post WHERE did = ?").bind(X).first()).toBeNull();
      expect(await db.prepare("SELECT 1 FROM identities WHERE did = ?").bind(X).first()).toBeNull();
      expect(await state(), `cut=${cut}`).toBeNull();
      expect(await hidden()).toBe(false);
    }
  });
});

describe("persistent discovery after reconnect", () => {
  it.each(["lost response", "peer takeover", "rejected"])("reconciles membership after %s", async (kind) => {
    const { db, config, save, visible } = await start();
    const stop = new AbortController();
    let connections = 0;
    let lost = false;
    const writer: Database = { ...db, async batch(work) {
      const result = await db.batch(work);
      if (kind !== "peer takeover" && !lost && await getLastCursor(db) === 2) {
        lost = true;
        throw new Error("lost commit response");
      }
      return result;
    } };
    const starts: number[] = [];
    source.open = async function* (cursor) {
      starts.push(cursor);
      if (++connections === 1) {
        if (kind === "peer takeover") {
          await save(7, 1);
          const original = source.open;
          sequence([put(8)]);
          await runIngestCycle(db, config);
          source.open = original;
          yield put(2, "did:plc:stale");
        } else yield put(2, X, POST, kind === "rejected");
      } else {
        yield put(cursor + 1, X, REPLY);
        stop.abort();
      }
    };
    await runPersistent(writer, config, { signal: stop.signal, batchSize: 1, flushIntervalMs: 60_000 });
    const checkpoint = kind === "peer takeover" ? 8 : 2;
    expect(starts).toEqual([1, checkpoint]);
    expect(lost).toBe(kind !== "peer takeover");
    expect(await getLastCursor(db)).toBe(checkpoint + 1);
    expect(await visible("post")).toHaveLength(kind === "rejected" ? 0 : 1);
    expect(await visible()).toHaveLength(kind === "rejected" ? 0 : 1);
  });
});

describe.each(["scheduled", "persistent"])("activation evidence, %s", (mode) => {
  it("retains a valid release followed by an unstamped activation for every split", async () => {
    for (const split of [1, 2, 0, 3]) {
      const { db, config, save, state, hidden } = await start();
      await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 1)").bind(X).run();
      await db.batch(accountUpdateStatements(db, [{ did: X, cursor: 1, timeUs: BASE * 1000, originUs: (BASE + 90) * 1000, active: false }], config));
      await save(7, 1);
      const events = [account(8, false, 95), account(9, true, 120), account(10, true)];
      const parts = split === 0 ? [events.slice(1)] : [events.slice(0, split), events.slice(split)];
      if (split === 3) {
        // Retry the whole coalesced batch after a rollback. A stopped
        // persistent writer leaves the failed final flush for restart.
        const stopped = new AbortController();
        sequence(events, stopped);
        let attempted = false;
        const rollback: Database = { ...db, async batch() { attempted = true; throw new Error("rollback"); } };
        if (mode === "scheduled") await expect(runIngestCycle(rollback, config, { schemaInitialized: true })).rejects.toThrow("rollback");
        else await runPersistent(rollback, config, { signal: stopped.signal });
        expect(attempted).toBe(true);
        expect(await getLastCursor(db)).toBe(7);
        expect(await hidden()).toBe(true);
      }
      for (const part of parts.filter((p) => p.length)) {
        const stop = new AbortController();
        sequence(part, stop);
        if (mode === "scheduled") await runIngestCycle(db, config);
        else await runPersistent(db, config, { signal: stop.signal });
      }
      expect((await getLivePosition(db, [EAST, WEST])).cursor).toBe(10);
      expect(await state(), `split=${split}`).toEqual({ active: 1 });
      expect(await hidden()).toBe(false);
      expect(await db.prepare("SELECT cursor, origin_us FROM account_state").first()).toEqual({ cursor: 10, origin_us: null });
    }
  });
});

describe.each(["scheduled", "persistent"])("discovery side effects, %s", (mode) => {
  it("does not promote deletes, scoped publishers or moderators", async () => {
    const bot = "did:plc:bot";
    const mod = "did:plc:moderator";
    const action = put(4, mod, "tools.atmo.moderation.action");
    const remove = put(2);
    const { db, config } = await start({
      collections: { ...configuration().collections, item: { collection: "example.local.item", repos: [bot] } },
      moderation: { moderators: [mod], reports: false },
      labels: { sources: [{ did: "did:plc:labeler", subjects: "known", enforce: true }] },
    });
    vi.mocked(refreshStaleIdentities).mockClear();
    const run = async (events: { seq: number }[]) => {
      const stop = new AbortController();
      sequence(events, stop);
      if (mode === "scheduled") await runIngestCycle(db, config);
      else await runPersistent(db, config, { signal: stop.signal });
    };
    const initial = [
      { ...remove, commit: { ...remove.commit, operation: "delete", record: undefined } },
      put(3, bot, "example.local.item"),
      { ...action, commit: { ...action.commit, record: { subject: X, action: "!hide", createdAt: new Date(BASE).toISOString() } } },
      put(5, "did:plc:author"),
    ];
    await run(initial);
    await run([X, bot, mod, "did:plc:author"].map((did, i) => put(i + 6, did, REPLY)));
    expect(await getLastCursor(db)).toBe(9);
    expect(await db.prepare("SELECT did FROM records_item").first()).toEqual({ did: bot });
    expect(await db.prepare("SELECT src FROM moderation_actions").first()).toEqual({ src: mod });
    expect(await db.prepare("SELECT uri FROM record_versions WHERE uri = ?").bind(`at://${X}/${POST}/r2`).first()).not.toBeNull();
    for (const table of ["records_reply", "identities", "label_backfill_queue"]) {
      const rows = (await db.prepare(`SELECT did FROM ${table}`).all<{ did: string }>()).results;
      expect(rows?.filter((row) => row.did !== "did:plc:author"), table).toEqual([]);
      if (table === "records_reply") expect(rows).toHaveLength(1);
    }
    expect(new Set(vi.mocked(refreshStaleIdentities).mock.calls.flatMap(([, dids]) => dids))).toEqual(new Set(["did:plc:author"]));
  });
});

const unstamped = (seq: number) => ({ ...put(seq), witnessed_us: undefined });
const idle = () => new Error("Connection closed due to idle timeout");
describe("proof and storage boundaries", () => {
  it("commits an unstamped metadata tail and resumes from proof without applying overlap", async () => {
    const { db, config } = await start({ excludeRepos: { dids: ["did:plc:blocked"] } });
    await db.prepare("INSERT INTO identities (did, handle, resolved_at) VALUES (?, 'old.test', 1)").bind(X).run();
    await db.prepare("UPDATE cursor SET failing_since = 1, search = ?").bind('{"peer":true}').run();
    const events = [put(2), ...Array.from({ length: 49 }, (_, i) => unstamped(i + 3)),
      { ...unstamped(52), did: "did:plc:blocked" },
      { ...stamp(53), witnessed_us: undefined, kind: "identity", did: X, identity: { did: X, handle: "new.test" } }];
    sequence(events);
    await runIngestCycle(db, config);
    expect(await getLivePosition(db, [EAST, WEST])).toMatchObject({ cursor: 53, witnessedSeq: 2, failingSince: null, search: null });
    expect(await db.prepare("SELECT handle FROM identities WHERE did = ?").bind(X).first()).toEqual({ handle: "new.test" });
    sequence([...events, put(54)]);
    await runIngestCycle(db, config);
    expect((await getIngestDiagnostics(db)).find((r) => r.category === "excluded_repository")?.total).toBe(1);
    expect(await getLivePosition(db, [EAST, WEST])).toMatchObject({ cursor: 54, witnessedSeq: 54, failingSince: null });
  });
  it("does not reread its own unstamped tail after a count cut", async () => {
    const { db, config } = await start();
    const starts: number[] = [];
    source.open = async function* (cursor) {
      starts.push(cursor);
      for (let seq = cursor + 1; seq <= 61; seq++) yield seq === 2 ? put(seq) : unstamped(seq);
    };
    await boundedCycle(db, config, { maxCandidates: 60, maxReads: 2 });
    expect(starts).toEqual([1]);
    expect(await getLivePosition(db, [EAST, WEST])).toMatchObject({ cursor: 61, witnessedSeq: 2 });
    expect((await getIngestDiagnostics(db)).find((r) => r.category === "superseded")?.total ?? 0).toBe(0);
  });
  it.each([true, false])("checkpoints a persistent midstream tail, mixed=%s", async (mixed) => {
    const { db, config } = await start();
    const stop = new AbortController();
    let mid;
    source.open = async function* () {
      yield mixed ? put(2) : unstamped(2);
      for (let seq = 3; seq <= 6; seq++) yield unstamped(seq);
      mid = await getLivePosition(db, [EAST, WEST]);
      stop.abort();
    };
    await runPersistent(db, config, { signal: stop.signal, batchSize: 5 });
    expect(mid).toMatchObject({ cursor: 6, witnessedSeq: mixed ? 2 : 1 });
    expect(await getLastCursor(db)).toBe(6);
  });
  it.each(["gap", "unverified", "healthy"])("only a proven quiet recovery ends the failure clock: %s", async (kind) => {
    const { db, config } = await start();
    if (kind === "gap") {
      sequence([unstamped(2)]);
      await runIngestCycle(db, config);
    }
    await db.prepare("UPDATE cursor SET failing_since = 1, search = ?").bind('{"peer":true}').run();
    const urls: string[] = [];
    source.open = async function* (_, url) {
      urls.push(url);
      if (kind !== "unverified") yield put(1);
      if (kind === "gap") yield unstamped(2);
      throw idle();
    };
    await runIngestCycle(db, config);
    expect(urls).toEqual([EAST]);
    expect(await getLivePosition(db, [EAST, WEST])).toMatchObject(kind === "healthy"
      ? { failingSince: null, search: null } : { failingSince: 1, search: { peer: true } });
  });
  it("records slow persistent unstamped traffic even when the connection ends idle", async () => {
    const { db, config } = await start();
    const stop = new AbortController();
    let connections = 0;
    source.open = async function* () {
      if (++connections > 1) { stop.abort(); return; }
      yield unstamped(2);
      throw idle();
    };
    await runPersistent(db, config, { signal: stop.signal });
    expect(await getLivePosition(db, [EAST, WEST])).toMatchObject({ cursor: 2, witnessedSeq: 1, failingSince: expect.any(Number) });
  });
  it.each(["scheduled", "persistent"])("probes after sustained malformed traffic, not a healthy quiet reconnect: %s", async (mode) => {
    for (const bad of [false, true]) {
      const { db, config } = await start();
      sequence([put(2)]);
      await runIngestCycle(db, config);
      await db.prepare("UPDATE cursor SET failing_since = 1").run();
      const stop = new AbortController();
      const urls: string[] = [];
      source.open = async function* (_, url) {
        urls.push(url);
        if (url === WEST) throw new Error("offline peer");
        if (urls.length > 1) { stop.abort(); return; }
        yield put(2);
        if (bad) yield unstamped(3);
        throw idle();
      };
      if (mode === "scheduled") await runIngestCycle(db, config);
      else await runPersistent(db, config, { signal: stop.signal });
      expect(urls.includes(WEST)).toBe(bad);
      expect(await getLivePosition(db, [EAST, WEST])).toMatchObject({
        service: EAST, cursor: bad ? 3 : 2, witnessedSeq: 2, failingSince: bad ? 1 : null,
      });
    }
  });

  it("stores the last unstamped proof-only frame after a held dependent lookup", async () => {
    const { db, config } = await start();
    const profile = "app.bsky.actor.profile";
    sequence([put(2, X, REPLY), put(3, X, profile), ...[4, 5].map((n) => ({ ...put(n, X, profile), witnessed_us: undefined }))]);
    await runIngestCycle(db, config);
    expect(await getLivePosition(db, [EAST, WEST])).toMatchObject({ cursor: 5, witnessedSeq: 3 });
    expect(await db.prepare("SELECT did FROM identities").first()).toBeNull();
  });

  it("keeps the active namespace on a public cursor save", async () => {
    const { db, config, save } = await start();
    await save(7, 1);
    await saveCursor(db, 8, config.orderedSource);
    expect(await db.prepare("SELECT epoch, cursor FROM source_position").first()).toEqual({ epoch: "test~west", cursor: "8" });
  });
});

describe.each([false, true])("fresh persistent start, pooled=%s", (pooled) => {
  it.each(["persistent", "advanced", "scheduled"])("dials the actual winner after a stale empty read, winner=%s", async (winner) => {
    const advanced = winner === "advanced";
    vi.useFakeTimers({ toFake: ["Date"], now: BASE });
    const db = createTestDb();
    const config = configuration({ jetstreams: pooled ? [EAST, WEST] : [EAST] });
    await initSchema(db, config);
    const first = new AbortController(), delayed = new AbortController();
    const bridge = BASE * 1000 - 10_000_000;
    const starts: unknown[] = [];
    const published = () => db.prepare("SELECT epoch, cursor FROM source_position").first();
    source.open = async function* (cursor, url) {
      starts.push([cursor, url, await getLastCursor(db), await published()]);
      if (starts.length === 1) {
        if (winner === "scheduled") throw idle();
        if (advanced) yield put(1);
        first.abort();
        return;
      }
      if (advanced && cursor === 1) yield put(2, X, REPLY);
      if (!advanced && cursor === bridge) yield put(1);
      delayed.abort();
    };
    let raced = false;
    const writer: Database = { ...db, prepare(sql) {
      const statement = db.prepare(sql);
      if (!sql.includes("SELECT c.time_us, c.witnessed_seq")) return statement;
      return { ...statement, bind: (...values) => {
        const bound = statement.bind(...values);
        return { ...bound, first: async <T,>() => {
          const snapshot = await bound.first<T>();
          if (!raced) {
            raced = true;
            if (winner === "scheduled") await runIngestCycle(db, config, { schemaInitialized: true });
            else await runPersistent(db, config, { signal: first.signal });
            vi.setSystemTime(BASE + 60_000);
          }
          return snapshot;
        } };
      } };
    } };
    await runPersistent(writer, config, { signal: delayed.signal });
    const dial = (n: number) => [n, EAST, n, { epoch: "test", cursor: String(n) }];
    // A scheduled starter pins the lower bound but publishes no source
    // position on an empty read. The persistent starter must seed the winner.
    expect(starts).toEqual([winner === "scheduled" ? [bridge, EAST, bridge, null] : dial(bridge), dial(advanced ? 1 : bridge)]);
    expect(await getLastCursor(db)).toBe(advanced ? 2 : 1);
    expect(await published()).toEqual({ epoch: "test", cursor: advanced ? "2" : "1" });
    expect(await db.prepare("SELECT did FROM records_post").first()).toEqual({ did: X });
    if (advanced) expect(await db.prepare("SELECT did FROM records_reply").first()).toEqual({ did: X });
  });
});

it("rolls back the persistent bridge with ordered publication before any dial", async () => {
  const db = createTestDb();
  const config = configuration({ jetstreams: [EAST] });
  await initSchema(db, config);
  const stop = new AbortController();
  let pulls = 0, pinning = false;
  source.open = async function* () { pulls++; stop.abort(); };
  const broken: Database = { ...db, prepare(sql) {
    if (sql.includes("INSERT INTO cursor") && sql.includes("DO NOTHING")) pinning = true;
    return db.prepare(sql);
  }, async batch(work) {
    if (!pinning) return db.batch(work);
    expect(work).toHaveLength(2);
    // Fail inside the real transaction after both statements have run.
    return db.batch([...work, db.prepare("UPDATE cursor SET time_us = NULL WHERE id = 1")]);
  } };
  await expect(runPersistent(broken, config, { signal: stop.signal })).rejects.toThrow(/not.null/i);
  expect(pulls).toBe(0);
  expect(await getLastCursor(db)).toBeNull();
  expect(await db.prepare("SELECT cursor FROM source_position").first()).toBeNull();
});

it("uses the winner's bridge if two pinned invocations start together", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: BASE });
  const db = createTestDb();
  const config = configuration({ jetstreams: [EAST] });
  await initSchema(db, config);
  const earlier = BASE * 1000 - 70_000_000;
  const racing: Database = { ...db, prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes("INSERT INTO cursor") || !sql.includes("DO NOTHING")) return statement;
    return { ...statement, bind: (...values) => {
      const bound = statement.bind(...values);
      return { ...bound, run: async () => {
        await db.prepare(sql).bind(earlier, earlier, BASE - 60_000).run();
        return bound.run();
      } };
    } };
  } };
  const starts: number[] = [];
  source.open = async function* (cursor) { starts.push(cursor); yield put(1); };
  await runIngestCycle(racing, config, { schemaInitialized: true });
  expect(starts).toEqual([earlier]);
  expect(await getLastCursor(db)).toBe(1);
});

it("fixes the first pinned start before a rollback even when the clock advances", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: BASE });
  const db = createTestDb();
  const config = configuration({ jetstreams: [EAST] });
  await initSchema(db, config);
  const starts: number[] = [];
  let writing = false;
  source.open = async function* (cursor) {
    starts.push(cursor);
    if (cursor - 10_000_000 <= BASE * 1000) yield put(1);
    writing = true;
  };
  const broken: Database = { ...db, batch: (work) => writing ? Promise.reject(new Error("rollback")) : db.batch(work) };
  await expect(runIngestCycle(broken, config, { schemaInitialized: true })).rejects.toThrow("rollback");
  const saved = await getLastCursor(db);
  vi.setSystemTime(BASE + 60_000);
  await runIngestCycle(db, config);
  expect(starts).toEqual([BASE * 1000 - 10_000_000, BASE * 1000 - 10_000_000]);
  expect(saved).toBe(starts[0]);
  expect(await getLastCursor(db)).toBe(1);
  expect(await db.prepare("SELECT did FROM records_post").first()).toEqual({ did: X });
});
