// `readSpace`: several local reads under one authorization, released only
// after the same authorization, asked again, gives the same answer. Every
// change here is made from inside the callback, between the first check and
// the last, which is exactly where a session could go wrong.
import {
  bindRecordValidationLexicons,
  createIngestEvent,
  ingestRecords,
  resolveConfig,
} from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { describe, expect, it, vi } from "vitest";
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
import {
  createSpacesWorker,
  SpacesRuntimeError,
  type LocalAccessAnswer,
  type SpaceReader,
  type StoredSpaces,
} from "../src/worker";

const owner = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const guest = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const outsider = "did:plc:cccccccccccccccccccccccc";
const type = "garden.atmo.circle";
const managedType = "garden.atmo.managed";
/** A memberspace: a live grant is the authorization. */
const space = `at:space/${owner}/${type}/one`;
/** Authority-decided: `localAccess` is. */
const groupSpace = `at:space/${owner}/${type}/group`;
/** Its roster, as an application's `localAccess` would read it. */
const rosterSpace = `at:space/${owner}/${type}/roster`;
const managedSpace = `at:space/${owner}/${managedType}/one`;
const collection = "garden.atmo.circle.note";
const other = "garden.atmo.circle.other";
const lexicons = [collection, other].map((id) => ({
  lexicon: 1,
  id,
  defs: {
    main: {
      type: "record",
      key: "any",
      record: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    },
  },
}));
const forbidden = { code: "Forbidden", status: 403, outcome: "refused" };
const noteUri = (target: string, rkey: string) => `${target}/${owner}/${collection}/${rkey}`;

