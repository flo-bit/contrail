import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDb, makeEvent, TEST_CONFIG } from "./helpers";
import {
  ingestRecords,
  initSchema,
  queryRecords,
  resolveConfig,
} from "../src/index";
import { labelBackfillEnqueueStatements, moderationSourcesFingerprint } from "../src/core/moderation";
import { getMeta } from "../src/core/db/meta";
import { runLabelBackfillQueue, runPersistentModeration } from "../src/core/moderation-sync";
import type { Database } from "../src/index";

const src = "did:plc:external";
const did = "did:plc:test";
const label = { src, uri: did, val: "!hide", cts: "2026-01-01T00:00:00Z" };

function policy(values: string[]) {
  return resolveConfig({
    ...TEST_CONFIG,
    profiles: [],
    logger: { log() {}, warn() {}, error() {} },
    labels: {
      sources: [{ did: src, endpoint: "https://labels.example", subjects: "known", enforce: true, values }],
    },
  });
}

async function setup(values: string[]) {
  const db = createTestDb();
  const config = policy(values);
  await initSchema(db, config);
  await ingestRecords(db, [makeEvent()], config);
  await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 0)").bind(did).run();
  return { db, config };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function delayedFetch() {
  const started = deferred<void>();
  const response = deferred<Response>();
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockImplementationOnce(() => { started.resolve(); return response.promise; })
    .mockImplementation(async () => Response.json({ labels: [label] }));
  return { started: started.promise, response, fetch };
}

async function queue(db: Database) {
  return db.prepare("SELECT * FROM label_backfill_queue WHERE src = ? AND did = ?").bind(src, did).first<any>();
}

async function visible(db: Database, config: ReturnType<typeof policy>) {
  return (await queryRecords(db, config, { collection: "event" })).records.length;
}

async function storedLabels(db: Database) {
  return (await db.prepare("SELECT val, neg FROM labels WHERE src = ?").bind(src).all()).results;
}

afterEach(() => vi.restoreAllMocks());

