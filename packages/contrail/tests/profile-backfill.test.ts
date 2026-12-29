import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDb, TEST_POSTGRES } from "./helpers";
import { getLastCursor, ingestRecords, initSchema, resolveActor, resolveConfig, resolveProfiles, runPersistent, type Database, type IngestEvent } from "../src/index";
import { backfillProfiles, drainActorWork } from "../src/core/profile-backfill";
import { newAuthorStatements } from "../src/core/actor-work";

const profile = "com.example.profile";
const post = "com.example.post";
const did = "did:plc:a";
const pds = "https://pds.example";
const config = resolveConfig({
  namespace: "ex", profiles: [{ collection: profile, shortName: "profile" }],
  collections: { post: { collection: post }, scoped: { collection: "com.example.scoped", repos: ["did:plc:scoped"] } },
  excludeRepos: { dids: ["did:plc:blocked"] },
});
const record = (author = did, collection = post, op: IngestEvent["operation"] = "create"): IngestEvent => ({
  did: author, collection, operation: op, uri: `at://${author}/${collection}/self`, rkey: "self",
  time_us: 1, indexed_at: 1, cid: op === "delete" ? null : "live", record: op === "delete" ? null : "{}",
  source: { id: "jetstream", time_us: 1, cursor: "1", revision: "1" },
});
let db: Database;
const read = () => db.prepare("SELECT did, cid FROM records_profile ORDER BY did").all().then(r => r.results);
const answer = () => Response.json({ cid: "fetched", value: { $type: profile, displayName: "Name" } });
function network(get: (did: string) => Response | Promise<Response>) {
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input);
    const actor = url.searchParams.get("identifier");
    if (actor) return Response.json({ did: actor, handle: `${actor.slice(8)}.test`, pds });
    return get(url.searchParams.get("repo")!);
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
beforeEach(async () => { db = createTestDb(); await initSchema(db, config); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("repairs only admitted authors and resumes after transient failures without refetching successes or absence", async () => {
  await ingestRecords(db, [record(), record("did:plc:b"), record("did:plc:c"), record("did:plc:blocked"),
    record("did:plc:scoped", "com.example.scoped")], config);
  const fetcher = network(actor => actor === did ? answer() : actor === "did:plc:b"
    ? Response.json({ error: "RecordNotFound" }, { status: 400 }) : new Response("error", { status: 503 }));
  expect(await backfillProfiles(db, config)).toMatchObject({ authors: 3, missing: 1, fetched: 1, failed: 1 });
  expect(fetcher).toHaveBeenCalledTimes(6);
  const retry = network(answer);
  expect(await backfillProfiles(db, config)).toMatchObject({ fetched: 1, failed: 0 });
  expect(retry).toHaveBeenCalledTimes(1);
  expect(await read()).toEqual([{ did, cid: "fetched" }, { did: "did:plc:c", cid: "fetched" }]);
});

it.each(["update", "delete"] as const)("loses to an in-flight live %s and never resurrects on retry", async op => {
  await ingestRecords(db, [record()], config);
  const fetcher = network(async () => {
    await ingestRecords(db, [record(did, profile, op)], config);
    return answer();
  });
  await backfillProfiles(db, config);
  await backfillProfiles(db, config);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(await read()).toEqual(op === "delete" ? [] : [{ did, cid: "live" }]);
});

it("queues a previously resolved author, but not a cached absence or tombstone", async () => {
  const fetcher = vi.fn(async () => Response.json({ did, pds, handle: "existing.test" }));
  vi.stubGlobal("fetch", fetcher);
  expect(await resolveActor(db, "existing.test", config)).toBe(did);
  const absent = "did:plc:absent";
  const deleted = "did:plc:deleted";
  network(() => Response.json({ error: "RecordNotFound" }, { status: 400 }));
  await resolveProfiles(db, config, [absent]);
  await ingestRecords(db, [record(deleted, profile, "delete")], config);
  const authors = [did, absent, deleted];
  await ingestRecords(db, authors.map(author => record(author)), config, {
    admittedStatements: () => newAuthorStatements(db, config, authors),
  });
  expect((await db.prepare("SELECT did FROM actor_work").all()).results).toEqual([{ did }]);
  const pdsFetch = network(answer);
  await drainActorWork(db, config, Date.now() + 5000);
  expect(pdsFetch).toHaveBeenCalledTimes(1);
  expect(await read()).toEqual([{ did, cid: "fetched" }]);
});

async function backlog(count: number) {
  const dids = Array.from({ length: count }, (_, i) => `did:plc:author${i}`);
  for (let i = 0; i < count; i += 50) {
    const page = dids.slice(i, i + 50);
    await db.batch(page.map(author => db.prepare("INSERT INTO identities(did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind(author, `${author.slice(8)}.test`, pds, Date.now())));
    await db.batch(newAuthorStatements(db, config, page));
  }
}

it.runIf(TEST_POSTGRES)("checkpoints a live author batch after ANALYZE with unrelated JSON metadata", async () => {
  await db.batch(Array.from({ length: 200 }, (_, i) => db.prepare(
    "INSERT INTO _contrail_meta(key, value) VALUES (?, '{}')",
  ).bind(`unrelated:${i}`)));
  await db.prepare("ANALYZE _contrail_meta").run();
  network(answer);
  const controller = new AbortController();
  const stop = setTimeout(() => controller.abort(), 5_000);
  try {
    await runPersistent(db, config, {
      batchSize: 50, signal: controller.signal, flushIntervalMs: 60_000,
      createSubscription: () => ({ cursor: 0, async *[Symbol.asyncIterator]() {
        for (let seq = 1; seq <= 50; seq++) yield {
          kind: "commit", seq, time_us: seq, did: `did:plc:new${seq}`,
          commit: { collection: post, rev: String(seq), operation: "create", rkey: "self", cid: `c${seq}`, record: {} },
        };
        controller.abort();
      } }),
    });
  } finally { clearTimeout(stop); }
  expect(await getLastCursor(db)).toBe(50);
  expect((await db.prepare("SELECT did FROM records_post").all()).results).toHaveLength(50);
}, 15_000);

it.each(["queue", "repair"])("isolates an oversized response and a PostgreSQL-invalid record during %s", async mode => {
  const authors = [did, "did:plc:bad", "did:plc:large", "did:plc:z"];
  await ingestRecords(db, authors.map(author => record(author)), config);
  network(author => {
    if (author === "did:plc:large") return Response.json({ cid: "huge", value: { text: "x".repeat(3_000_000) } });
    if (author === "did:plc:bad" && TEST_POSTGRES) return Response.json({ cid: "nul", value: { text: "a\u0000b" } });
    return answer();
  });
  const bad = TEST_POSTGRES ? ["did:plc:bad", "did:plc:large"] : ["did:plc:large"];
  if (mode === "queue") {
    await db.batch(newAuthorStatements(db, config, authors));
    await drainActorWork(db, config, Date.now() + 10_000);
    expect((await db.prepare("SELECT did, attempts FROM actor_work ORDER BY did").all()).results)
      .toEqual(bad.map(did => ({ did, attempts: 1 })));
  } else {
    expect(await backfillProfiles(db, config)).toMatchObject({ failed: bad.length, fetched: authors.length - bad.length });
  }
  expect(await read()).toEqual(authors.filter(author => !bad.includes(author)).map(did => ({ did, cid: "fetched" })));
  network(answer);
  expect(await backfillProfiles(db, config)).toMatchObject({ failed: 0, fetched: bad.length });
});

it("propagates a storage outage without spending queue attempts or reporting repair success", async () => {
  await backlog(3);
  await ingestRecords(db, [record("did:plc:author0")], config);
  network(answer);
  const offline: Database = { ...db, prepare: sql => db.prepare(sql), batch: async () => { throw new Error("connection lost"); } };
  await expect(drainActorWork(offline, config, Date.now() + 5000)).rejects.toThrow("connection lost");
  await expect(backfillProfiles(offline, config)).rejects.toThrow("connection lost");
  await db.prepare("UPDATE identities SET handle = NULL").run();
  const failingSave: Database = { ...offline, prepare(sql) {
    if (sql.startsWith("UPDATE identities")) throw new Error("write timeout");
    return db.prepare(sql);
  } };
  await expect(drainActorWork(failingSave, config, Date.now() + 5000)).rejects.toThrow("write timeout");
  expect((await db.prepare("SELECT attempts FROM actor_work").all()).results).toEqual(Array(3).fill({ attempts: 0 }));
  await drainActorWork(db, config, Date.now() + 5000);
  expect(await read()).toHaveLength(3);
});

it("gives fresh work priority over permanent failures and stops retrying them", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await backlog(1000);
  const fetcher = network(author => author === did ? answer() : Response.json({ error: "RepoDeactivated" }, { status: 400 }));
  const tick = async () => {
    await drainActorWork(db, config, Date.now() + 5000);
    vi.setSystemTime(Date.now() + 60_000);
  };
  for (let i = 0; i < 60; i++) await tick();
  const firstHour = fetcher.mock.calls.length;
  await db.prepare("INSERT INTO identities(did, handle, pds, resolved_at) VALUES (?, 'ok.test', ?, ?)").bind(did, pds, Date.now()).run();
  await db.batch(newAuthorStatements(db, config, [did]));
  await tick();
  expect(await read()).toEqual([{ did, cid: "fetched" }]);
  for (let i = 0; i < 180; i++) await tick();
  expect(await db.prepare("SELECT * FROM actor_work").first()).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(4_001);
  console.log({ firstHour, healthyWaitCycles: 1, totalRequests: fetcher.mock.calls.length });
}, 30_000);

it("checkpoints four persistent batches while a real queue drain is waiting and joins it on shutdown", async () => {
  await backlog(400);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetcher = network(async () => { await gate; return answer(); });
  const controller = new AbortController();
  const started = performance.now();
  let stopped = false;
  let checkpointMs = 0;
  const running = runPersistent(db, config, {
    batchSize: 50, signal: controller.signal, flushIntervalMs: 60_000,
    createSubscription: () => ({ cursor: 0, async *[Symbol.asyncIterator]() {
      for (let seq = 1; seq <= 200; seq++) yield {
        kind: "commit", seq, time_us: seq, did: "did:plc:author0",
        commit: { collection: post, rev: String(seq), operation: "create", rkey: `r${seq}`, cid: `c${seq}`, record: {} },
      };
      checkpointMs = performance.now() - started;
      controller.abort();
    } }),
  }).finally(() => { stopped = true; });
  try {
    await vi.waitFor(() => expect(checkpointMs).toBeGreaterThan(0), { timeout: 3_000 });
    expect(await getLastCursor(db)).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(stopped).toBe(false);
    console.log({ queued: 400, records: 200, checkpointMs });
  } finally { release(); await running; }
  expect(fetcher).toHaveBeenCalledTimes(40);
}, 15_000);

it("enqueues once on admission and fetches without a read or a recurring author scan", async () => {
  const admit = () => ingestRecords(db, [record()], config, { admittedStatements: () => newAuthorStatements(db, config, [did]) });
  await admit();
  const fetcher = network(answer);
  await drainActorWork(db, config, Date.now() + 5000);
  expect(await read()).toEqual([{ did, cid: "fetched" }]);
  await db.batch(newAuthorStatements(db, config, [did]));
  expect(await db.prepare("SELECT * FROM actor_work").first()).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
});