async function fixture(extra: Partial<Parameters<typeof createSpacesWorker>[0]> = {}) {
  const projection = resolveConfig({
    namespace: type,
    profiles: [],
    collections: {
      note: { collection, validate: true },
      other: { collection: other, validate: true },
    },
    validation: { verifyCid: false },
  });
  bindRecordValidationLexicons(projection, lexicons);
  const db = createSqliteDatabase(":memory:");
  await initSpacesStorage(db, projection);
  await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" });
  await ensureSpaceWatch(db, { spaceUri: groupSpace, policy: "authority" });
  await ensureSpaceWatch(db, { spaceUri: rosterSpace, policy: "authority" });
  await ensureSpaceWatch(db, { spaceUri: managedSpace, policy: "com.atproto.managedspace.policy" });
  await saveAccessLease(db, { userDid: guest, spaceUri: space, generation: 1, expiresAt: Date.now() + 60_000 });
  let n = 0;
  for (const target of [space, groupSpace, rosterSpace, managedSpace])
    for (const rkey of ["one", "two", "three"])
      await ingestRecords(
        db,
        [
          createIngestEvent({
            uri: noteUri(target, rkey),
            did: owner,
            collection,
            rkey,
            operation: "create",
            cid: `cid-${rkey}`,
            value: { $type: collection, text: `${rkey} of ${target.split("/").at(-1)}` },
            timeUs: 1_000_000 + ++n,
          }),
        ],
        projection,
        {
          projection: createIsolatedProjection({ kind: "isolated", key: spaceProjectionKey(target, 1) }),
          skipDiagnostics: true,
        },
      );
  const worker = createSpacesWorker({
    projection,
    lexicons,
    service: { endpoint: "https://provider.example", audience: "did:web:provider.example#spaces" },
    spaceTypes: {
      [type]: {
        collections: [collection],
        policy: { $type: "com.atproto.memberspace.policy" },
        authority: () => true,
      },
      [managedType]: {
        collections: [collection],
        policy: {
          $type: "com.atproto.managedspace.policy",
          managingApp: "did:web:provider.example#spaces",
        },
      },
    },
    authorization: { authorize: () => false },
    protocol: {
      async fetch() {
        throw new Error("a read session asked a host");
      },
    },
    ...extra,
  } as never);
  const runtime = worker.integrated(
    { DB: db, SPACES_CREDENTIAL_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
    { waitUntil() {} } as unknown as ExecutionContext,
  );
  return { db, runtime };
}

/** Everything a careless page would have shown. */
const everything = async (reader: SpaceReader) => ({
  list: (await reader.listRecords<{ uri: string }>({ collection })).records.map((row) => row.uri),
  one: (await reader.getRecords<{ uri: string }>({ collection, uris: [noteUri(space, "one")] })).records,
});

describe("readSpace", () => {
  it("serves several reads on one authorization and checks it again before returning", async () => {
    const { db, runtime } = await fixture();
    await runtime.getAccess({ space }); // the runtime's own schema check
    const sqls: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => (sqls.push(sql), prepare(sql));
    const result = await runtime.readSpace({ userDid: guest, space }, async (reader) => {
      expect(reader.generation).toBe(1);
      expect(Date.parse(reader.grantedAt!)).toBeLessThanOrEqual(Date.now());
      expect(await reader.freshness()).toEqual({ generation: 1 });
      const page = await reader.listRecords<{ uri: string }>({ collection, limit: 2 });
      const rest = await reader.listRecords<{ uri: string }>({ collection, limit: 2, cursor: page.cursor });
      const exact = await reader.getRecords<{ uri: string } | null>({
        collection,
        uris: [noteUri(space, "one"), noteUri(space, "missing")],
      });
      return { listed: [...page.records, ...rest.records].length, exact: exact.records.map((row) => row?.uri ?? null) };
    });
    expect(result).toEqual({ listed: 3, exact: [noteUri(space, "one"), null] });
    // The watch and the grant are read before the first record and again
    // after the last one: never taken from the first check.
    const tables = sqls.map((sql) => /FROM (spaces_watches|spaces_access_leases)/.exec(sql)?.[1] ?? "read");
    expect(tables.slice(0, 2)).toEqual(["spaces_watches", "spaces_access_leases"]);
    expect(tables.slice(-2)).toEqual(["spaces_watches", "spaces_access_leases"]);
    // The requested authority time also checks the watch cursor.
    expect(tables.filter((table) => table === "spaces_watches")).toHaveLength(3);
  });

  it("refuses a person without access before the callback runs", async () => {
    const { runtime } = await fixture();
    const read = vi.fn(everything);
    await expect(runtime.readSpace({ userDid: outsider, space }, read)).rejects.toMatchObject(forbidden);
    await expect(runtime.readSpace({ space }, read)).rejects.toMatchObject(forbidden);
    await expect(runtime.readSpace({ userDid: "nobody", space }, read)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(read).not.toHaveBeenCalled();
  });

  it("discards everything when the grant is revoked while reading", async () => {
    const { db, runtime } = await fixture();
    let seen: unknown;
    await expect(
      runtime.readSpace({ userDid: guest, space }, async (reader) => {
        seen = await everything(reader);
        await revokeAccessLeases(db, { userDid: guest, spaceUri: space });
        return seen;
      }),
    ).rejects.toMatchObject(forbidden);
    // The callback did read: only the closing check kept it in.
    expect(seen).toMatchObject({ list: expect.arrayContaining([noteUri(space, "one")]) });
    await expect(runtime.readSpace({ userDid: guest, space }, everything)).rejects.toMatchObject(forbidden);
  });

  it("discards everything when the grant lapses while reading", async () => {
    const { db, runtime } = await fixture();
    await expect(
      runtime.readSpace({ userDid: guest, space }, async (reader) => {
        const seen = await everything(reader);
        await db.prepare("UPDATE spaces_access_leases SET expires_at = ?").bind(Date.now() - 1).run();
        return seen;
      }),
    ).rejects.toMatchObject(forbidden);
  });

  it("discards everything when the Space generation changes while reading", async () => {
    const { db, runtime } = await fixture();
    await expect(
      runtime.readSpace({ userDid: owner, space }, async (reader) => {
        const seen = await everything(reader);
        await db.batch([
          db.prepare("UPDATE spaces_watches SET generation = 2 WHERE space_uri = ?").bind(space),
        ]);
        return seen;
      }),
    ).rejects.toMatchObject(forbidden);
    // Even for a person who holds a grant in the new generation too.
    await db.prepare("UPDATE spaces_watches SET generation = 1 WHERE space_uri = ?").bind(space).run();
    await saveAccessLease(db, { userDid: guest, spaceUri: space, generation: 2, expiresAt: Date.now() + 60_000 });
    await expect(
      runtime.readSpace({ userDid: guest, space }, async (reader) => {
        const seen = await everything(reader);
        await db.prepare("UPDATE spaces_watches SET generation = 2 WHERE space_uri = ?").bind(space).run();
        return seen;
      }),
    ).rejects.toMatchObject(forbidden);
  });

  it("discards everything when the Space is paused or hidden while reading", async () => {
    for (const status of ["paused", "hidden"] as const) {
      const { db, runtime } = await fixture();
      await expect(
        runtime.readSpace({ userDid: guest, space }, async (reader) => {
          const seen = await everything(reader);
          await updateWatch(db, space, { status });
          return seen;
        }),
      ).rejects.toMatchObject(forbidden);
    }
  });

  it("stays open when the Space goes idle, which is not a refusal", async () => {
    const { db, runtime } = await fixture();
    await expect(
      runtime.readSpace({ userDid: guest, space }, async (reader) => {
        const seen = await everything(reader);
        await updateWatch(db, space, { status: "idle" });
        return seen.list.length;
      }),
    ).resolves.toBe(3);
  });

  it("vetoes the release when allowStored turns the stored copy down while reading", async () => {
    let stored = true;
    const { runtime } = await fixture({
      spaceTypes: {
        [type]: {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" },
          allowStored: async () => stored,
        },
      },
    });
    for (const userDid of [guest, owner]) {
      stored = true;
      await expect(
        runtime.readSpace({ userDid, space }, async (reader) => {
          const seen = await everything(reader);
          stored = false;
          return seen;
        }),
      ).rejects.toMatchObject(forbidden);
    }
  });

  it("asks localAccess again at the end and releases only on the same evidence", async () => {
    const answers: (boolean | LocalAccessAnswer)[] = [];
    const localAccess = vi.fn(async () => answers.shift() ?? false);
    const { runtime } = await fixture({ localAccess });
    const read = (reader: SpaceReader) => reader.listRecords({ collection }).then((page) => page.records.length);
    const session = () => runtime.readSpace({ userDid: outsider, space: groupSpace }, read);

    answers.push({ read: true, evidence: "roles a, policy 1" }, { read: true, evidence: "roles a, policy 1" });
    await expect(session()).resolves.toBe(3);
    expect(localAccess).toHaveBeenCalledTimes(2);

    // Still allowed, on other grounds: what was read is not released.
    answers.push({ read: true, evidence: "roles a, policy 1" }, { read: true, evidence: "roles b, policy 1" });
    await expect(session()).rejects.toMatchObject(forbidden);
    answers.push({ read: true, evidence: "roles a, policy 1" }, true);
    await expect(session()).rejects.toMatchObject(forbidden);
    answers.push(true, { read: true, evidence: "now with evidence" });
    await expect(session()).rejects.toMatchObject(forbidden);
    // Removed while reading.
    answers.push({ read: true, evidence: "roles a, policy 1" }, false);
    await expect(session()).rejects.toMatchObject(forbidden);
    answers.push({ read: true, evidence: "roles a, policy 1" }, { read: false, evidence: "roles a, policy 1" });
    await expect(session()).rejects.toMatchObject(forbidden);
    // A hook that throws at the end releases nothing either.
    answers.push(true);
    localAccess.mockImplementationOnce(async () => answers.shift() ?? false).mockRejectedValueOnce(new Error("storage"));
    await expect(session()).rejects.toMatchObject({ code: "Unavailable", outcome: "unavailable" });
    // A plain `true` both times is the answer of an application without evidence.
    answers.push(true, true);
    await expect(session()).resolves.toBe(3);
  });

  it("compares the evidence for getSpaceRecords too, which already checked twice", async () => {
    const answers: (boolean | LocalAccessAnswer)[] = [
      { read: true, evidence: "one" },
      { read: true, evidence: "two" },
      { read: true, evidence: "one" },
      { read: true, evidence: "one" },
    ];
    const { runtime } = await fixture({ localAccess: async () => answers.shift() ?? false });
    const input = { userDid: outsider, space: groupSpace, collection, uris: [noteUri(groupSpace, "one")] };
    await expect(runtime.getSpaceRecords(input)).rejects.toMatchObject(forbidden);
    expect((await runtime.getSpaceRecords<{ uri: string }>(input)).records[0]?.uri).toBe(input.uris[0]);
  });

  it("gives no yes that was told of a grant which ran out while localAccess decided", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let takes = 0;
      const told: unknown[] = [];
      const { db, runtime } = await fixture({
        spaceTypes: { [type]: { collections: [collection], authority: () => true, checkLeases: true } },
        localAccess: async (input: { hasLease?: boolean }) => {
          told.push(input.hasLease);
          vi.advanceTimersByTime(takes);
          // A host's exception: yes only on the person's own live grant.
          return input.hasLease === true;
        },
      } as never);
      await saveAccessLease(db, { userDid: outsider, spaceUri: groupSpace, generation: 1, expiresAt: Date.now() + 1_000 });
      const read = (reader: SpaceReader) => reader.listRecords({ collection }).then((page) => page.records.length);
      takes = 999;
      expect(await runtime.getAccess({ userDid: outsider, space: groupSpace })).toMatchObject({ read: true });
      // Live when the hook was asked, over when it answered.
      takes = 1;
      expect(await runtime.getAccess({ userDid: outsider, space: groupSpace })).toEqual({ read: false });
      expect(told).toEqual([true, true]);
      // The same at the end of a session that began with it live.
      await saveAccessLease(db, { userDid: outsider, spaceUri: groupSpace, generation: 1, expiresAt: Date.now() + 1_000 });
      takes = 500;
      await expect(runtime.readSpace({ userDid: outsider, space: groupSpace }, read)).rejects.toMatchObject(forbidden);
      await saveAccessLease(db, { userDid: outsider, spaceUri: groupSpace, generation: 1, expiresAt: Date.now() + 5_000 });
      await expect(runtime.readSpace({ userDid: outsider, space: groupSpace }, read)).resolves.toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // The last statement of a decision is the whole-copy check. A grant that
  // runs out while that statement is answered is not a live grant.
  it.each([
    ["runs out", 1_001, false],
    ["is still live", 999, true],
  ])("decides a checkLeases yes on a grant that %s once the whole-copy check has answered", async (_name, ms, released) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { db, runtime } = await fixture({
        spaceTypes: { [type]: { collections: [collection], authority: () => true, checkLeases: true } },
        localAccess: async (input: { hasLease?: boolean }, { stored }: { stored?: StoredSpaces }) => {
          // A stored dependency, so the decision ends with a database call.
          await stored!.authoritySyncedAt(rosterSpace);
          return input.hasLease === true;
        },
      } as never);
      await saveAccessLease(db, { userDid: outsider, spaceUri: groupSpace, generation: 1, expiresAt: Date.now() + 1_000 });
      const expires = Date.now() + 1_000;
      const prepare = db.prepare.bind(db);
      let checks = 0;
      const slow = (statement: any): any => ({
        ...statement,
        bind: (...values: unknown[]) => slow(statement.bind(...values)),
        async all() {
          const rows = await statement.all();
          // The closing authorization's check: time passes as it returns.
          if (++checks === 2) vi.advanceTimersByTime(ms);
          return rows;
        },
      });
      db.prepare = (sql: string) =>
        /SELECT w\.space_uri, w\.generation, w\.rebuilds/.test(sql) ? slow(prepare(sql)) : prepare(sql);
      const session = runtime.readSpace({ userDid: outsider, space: groupSpace }, (reader) =>
        reader.listRecords({ collection }).then((page) => page.records.length),
      );
      if (released) await expect(session).resolves.toBe(3);
      else await expect(session).rejects.toMatchObject(forbidden);
      expect(checks).toBe(2);
      expect(Date.now() - expires).toBe(ms - 1_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands localAccess the authority's own Spaces, bound to the watch being decided", async () => {
    let stored: StoredSpaces | undefined;
    let examine: (reader: StoredSpaces) => Promise<void>;
    const { db, runtime } = await fixture({
      localAccess: async (_input, context) => {
        stored = context.stored;
        await examine(stored!);
        return true;
      },
    });
    await markAuthoritySynced(db, { spaceUri: rosterSpace, generation: 1 }, 1234, "3kaaaaaaaaaaa", {
      rev: "3kaaaaaaaaaaa",
      commitHash: new Uint8Array(4),
    });
    examine = async (reader) => {
      const sqls: string[] = [];
      const prepare = db.prepare.bind(db);
      db.prepare = (sql: string) => (sqls.push(sql), prepare(sql));
      // The Space being decided: no second watch read.
      expect(await reader.generation(groupSpace)).toBe(1);
      expect(sqls).toEqual([]);
      expect(await reader.authoritySyncedAt(groupSpace)).toBeNull();
      // Another Space of the same authority: its watch once, however often asked.
      expect(await reader.generation(rosterSpace)).toBe(1);
      // The synthetic timestamp has no corresponding checkpoint.
      expect(await reader.authoritySyncedAt(rosterSpace)).toBeNull();
      const found = await reader.records(rosterSpace, collection, [noteUri(rosterSpace, "two"), noteUri(rosterSpace, "none")]);
      expect(found?.map((row) => (row as { uri: string } | null)?.uri ?? null)).toEqual([noteUri(rosterSpace, "two"), null]);
      expect(sqls.filter((sql) => sql.includes("FROM spaces_watches") && !sql.includes("spaces_authority_sync"))).toHaveLength(1);
      // Nothing outside the type's collections, of another authority, unsynced or paused.
      expect(await reader.records(rosterSpace, other, [])).toBeNull();
      expect(await reader.generation(`at:space/${guest}/${type}/one`)).toBeNull();
      expect(await reader.generation(`at:space/${owner}/${type}/unsynced`)).toBeNull();
      expect(await reader.generation("not a space")).toBeNull();
    };
    expect((await runtime.getAccess({ userDid: outsider, space: groupSpace })).read).toBe(true);
    await expect(stored!.generation(groupSpace)).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(stored!.records(rosterSpace, collection, [noteUri(rosterSpace, "two")])).rejects.toMatchObject({ code: "InvalidRequest" });
    await updateWatch(db, rosterSpace, { status: "paused" });
    examine = async (reader) => {
      expect(await reader.generation(rosterSpace)).toBeNull();
      expect(await reader.records(rosterSpace, collection, [noteUri(rosterSpace, "two")])).toBeNull();
    };
    expect((await runtime.getAccess({ userDid: outsider, space: groupSpace })).read).toBe(true);
  });

  it("discards results after a caught query failure or an unfinished read", async () => {
    const { runtime } = await fixture();
    await expect(runtime.readSpace({ userDid: guest, space }, async (reader) => {
      const page = await reader.listRecords({ collection });
      await reader.listRecords({ collection: other }).catch(() => undefined);
      return page;
    })).rejects.toMatchObject({ code: "InvalidRequest" });
    let outstanding: Promise<unknown> | undefined;
    await expect(runtime.readSpace({ userDid: guest, space }, async (reader) => {
      outstanding = reader.listRecords({ collection }).catch((error: unknown) => error);
      return "unfinished";
    })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(outstanding).resolves.toMatchObject({ code: "InvalidRequest" });
  });

  it("does not let a reader outlive its callback", async () => {
    const { runtime } = await fixture();
    let kept: SpaceReader | undefined;
    await runtime.readSpace({ userDid: guest, space }, async (reader) => void (kept = reader));
    await expect(kept!.listRecords({ collection })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(kept!.getRecords({ collection, uris: [] })).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(kept!.freshness()).rejects.toMatchObject({ code: "InvalidRequest" });
    // Nor after it failed.
    await expect(
      runtime.readSpace({ userDid: guest, space }, async (reader) => {
        kept = reader;
        throw new Error("page failed");
      }),
    ).rejects.toThrow("page failed");
    await expect(kept!.listRecords({ collection })).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("bounds one session by reads and by time", async () => {
    const { runtime } = await fixture();
    await expect(
      runtime.readSpace({ userDid: guest, space }, async (reader) => {
        for (let read = 0; read < 100; read++) await reader.getRecords({ collection, uris: [] });
        return "exactly the limit";
      }),
    ).resolves.toBe("exactly the limit");
    await expect(
      runtime.readSpace({ userDid: guest, space }, async (reader) => {
        for (let read = 0; read < 101; read++) await reader.getRecords({ collection, uris: [] });
      }),
    ).rejects.toMatchObject({ code: "InvalidRequest" });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Held open past the limit: no further read, and nothing released.
      await expect(
        runtime.readSpace({ userDid: guest, space }, async (reader) => {
          vi.setSystemTime(Date.now() + 30_001);
          return reader.listRecords({ collection });
        }),
      ).rejects.toMatchObject({ code: "Unavailable", outcome: "unavailable" });
      await expect(
        runtime.readSpace({ userDid: guest, space }, async (reader) => {
          const page = await reader.listRecords({ collection });
          vi.setSystemTime(Date.now() + 30_001);
          return page;
        }),
      ).rejects.toMatchObject({ code: "Unavailable", outcome: "unavailable" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the callback's own error through and turns a reader's into a runtime error", async () => {
    const { runtime } = await fixture();
    class PageError extends Error {}
    const thrown = new PageError("the page's own");
    await expect(runtime.readSpace({ userDid: guest, space }, async () => Promise.reject(thrown))).rejects.toBe(thrown);
    const caught = await runtime
      .readSpace({ userDid: guest, space }, (reader) => reader.listRecords({ collection: "garden.atmo.unknown" }))
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(SpacesRuntimeError);
    expect(caught).toMatchObject({ code: "InvalidRequest" });
    await expect(
      runtime.readSpace({ userDid: guest, space }, (reader) => reader.listRecords({ collection: other })),
    ).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(
      runtime.readSpace({ userDid: guest, space }, (reader) => reader.listRecords({ collection, limit: 201 })),
    ).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(runtime.readSpace({ userDid: guest, space }, undefined as never)).rejects.toMatchObject({
      code: "InvalidRequest",
    });
  });

  it("keeps one session to one Space and one person", async () => {
    const { runtime } = await fixture();
    // The reader takes no Space and no person: it cannot be pointed elsewhere.
    const read = await runtime.readSpace({ userDid: guest, space }, async (reader) =>
      (await reader.getRecords<{ uri: string } | null>({ collection, uris: [noteUri(groupSpace, "one")] })).records,
    );
    expect(read).toEqual([null]);
  });

  it("asks a managing app about the session and about every read in it", async () => {
    let allow = true;
    let denied = ".denied";
    const authorize = vi.fn((input: { method: string }) => allow && !input.method.endsWith(denied));
    const { runtime } = await fixture({ authorization: { authorize } } as never);
    await expect(
      runtime.readSpace({ userDid: guest, space: managedSpace }, (reader) =>
        reader.listRecords({ collection }).then((page) => page.records.length),
      ),
    ).resolves.toBe(3);
    expect(authorize.mock.calls.map(([input]) => input.method)).toEqual([
      `${type}.readSpace`,
      `${type}.note.listSpaceRecords`,
      `${type}.note.listSpaceRecords`,
      `${type}.readSpace`,
    ]);
    await expect(
      runtime.readSpace({ userDid: guest, space: managedSpace }, async (reader) => {
        const page = await reader.listRecords({ collection });
        denied = ".note.listSpaceRecords";
        return page;
      }),
    ).rejects.toMatchObject(forbidden);
    denied = ".denied";
    await expect(
      runtime.readSpace({ userDid: guest, space: managedSpace }, async (reader) => {
        const page = await reader.listRecords({ collection });
        allow = false;
        return page;
      }),
    ).rejects.toMatchObject(forbidden);
    await expect(
      runtime.readSpace({ userDid: guest, space: managedSpace }, async (reader) => {
        allow = false;
        return reader.listRecords({ collection });
      }),
    ).rejects.toMatchObject(forbidden);
    allow = true;
    await expect(runtime.readSpace({ space: managedSpace }, everything)).rejects.toMatchObject(forbidden);
  });

  it("releases a public read only while the approved edition is the one it began with", async () => {
    const { db, runtime } = await fixture();
    const hash = new Uint8Array([1, 2, 3, 4]);
    await db.batch([
      db.prepare("UPDATE spaces_watches SET public_read = 1 WHERE space_uri = ?").bind(space),
      saveRepoStateStatement(db, {
        spaceUri: space,
        spaceGeneration: 1,
        repoDid: owner,
        pdsUrl: "https://pds.example",
        rev: "3kaaaaaaaaaaa",
        ltHash: new Uint8Array(4),
        commitHash: hash,
      }),
      db
        .prepare(
          `INSERT INTO spaces_anonymous (space_uri, generation, epoch, repo_rev, repo_hash, policy_cid)
           VALUES (?, 1, 0, '3kaaaaaaaaaaa', ?, 'policy')`,
        )
        .bind(space, hash),
      db
        .prepare(
          `INSERT INTO spaces_direct_grants (space_uri, generation, attempt, edition, expires_at, writer_token, epoch, policy_cid)
           VALUES (?, 1, 'attempt', 'first', ?, 'clock', 0, 'policy')`,
        )
        .bind(space, Date.now() + 60_000),
      db
        .prepare(`INSERT INTO spaces_writer_clock (space_uri, generation, token, observed_at) VALUES (?, 1, 'clock', ?)`)
        .bind(space, Date.now()),
    ]);
    expect(await runtime.getAccess({ space })).toMatchObject({ read: true });
    const anyone = (change?: string) =>
      runtime.readSpace({ space }, async (reader) => {
        const seen = await everything(reader);
        expect(reader.grantedAt).toBeUndefined();
        if (change) await db.prepare(change).run();
        return seen.list.length;
      });
    await expect(anyone()).resolves.toBe(3);
    await expect(anyone("UPDATE spaces_direct_grants SET edition = 'second'")).rejects.toMatchObject(forbidden);
    // The replacement is an approved edition of its own.
    await expect(anyone()).resolves.toBe(3);
    await expect(anyone("UPDATE spaces_anonymous SET epoch = epoch + 1")).rejects.toMatchObject(forbidden);
    await expect(anyone()).rejects.toMatchObject(forbidden);
  });

  // A writer's copy too large for one transaction is rewritten in several.
  // From the durable marker to the checkpoint the Space serves nothing.
  describe("while a writer's copy is being rewritten", () => {
    const unavailable = { code: "Unavailable", status: 503, outcome: "unavailable" };
    const begin = (db: Parameters<typeof beginRepoRebuildStatements>[0], target: string) =>
      db.batch(beginRepoRebuildStatements(db, { spaceUri: target, generation: 1 }, guest, "https://writer.test"));
    const finish = (db: Parameters<typeof beginRepoRebuildStatements>[0], target: string) =>
      saveRepoStateStatement(db, {
        spaceUri: target,
        spaceGeneration: 1,
        repoDid: guest,
        pdsUrl: "https://writer.test",
        rev: "3kaaaaaaaaaaa",
        ltHash: new Uint8Array(4),
        commitHash: new Uint8Array(4),
      }).run();

    it("answers every read with unavailable to those entitled, and forbidden to everyone else", async () => {
      const { db, runtime } = await fixture();
      await begin(db, space);
      const read = vi.fn(everything);
      for (const userDid of [guest, owner]) {
        await expect(runtime.readSpace({ userDid, space }, read)).rejects.toMatchObject(unavailable);
        await expect(runtime.listSpaceRecords({ userDid, space, collection })).rejects.toMatchObject(unavailable);
        await expect(
          runtime.getSpaceRecords({ userDid, space, collection, uris: [noteUri(space, "one")] }),
        ).rejects.toMatchObject(unavailable);
        await expect(runtime.getSpaceState({ userDid, space })).rejects.toMatchObject(unavailable);
        expect(await runtime.getAccess({ userDid, space })).toEqual({ read: false });
      }
      // Someone without a grant learns nothing new, not even that it is here.
      await expect(runtime.readSpace({ userDid: outsider, space }, read)).rejects.toMatchObject(forbidden);
      await expect(runtime.listSpaceRecords({ userDid: outsider, space, collection })).rejects.toMatchObject(forbidden);
      await expect(runtime.readSpace({ space }, read)).rejects.toMatchObject(forbidden);
      expect(read).not.toHaveBeenCalled();
      // Another Space of the same authority is untouched.
      await expect(runtime.readSpace({ userDid: owner, space: managedSpace }, everything)).resolves.toBeTruthy();

      await finish(db, space);
      const whole = await runtime.readSpace({ userDid: guest, space }, everything);
      expect(whole.list).toHaveLength(3);
      expect((await runtime.getAccess({ userDid: guest, space })).read).toBe(true);
    });

    it("discards a session a rewrite began in, or began and ended in", async () => {
      const { db, runtime } = await fixture();
      let seen: unknown;
      await expect(
        runtime.readSpace({ userDid: guest, space }, async (reader) => {
          seen = await everything(reader);
          await begin(db, space);
          return seen;
        }),
      ).rejects.toMatchObject(unavailable);
      expect(seen).toMatchObject({ list: expect.arrayContaining([noteUri(space, "one")]) });
      await finish(db, space);
      // Whole before and whole after, but not necessarily in between.
      await expect(
        runtime.readSpace({ userDid: guest, space }, async (reader) => {
          await begin(db, space);
          const during = await everything(reader);
          await finish(db, space);
          return during;
        }),
      ).rejects.toMatchObject(unavailable);
      await expect(
        runtime.getSpaceRecords({ userDid: guest, space, collection, uris: [noteUri(space, "one")] }),
      ).resolves.toMatchObject({ records: [{ uri: noteUri(space, "one") }] });
      // Another Space's rewrite is not this session's concern.
      await expect(
        runtime.readSpace({ userDid: guest, space }, async (reader) => {
          await begin(db, rosterSpace);
          return (await everything(reader)).list.length;
        }),
      ).resolves.toBe(3);
    });

    // One record, or one standalone page, is authorized once and then read
    // in one or more statements. The rewrite here starts after that
    // authorization, immediately before the rows are read.
    describe.each(["a person", "anyone"])("a read by %s outside a session", (who) => {
      const userDid = who === "a person" ? guest : undefined;
      const open = async () => {
        const made = await fixture();
        const { db } = made;
        if (!userDid) {
          const hash = new Uint8Array([1, 2, 3, 4]);
          await db.batch([
            db.prepare("UPDATE spaces_watches SET public_read = 1 WHERE space_uri = ?").bind(space),
            saveRepoStateStatement(db, {
              spaceUri: space,
              spaceGeneration: 1,
              repoDid: owner,
              pdsUrl: "https://pds.example",
              rev: "3kaaaaaaaaaaa",
              ltHash: new Uint8Array(4),
              commitHash: hash,
            }),
            db
              .prepare(
                `INSERT INTO spaces_anonymous (space_uri, generation, epoch, repo_rev, repo_hash, policy_cid)
                 VALUES (?, 1, 0, '3kaaaaaaaaaaa', ?, 'policy')`,
              )
              .bind(space, hash),
            db
              .prepare(
                `INSERT INTO spaces_direct_grants (space_uri, generation, attempt, edition, expires_at, writer_token, epoch, policy_cid)
                 VALUES (?, 1, 'attempt', 'first', ?, 'clock', 0, 'policy')`,
              )
              .bind(space, Date.now() + 60_000),
            db
              .prepare(`INSERT INTO spaces_writer_clock (space_uri, generation, token, observed_at) VALUES (?, 1, 'clock', ?)`)
              .bind(space, Date.now()),
          ]);
        }
        await made.runtime.getAccess({ space }); // the runtime's own schema check
        const prepare = db.prepare.bind(db);
        const executed: string[] = [];
        let before: (() => Promise<unknown>) | undefined;
        type Statement = ReturnType<typeof prepare>;
        const wrap = (statement: Statement, sql: string): Statement =>
          ({
            bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
            run: () => (executed.push(sql), statement.run()),
            first: () => (executed.push(sql), statement.first()),
            all: async () => {
              // After admission, before the first row is read.
              if (before && /FROM isolated_records_note/.test(sql)) {
                const action = before;
                before = undefined;
                db.prepare = prepare;
                await action();
                db.prepare = counted;
              }
              executed.push(sql);
              return statement.all();
            },
          }) as Statement;
        const counted = (sql: string) => wrap(prepare(sql), sql);
        db.prepare = counted;
        return {
          ...made,
          executed,
          /** Run `action` once, right before the next read of note rows. */
          arm(action: () => Promise<unknown>) {
            before = action;
            executed.length = 0;
          },
          /** One chunk of the writer's new copy. */
          chunk: (text: string) =>
            db
              .prepare("UPDATE isolated_records_note SET record = json_set(record, '$.text', ?) WHERE scope_key = ?")
              .bind(text, spaceProjectionKey(space, 1))
              .run(),
        };
      };
      const one = (runtime: Awaited<ReturnType<typeof fixture>>["runtime"]) =>
        runtime
          .getSpaceRecord<{ value: { text: string } }>({ userDid, space, collection, uri: noteUri(space, "one") })
          .then((found) => [found.record.value.text]);
      const page = (runtime: Awaited<ReturnType<typeof fixture>>["runtime"]) =>
        runtime
          .listSpaceRecords<{ value: { text: string } }>({ userDid, space, collection })
          .then((found) => found.records.map((row) => row.value.text).sort());

      it.each([
        ["one record", one, ["one of one"]],
        ["a standalone page", page, ["one of one", "three of one", "two of one"]],
      ] as const)("releases %s only from a copy that stayed whole", async (_name, read, expected) => {
        const { db, runtime, executed, arm, chunk } = await open();
        // Undisturbed: the rows, and what the closing check costs.
        arm(async () => {});
        expect(await read(runtime)).toEqual(expected);
        const undisturbed = executed.length;
        expect(executed.at(-1)).toMatch(/FROM spaces_watches w WHERE w\.space_uri = \? AND w\.generation = \?/);
        expect(executed.filter((sql) => /incomplete = 1\) AS rebuilding\s+FROM spaces_watches w/.test(sql))).toHaveLength(1);

        // Begun after admission and still under way: the rows just read are
        // half of the new copy.
        arm(async () => {
          await begin(db, space);
          await chunk("half written");
        });
        await expect(read(runtime)).rejects.toMatchObject(unavailable);
        expect(executed).toHaveLength(undisturbed); // it did read; only the closing check held it
        await finish(db, space);

        // Begun after admission and finished before the rows were read back:
        // both ends look whole.
        arm(async () => {
          await begin(db, space);
          await chunk("second copy");
          await finish(db, space);
        });
        // Held by the count of rewrites alone: nothing else here changed,
        // not even the writer clock an approved public edition is tied to.
        await expect(read(runtime)).rejects.toMatchObject(unavailable);
        // The next read is of the finished copy.
        arm(async () => {});
        expect(await read(runtime)).toEqual(expected.map(() => "second copy"));

        // The Space generation is replaced under the read: nothing is released.
        arm(() => db.prepare("UPDATE spaces_watches SET generation = 2 WHERE space_uri = ?").bind(space).run());
        await expect(read(runtime)).rejects.toMatchObject(forbidden);
      });

      it("costs one statement more than the read itself", async () => {
        const { runtime, executed, arm } = await open();
        const cost = async (read: () => Promise<unknown>) => {
          arm(async () => {});
          await read();
          return executed.map((sql) =>
            /AS rebuilding\s+FROM spaces_watches w WHERE/.test(sql)
              ? "whole"
              : (/FROM (spaces_watches|spaces_access_leases|spaces_access_revocations|spaces_anonymous|isolated_records_note)/.exec(sql)?.[1] ?? "other"),
          );
        };
        const record = await cost(() => one(runtime));
        const list = await cost(() => page(runtime));
        expect(record.filter((kind) => kind === "whole")).toHaveLength(1);
        expect(list.filter((kind) => kind === "whole")).toHaveLength(1);
        expect(record.at(-1)).toBe("whole");
        expect(list.at(-1)).toBe("whole");
        expect({ record, list }).toEqual(
          userDid
            ? {
                record: ["spaces_watches", "spaces_access_leases", "isolated_records_note", "whole"],
                list: ["spaces_watches", "spaces_access_leases", "isolated_records_note", "whole"],
              }
            : {
                record: ["spaces_watches", "spaces_anonymous", "isolated_records_note", "spaces_anonymous", "whole"],
                list: ["spaces_watches", "spaces_anonymous", "isolated_records_note", "spaces_anonymous", "whole"],
              },
        );
      });
    });

    it("decides nobody from half a copy: localAccess is not asked, and is not shown one", async () => {
      const localAccess = vi.fn(
        async (_input: unknown, _context: { stored?: StoredSpaces }) => true as boolean | LocalAccessAnswer,
      );
      const { db, runtime } = await fixture({ localAccess });
      const read = (reader: SpaceReader) => reader.listRecords({ collection }).then((page) => page.records.length);
      await expect(runtime.readSpace({ userDid: outsider, space: groupSpace }, read)).resolves.toBe(3);
      localAccess.mockClear();

      await begin(db, groupSpace);
      await expect(runtime.readSpace({ userDid: outsider, space: groupSpace }, read)).rejects.toMatchObject(forbidden);
      expect(await runtime.getAccess({ userDid: outsider, space: groupSpace })).toEqual({ read: false });
      // A person the authority once accepted may be told why.
      await saveAccessLease(db, { userDid: guest, spaceUri: groupSpace, generation: 1, expiresAt: Date.now() + 60_000 });
      await expect(runtime.readSpace({ userDid: guest, space: groupSpace }, read)).rejects.toMatchObject(unavailable);
      expect(localAccess).not.toHaveBeenCalled();
      await finish(db, groupSpace);

      // The roster a decision reads is itself half written: it is not there.
      await begin(db, rosterSpace);
      let roster: unknown;
      localAccess.mockImplementation(async (_input: unknown, { stored }: { stored?: StoredSpaces }) => {
        const context = { stored: stored! };
        roster = {
          generation: await context.stored.generation(rosterSpace),
          synced: await context.stored.authoritySyncedAt(rosterSpace),
          records: await context.stored.records(rosterSpace, collection, [noteUri(rosterSpace, "one")]),
          own: await context.stored.generation(groupSpace),
        };
        return roster !== null && (roster as { generation: number | null }).generation !== null;
      });
      await expect(runtime.readSpace({ userDid: outsider, space: groupSpace }, read)).rejects.toMatchObject(forbidden);
      expect(roster).toEqual({ generation: null, synced: null, records: null, own: 1 });
      await finish(db, rosterSpace);
      await expect(runtime.readSpace({ userDid: outsider, space: groupSpace }, read)).resolves.toBe(3);
    });

    // The roster is another Space than the one decided: its watch is looked
    // up once, and its rows are read after. A rewrite of it that begins in
    // between supplies rows from the middle of itself.
    it.each([
      ["and is left open", false],
      ["and has finished", true],
    ])("takes no yes from a roster whose rewrite began after its watch was looked up %s", async (_name, done) => {
      let change: (() => Promise<unknown>) | undefined;
      const seen: unknown[] = [];
      const { db, runtime } = await fixture({
        localAccess: async (_input, { stored }) => {
          const generation = await stored!.generation(rosterSpace);
          await change?.();
          const rows = await stored!.records(rosterSpace, collection, [noteUri(rosterSpace, "one")]);
          seen.push(rows?.[0] ? "row" : null);
          return { read: generation !== null && rows?.[0] != null, evidence: "roster" };
        },
      });
      const read = (reader: SpaceReader) => reader.listRecords({ collection }).then((page) => page.records.length);
      const rewrite = async () => {
        await begin(db, rosterSpace);
        if (done) await finish(db, rosterSpace);
      };
      change = rewrite;
      // The hook did see a row and said yes; the answer is still no.
      expect(await runtime.getAccess({ userDid: outsider, space: groupSpace })).toEqual({ read: false });
      expect(seen).toEqual(["row"]);
      if (!done) await finish(db, rosterSpace);
      change = rewrite;
      await expect(runtime.readSpace({ userDid: outsider, space: groupSpace }, read)).rejects.toMatchObject(forbidden);
      if (!done) await finish(db, rosterSpace);
      change = rewrite;
      await expect(
        runtime.getSpaceRecords({ userDid: outsider, space: groupSpace, collection, uris: [noteUri(groupSpace, "one")] }),
      ).rejects.toMatchObject(forbidden);
      if (!done) await finish(db, rosterSpace);
      // Whole again, and nothing in the way: the same decision is a yes.
      change = undefined;
      expect(await runtime.getAccess({ userDid: outsider, space: groupSpace })).toEqual({ read: true });
      await expect(runtime.readSpace({ userDid: outsider, space: groupSpace }, read)).resolves.toBe(3);
      // In the closing check of a session too: nothing read is released.
      let decisions = 0;
      change = async () => {
        if (++decisions === 2) await rewrite();
      };
      await expect(runtime.readSpace({ userDid: outsider, space: groupSpace }, read)).rejects.toMatchObject(forbidden);
      expect(decisions).toBe(2);
    });
  });

});
