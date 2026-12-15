// `snapshot`: the authority's own stored Spaces, facts and bounded reads in
// one transaction. It answers exactly where the authority's ordinary reads
// answer, and nothing where they do not.
import { bindRecordValidationLexicons, createIngestEvent, ingestRecords, resolveConfig } from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { describe, expect, it } from "vitest";
import { writerChanged } from "../src/anonymous";
import { createIsolatedProjection } from "../src/isolated-projection";
import {
  beginRepoRebuildStatements,
  ensureSpaceWatch,
  initSpacesStorage,
  markAuthoritySynced,
  revokeAccessLeases,
  saveAccessLease,
  saveRepoStateStatement,
  updateWatch,
} from "../src/storage";
import { spaceProjectionKey } from "../src/uri";
import { createSpacesWorker } from "../src/worker";

const owner = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const guest = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const type = "garden.atmo.circle";
const plain = "garden.atmo.plain";
const space = `at:space/${owner}/${type}/one`;
const second = `at:space/${owner}/${type}/two`;
const unruled = `at:space/${owner}/${plain}/one`;
const collection = "garden.atmo.circle.note";
const other = "garden.atmo.circle.other";
const lexicons = [collection, other].map((id) => ({
  lexicon: 1,
  id,
  defs: { main: { type: "record", key: "any", record: { type: "object", required: ["text"], properties: { text: { type: "string" } } } } },
}));
const uri = (target: string, rkey: string, did = owner) => `${target}/${did}/${collection}/${rkey}`;