describe("label backfill queue", () => {
  it("includes scope in policy changes without invalidating existing default fingerprints", () => {
    const config = policy(["!hide"]);
    const original = moderationSourcesFingerprint(config);
    expect(JSON.parse(original).sources[0]).toEqual({ did: src, enforce: true, values: ["!hide"], known: true });
    config.labels!.sources[0]!.scope = "accounts";
    expect(moderationSourcesFingerprint(config)).not.toBe(original);
  });

  it("seeds existing authors in bounded pages and queries only bare DIDs, including bulk imports", async () => {
    const db = createTestDb();
    const config = policy(["!hide"]);
    const initial = { ...config, labels: undefined };
    await initSchema(db, initial);
    const event = (id: string) => makeEvent({ uri: `at://did:plc:${id}/community.lexicon.calendar.event/abc` });
    await ingestRecords(db, [event("a"), event("b")], initial);
    await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 0)").bind("did:plc:c").run();
    const source = config.labels!.sources[0]!;
    source.scope = "accounts";
    source.backfill = false;
    await initSchema(db, config);
    const requested: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const patterns = new URL(String(input)).searchParams.getAll("uriPatterns");
      requested.push(...patterns);
      const uri = patterns[0]!;
      return Response.json({ labels: [
        { ...label, uri }, { ...label, uri: `at://${uri}/com.example.record/abc` },
        { ...label, uri: "did:plc:unknown" },
      ] });
    });
    await runLabelBackfillQueue(db, config, undefined, 1);
    expect(requested).toEqual(["did:plc:c"]);
    for (let i = 0; i < 3; i++) await runLabelBackfillQueue(db, config, undefined, 1);
    expect(requested).toEqual(["did:plc:c", "did:plc:a"]);
    expect(await visible(db, config)).toBe(1);
    // Same bulk projection used by Alluvium, behind the seed cursor.
    await ingestRecords(db, [event("0")], config, { freshBulkLoad: true });
    for (let i = 0; i < 10; i++) await runLabelBackfillQueue(db, config, undefined, 1);
    expect(await getMeta(db, `label_account_seed:${src}`)).toBe("done");
    expect(requested.sort()).toEqual(["did:plc:0", "did:plc:a", "did:plc:b", "did:plc:c"]);
    expect((await db.prepare("SELECT uri FROM labels ORDER BY uri").all()).results)
      .toEqual(requested.map((uri) => ({ uri })));
    expect(await visible(db, config)).toBe(0);
  });

  it("rejects unsupported scope instead of silently ingesting record labels", () => {
    expect(() => resolveConfig({ ...TEST_CONFIG, labels: { sources: [{ did: src, scope: "account" as never }] } }))
      .toThrow(/scope/);
  });

  it("seeks past prolific authors, shares resolution, and resumes by table after config changes", async () => {
    const db = createTestDb();
    const config = policy(["!hide"]);
    config.labels!.sources[0]!.scope = "accounts";
    const initial = { ...config, labels: undefined };
    await initSchema(db, initial);
    const events = ["a", "b", "c", "d"].flatMap((actor) => Array.from({ length: 10 }, (_, i) =>
      makeEvent({ uri: `at://did:plc:${actor}/community.lexicon.calendar.event/${i}` })));
    await ingestRecords(db, events, initial, { freshBulkLoad: true });
    await initSchema(db, config);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ labels: [] }));
    const sql = vi.spyOn(db, "prepare");
    for (let i = 0; i < 3; i++) await runLabelBackfillQueue(db, config, undefined, 2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sql.mock.calls.filter(([s]) => /FROM labeler_cursors/.test(s))).toHaveLength(1);
    const added = resolveConfig({ ...config, collections: { ...config.collections, another: { collection: "com.example.another" } } });
    await initSchema(db, added);
    await runLabelBackfillQueue(db, added, undefined, 2);
    expect(fetch).toHaveBeenCalledTimes(4);
    // Deleting a source must invalidate its completed marker. Existing queue
    // checkpoints survive, but the new author needs a first lookup.
    for (let i = 0; i < 3; i++) await runLabelBackfillQueue(db, added);
    expect(await getMeta(db, `label_account_seed:${src}`)).toBe("done");
    await initSchema(db, initial);
    await ingestRecords(db, [makeEvent()], initial);
    await initSchema(db, config);
    for (let i = 0; i < 5; i++) await runLabelBackfillQueue(db, config);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect((await queue(db)).completed).toBe(1);
  });

  it("finishes each source independently, including a bounded gap recheck", async () => {
    const db = createTestDb();
    const config = policy(["!hide"]);
    const initial = { ...config, labels: undefined };
    await initSchema(db, initial);
    await ingestRecords(db, [makeEvent(), makeEvent({ uri: "at://did:plc:other/community.lexicon.calendar.event/a" })], initial);
    const first = config.labels!.sources[0]!;
    first.scope = "accounts";
    const second = "did:plc:second";
    config.labels!.sources.push({ ...first, did: second });
    await initSchema(db, config);
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      fetched.push(new URL(String(input)).searchParams.get("sources")!);
      return Response.json({ labels: [] });
    });
    for (let i = 0; i < 10; i++) await runLabelBackfillQueue(db, config);
    expect(fetched).toEqual([src, src, second, second]);
    const key = `label_recheck:${second}`;
    await db.prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, ?)").bind(key, JSON.stringify(["test", ""])).run();
    await runLabelBackfillQueue(db, config, undefined, 1);
    expect(fetched).toHaveLength(5);
    expect(await getMeta(db, key)).not.toBeNull();
    for (let i = 0; i < 3; i++) await runLabelBackfillQueue(db, config, undefined, 1);
    expect(await getMeta(db, key)).toBeNull();
    expect(fetched.slice(4)).toEqual([second, second]);
  });

  it("continues through empty persistent seed pages without sleeping", async () => {
    const db = createTestDb();
    const config = policy(["!hide"]);
    config.labels!.sources[0]!.scope = "accounts";
    const initial = { ...config, labels: undefined };
    await initSchema(db, initial);
    await ingestRecords(db, [makeEvent()], initial);
    await initSchema(db, config);
    const controller = new AbortController();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      controller.abort();
      return Response.json({ labels: [] });
    });
    const timeout = setTimeout(() => controller.abort(), 1500);
    try {
      await runPersistentModeration(db, config, { signal: controller.signal, idleMs: 30_000 });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { clearTimeout(timeout); }
  });

  it("does not seed an exact-repo publisher from its record or scoped backfill alone", async () => {
    const db = createTestDb();
    const base = policy(["!hide"]);
    const config = resolveConfig({
      ...base,
      collections: {
        ...base.collections,
        scoped: { collection: "com.example.scoped", repos: [did] },
      },
    });
    config.labels!.sources[0]!.scope = "accounts";
    await initSchema(db, config);
    await ingestRecords(db, [makeEvent({ uri: `at://${did}/com.example.scoped/a`, collection: "com.example.scoped" })], config);
    await db.prepare("INSERT INTO backfills (did, collection, completed) VALUES (?, ?, 1), (?, ?, 1) ON CONFLICT DO NOTHING")
      .bind(did, "com.example.scoped", "did:plc:ordinary", "community.lexicon.calendar.event").run();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ labels: [] }));
    for (let i = 0; i < 6; i++) await runLabelBackfillQueue(db, config);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await queue(db)).toBeNull();
    expect((await db.prepare("SELECT did FROM label_backfill_queue").all()).results).toEqual([{ did: "did:plc:ordinary" }]);
  });

  it("keeps record wildcard queries and record labels when scope is omitted", async () => {
    const { db, config } = await setup(["!hide"]);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      labels: [{ ...label, uri: makeEvent().uri }],
    }));
    await runLabelBackfillQueue(db, config);
    expect(new URL(String(fetch.mock.calls[0]![0])).searchParams.getAll("uriPatterns"))
      .toEqual([did, `at://${did}/*`]);
    expect(await visible(db, config)).toBe(0);
  });

  it("preserves a first-identity reset, including an unchanged null cursor", async () => {
    const { db, config } = await setup(["!hide"]);
    const delayed = delayedFetch();
    const work = runLabelBackfillQueue(db, config);
    await delayed.started;
    const before = await queue(db);
    await db.prepare("DELETE FROM identities WHERE did = ?").bind(did).run();
    await db.batch([
      ...labelBackfillEnqueueStatements(db, [did], config, true),
      db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 0)").bind(did),
    ]);
    const reset = await queue(db);
    expect(reset.generation).toBe(before.generation + 1);
    expect(reset.cursor).toBeNull();
    delayed.response.resolve(Response.json({ labels: [label] }));
    await work;
    expect(await queue(db)).toEqual(reset);
    await runLabelBackfillQueue(db, config);
    expect((await queue(db)).completed).toBe(1);
    expect(await visible(db, config)).toBe(0);
  });

  it("does not overwrite a newer worker's checkpoint on late completion", async () => {
    const { db, config } = await setup(["!hide"]);
    const first = deferred<Response>();
    const second = deferred<Response>();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => { firstStarted.resolve(); return first.promise; })
      .mockImplementationOnce(() => { secondStarted.resolve(); return second.promise; });
    const oldWork = runLabelBackfillQueue(db, config);
    await firstStarted.promise;
    const newWork = runLabelBackfillQueue(db, config);
    await secondStarted.promise;
    second.resolve(Response.json({ labels: [label], cursor: "page2" }));
    await newWork;
    const advanced = await queue(db);
    first.resolve(Response.json({ labels: [] }));
    await oldWork;
    expect(await queue(db)).toEqual(advanced);
    expect(advanced.cursor).toBe("page2");
    expect(await visible(db, config)).toBe(0);
  });

  it("checkpoints successful pages and backs off current failures", async () => {
    const { db, config } = await setup(["!hide"]);
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => { throw new Error("temporary failure"); })
      .mockImplementationOnce(async () => Response.json({ labels: [label], cursor: "page2" }))
      .mockImplementationOnce(async () => Response.json({ labels: [] }));
    await runLabelBackfillQueue(db, config);
    const failed = await queue(db);
    expect(failed.retries).toBe(1);
    expect(failed.next_attempt_at).toBeGreaterThan(Date.now());
    await db.prepare("UPDATE label_backfill_queue SET next_attempt_at = 0").run();
    await runLabelBackfillQueue(db, config);
    const page = await queue(db);
    expect(page.cursor).toBe("page2");
    expect(page.completed).toBe(0);
    expect(page.generation).toBe(failed.generation + 1);
    await runLabelBackfillQueue(db, config);
    expect((await queue(db)).completed).toBe(1);
    expect((await queue(db)).retries).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(await visible(db, config)).toBe(0);
  });

  it("restarts a rejected cursor and recovers historical hide labels", async () => {
    const { db, config } = await setup(["!hide"]);
    await db.prepare("UPDATE label_backfill_queue SET cursor = 'expired'").run();
    const before = await queue(db);
    const cursors: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const cursor = new URL(String(input)).searchParams.get("cursor");
      cursors.push(cursor);
      return cursor === "expired"
        ? Response.json({ error: "InvalidCursor" }, { status: 400 })
        : Response.json({ labels: [label] });
    });
    await runLabelBackfillQueue(db, config);
    expect(await queue(db)).toMatchObject({
      cursor: null, completed: 0, retries: 1, generation: before.generation + 1,
    });
    expect((await queue(db)).next_attempt_at).toBeGreaterThan(Date.now());
    expect(await storedLabels(db)).toEqual([]);
    await db.prepare("UPDATE label_backfill_queue SET next_attempt_at = 0").run();
    await runLabelBackfillQueue(db, config);
    expect(cursors).toEqual(["expired", null]);
    expect(await queue(db)).toMatchObject({ cursor: null, completed: 1, retries: 0 });
    expect(await visible(db, config)).toBe(0);
  });

  it.each([
    [429, "RateLimitExceeded"],
    [500, "InternalServerError"],
    [500, "InvalidCursor"],
    [400, "InvalidRequest"],
    [400, null],
  ] as const)("retains a cursor for other HTTP failures (%s, %s)", async (status, error) => {
    const { db, config } = await setup(["!hide"]);
    await db.prepare("UPDATE label_backfill_queue SET cursor = 'page2'").run();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => error
      ? Response.json({ error }, { status })
      : new Response("not JSON", { status }));
    await runLabelBackfillQueue(db, config);
    expect(await queue(db)).toMatchObject({ cursor: "page2", completed: 0, retries: 1 });
    expect((await queue(db)).next_attempt_at).toBeGreaterThan(Date.now());
  });

  it("does not reset a newer worker's checkpoint for a stale invalid cursor", async () => {
    const { db, config } = await setup(["!hide"]);
    await db.prepare("UPDATE label_backfill_queue SET cursor = 'expired'").run();
    const delayed = delayedFetch();
    const oldWork = runLabelBackfillQueue(db, config);
    await delayed.started;
    await runLabelBackfillQueue(db, config);
    const advanced = await queue(db);
    delayed.response.resolve(Response.json({ error: "InvalidCursor" }, { status: 400 }));
    await oldWork;
    expect(await queue(db)).toEqual(advanced);
  });

  it("adds a generation column to pre-existing queues on schema init", async () => {
    const db = createTestDb();
    await db.prepare(`CREATE TABLE label_backfill_queue (
      src TEXT NOT NULL, did TEXT NOT NULL, cursor TEXT, completed INTEGER NOT NULL DEFAULT 0,
      retries INTEGER NOT NULL DEFAULT 0, next_attempt_at BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (src, did)
    )`).run();
    await db.prepare("INSERT INTO label_backfill_queue (src, did, cursor, retries) VALUES (?, ?, ?, ?)")
      .bind(src, did, "saved-page", 3).run();
    await initSchema(db, TEST_CONFIG);
    expect(await queue(db)).toMatchObject({ cursor: "saved-page", retries: 3, generation: 0 });
  });
});
