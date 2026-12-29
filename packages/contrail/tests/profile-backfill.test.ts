import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDb } from "./helpers";
import { ingestRecords, initSchema, resolveConfig, type Database, type IngestEvent } from "../src/index";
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
afterEach(() => vi.unstubAllGlobals());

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