async function fixture() {
  const projection = resolveConfig({
    namespace: type,
    profiles: [],
    collections: { note: { collection, validate: true }, other: { collection: other, validate: true } },
    validation: { verifyCid: false },
  });
  bindRecordValidationLexicons(projection, lexicons);
  const db = createSqliteDatabase(":memory:");
  await initSpacesStorage(db, projection);
  await db.prepare("CREATE TABLE app_allowed (authority TEXT PRIMARY KEY, ok INTEGER NOT NULL)").run();
  await db.prepare("INSERT INTO app_allowed VALUES (?, 1)").bind(owner).run();
  const put = async (target: string, did: string, rkey: string, timeUs: number, text = rkey) =>
    ingestRecords(
      db,
      [createIngestEvent({ uri: uri(target, rkey, did), did, collection, rkey, operation: "create", cid: `cid-${rkey}`, value: { $type: collection, text }, timeUs })],
      projection,
      {
        projection: createIsolatedProjection({ kind: "isolated", key: spaceProjectionKey(target, 1) }),
        trailingStatements: [writerChanged(db, target, 1)],
        skipDiagnostics: true,
      },
    );
  for (const target of [space, second, unruled]) {
    await ensureSpaceWatch(db, { spaceUri: target, policy: "authority" });
    for (const [index, rkey] of ["one", "two", "three"].entries()) await put(target, owner, rkey, 1_000 + index);
    await put(target, guest, "theirs", 2_000);
  }
  const rule = {
    statement: (authority: string, database: typeof db) =>
      database.prepare("SELECT ok FROM app_allowed WHERE authority = ?").bind(authority),
    allow: (_authority: string, _space: string, rows: readonly unknown[]) => (rows[0] as { ok?: number } | undefined)?.ok === 1,
  };
  const allowStored = async (authority: string) =>
    (await db.prepare("SELECT ok FROM app_allowed WHERE authority = ?").bind(authority).first<{ ok: number }>())?.ok === 1;
  const worker = createSpacesWorker({
    projection,
    lexicons,
    service: { endpoint: "https://provider.example", audience: "did:web:provider.example#spaces" },
    spaceTypes: {
      [type]: { collections: [collection], authority: () => true, allowStored, storedInSnapshot: rule },
      [plain]: { collections: [collection], authority: () => true },
    },
    protocol: {
      async fetch() {
        throw new Error("a snapshot asked a host");
      },
    },
  } as never);
  const runtime = worker.integrated(
    { DB: db, SPACES_CREDENTIAL_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
    { waitUntil() {} } as unknown as ExecutionContext,
  );
  return { db, runtime, put };
}
const basic = { authorityDid: owner, spaces: [space] };

describe("snapshot", () => {
  it("returns the facts, exact records and pages the authority's own reads return", async () => {
    const { db, runtime } = await fixture();
    await markAuthoritySynced(db, { spaceUri: space, generation: 1 }, 1234, "3kaaaaaaaaaaa", { rev: "3kaaaaaaaaaaa", commitHash: new Uint8Array(4) });
    await saveRepoStateStatement(db, { spaceUri: space, spaceGeneration: 1, repoDid: owner, pdsUrl: "https://pds.example", rev: "3kaaaaaaaaaaa", ltHash: new Uint8Array(4), commitHash: new Uint8Array(4) }).run();
    await saveAccessLease(db, { userDid: guest, spaceUri: space, generation: 1, expiresAt: Date.now() + 60_000 });
    const clock = await db.prepare("SELECT token FROM spaces_writer_clock WHERE space_uri = ?").bind(space).first<{ token: string }>();
    const found = await runtime.snapshot({
      ...basic,
      spaces: [space, second],
      userDid: guest,
      records: [{ space, collection, rkeys: ["two", "missing", "one", "theirs"] }],
      lists: [
        { space, collection, limit: 2 },
        { space: second, collection, did: owner, limit: 200 },
      ],
      also: [db.prepare("SELECT 7 AS seven")],
    });
    expect(found.spaces[0]).toMatchObject({
      space,
      type,
      generation: 1,
      status: "active",
      policy: "authority",
      clock: clock!.token,
      rebuilds: 0,
      authoritySyncedAt: 1234,
      credentialExpiresAt: null,
      authorityWriter: true,
      failing: false,
      lease: { expiresAt: expect.any(Number), evidence: expect.any(String) },
      revocations: 0,
    });
    expect(found.spaces[1]).toMatchObject({ space: second, authoritySyncedAt: null, authorityWriter: false, lease: null });
    // By key, in the order asked: the authority's own only.
    expect(found.records[0]!.map((row) => row?.uri ?? null)).toEqual([uri(space, "two"), null, uri(space, "one"), null]);
    const exact = await runtime.getSpaceRecords<{ uri: string; value: unknown }>({ userDid: owner, space, collection, uris: [uri(space, "two")] });
    expect(found.records[0]![0]).toMatchObject({ value: exact.records[0]!.value, cid: "cid-two", rkey: "two", did: owner });
    const page = await runtime.listSpaceRecords<{ uri: string }>({ userDid: owner, space, collection, limit: 2 });
    expect(found.lists[0]!.records.map((row) => row.uri)).toEqual(page.records.map((row) => row.uri));
    expect(found.lists[0]!.after).toEqual({ timeUs: 1_002, uri: uri(space, "three") });
    expect(found.lists[1]).toEqual({ records: expect.any(Array) });
    expect(found.lists[1]!.records.map((row) => row.rkey)).toEqual(["three", "two", "one"]);
    expect(found.also).toEqual([[{ seven: 7 }]]);
    // The person's revocations are counted with or without a grant.
    await revokeAccessLeases(db, { userDid: guest, spaceUri: space });
    expect((await runtime.snapshot({ ...basic, userDid: guest })).spaces[0]).toMatchObject({ lease: null, revocations: 1 });
    expect((await runtime.snapshot(basic)).spaces[0]).toMatchObject({ lease: null, revocations: 0 });
  });

  it("pages by an exact seek, in the order and with the boundaries of listSpaceRecords", async () => {
    const { runtime, put } = await fixture();
    for (let index = 0; index < 45; index++) await put(space, index % 2 ? owner : guest, `same${String(index).padStart(2, "0")}`, 1_001);
    const everything: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await runtime.listSpaceRecords<{ uri: string }>({ userDid: owner, space, collection, limit: 7, cursor });
      everything.push(...page.records.map((row) => row.uri));
      cursor = page.cursor;
    } while (cursor);
    expect(everything).toHaveLength(49);
    for (const did of [undefined, owner]) {
      const seen: string[] = [];
      let after;
      do {
        const { lists } = await runtime.snapshot({ ...basic, lists: [{ space, collection, limit: 7, ...(did ? { did } : {}), ...(after ? { after } : {}) }] });
        seen.push(...lists[0]!.records.map((row) => row.uri));
        after = lists[0]!.after;
      } while (after);
      expect(seen).toEqual(everything.filter((found) => !did || found.split("/")[4] === did));
    }
  });

  it.each([
    ["paused", (db: Parameters<typeof updateWatch>[0]) => updateWatch(db, space, { status: "paused" })],
    ["hidden", (db: Parameters<typeof updateWatch>[0]) => db.prepare("UPDATE spaces_watches SET status = 'hidden' WHERE space_uri = ?").bind(space).run()],
    ["part-way through a rewrite", (db: Parameters<typeof updateWatch>[0]) => db.batch(beginRepoRebuildStatements(db, { spaceUri: space, generation: 1 }, guest, "https://pds.example"))],
    ["turned down by its type", (db: Parameters<typeof updateWatch>[0]) => db.prepare("UPDATE app_allowed SET ok = 0").run()],
    ["no longer synced", (db: Parameters<typeof updateWatch>[0]) => db.prepare("DELETE FROM spaces_watches WHERE space_uri = ?").bind(space).run()],
  ])("returns nothing of a Space that is %s, as the authority's own read does", async (name, change) => {
    const { db, runtime } = await fixture();
    await change(db);
    const found = await runtime.snapshot({
      ...basic,
      spaces: [space, second],
      records: [{ space, collection, rkeys: ["one"] }, { space: second, collection, rkeys: ["one"] }],
      lists: [{ space, collection, limit: 10 }, { space: second, collection, limit: 10 }],
    });
    expect(found.spaces[0]).toBeNull();
    expect(found.records[0]).toBeNull();
    expect(found.lists[0]).toBeNull();
    await expect(runtime.listSpaceRecords({ userDid: owner, space, collection })).rejects.toMatchObject({ outcome: expect.any(String) });
    // The other Space is its own matter, unless the type turned the authority down.
    const whole = name !== "turned down by its type";
    expect(found.spaces[1] !== null).toBe(whole);
    expect(found.records[1]?.[0]?.uri ?? null).toBe(whole ? uri(second, "one") : null);
    expect(found.lists[1]?.records.length ?? null).toBe(whole ? 4 : null);
  });

  it("reads a replaced generation's records with that generation's facts", async () => {
    const { db, runtime } = await fixture();
    await db.prepare("UPDATE spaces_watches SET generation = 2 WHERE space_uri = ?").bind(space).run();
    const found = await runtime.snapshot({ ...basic, records: [{ space, collection, rkeys: ["one"] }], lists: [{ space, collection, limit: 10 }] });
    expect(found.spaces[0]).toMatchObject({ generation: 2, clock: null });
    expect(found.records[0]).toEqual([null]);
    expect(found.lists[0]).toEqual({ records: [] });
  });

  it("refuses what it cannot take", async () => {
    const { db, runtime } = await fixture();
    const prepare = db.prepare.bind(db);
    const invalid = { code: "InvalidRequest", outcome: "request" };
    await expect(runtime.snapshot({ ...basic, authorityDid: guest })).rejects.toMatchObject(invalid);
    await expect(runtime.snapshot({ ...basic, spaces: [] })).rejects.toMatchObject(invalid);
    await expect(runtime.snapshot({ ...basic, spaces: [space, space] })).rejects.toMatchObject(invalid);
    await expect(runtime.snapshot({ ...basic, spaces: [1, 2, 3, 4, 5].map((n) => `at:space/${owner}/${type}/s${n}`) })).rejects.toMatchObject(invalid);
    await expect(runtime.snapshot({ ...basic, records: [{ space, collection: other, rkeys: ["one"] }] })).rejects.toMatchObject(invalid);
    await expect(runtime.snapshot({ ...basic, records: [{ space: second, collection, rkeys: ["one"] }] })).rejects.toMatchObject(invalid);
    await expect(runtime.snapshot({ ...basic, lists: [{ space, collection, limit: 201 }] })).rejects.toMatchObject(invalid);
    await expect(runtime.snapshot({ ...basic, lists: [{ space, collection: "garden.atmo.circle.unknown", limit: 1 }] })).rejects.toMatchObject(invalid);
    await expect(runtime.snapshot({ ...basic, userDid: "nobody" })).rejects.toMatchObject(invalid);
    await expect(runtime.snapshot({ ...basic, also: Array.from({ length: 5 }, () => prepare("SELECT 1")) })).rejects.toMatchObject(invalid);
    // A type without a rule is not read this way at all.
    await expect(runtime.snapshot({ authorityDid: owner, spaces: [unruled] })).rejects.toMatchObject({ code: "SnapshotUnsupported", outcome: "request" });
    expect((await runtime.getSpaceRecords({ userDid: owner, space: unruled, collection, uris: [uri(unruled, "one")] })).records).toHaveLength(1);
  });
});
