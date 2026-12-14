import { P256Keypair } from "@atproto/crypto";
import {
  bindRecordValidationLexicons,
  createIngestEvent,
  ingestRecords,
  resolveConfig,
} from "@atmo-dev/contrail";
import { beforeRead, createTestDb, TEST_POSTGRES } from "./helpers";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  isPolicyRead,
  kemMethod,
  publishedPolicy,
} from "./fixtures/published-policy";
import { createIsolatedProjection } from "../src/isolated-projection";
import {
  beginRepoRebuildStatements,
  ensureSpaceWatch,
  getSpaceWatch,
  initSpacesStorage,
  saveAccessLease,
  saveCredential,
  saveRepoStateStatement,
} from "../src/storage";
import { spaceProjectionKey } from "../src/uri";
import { createSpacesWorker } from "../src/worker";

const owner = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const guest = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const outsider = "did:plc:cccccccccccccccccccccccc";
const type = "garden.atmo.circle";
const space = `at:space/${owner}/${type}/one`;
const otherSpace = `at:space/${owner}/${type}/two`;
/** Not seeded: decided at its first authorization. */
const groupSpace = `at:space/${owner}/${type}/group`;
const collection = "garden.atmo.circle.note";
const uri = `${space}/${owner}/${collection}/one`;
const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const picture = new TextEncoder().encode("not really a picture");
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** CIDv1, raw codec, sha-256, base32: what a PDS gives an uploaded blob. */
function rawCid(bytes: Uint8Array): string {
  const digest = createHash("sha256").update(bytes).digest();
  const cid = Uint8Array.from([0x01, 0x55, 0x12, 0x20, ...digest]);
  let bits = "";
  for (const byte of cid) bits += byte.toString(2).padStart(8, "0");
  let out = "b";
  for (let index = 0; index < bits.length; index += 5)
    out += BASE32[parseInt(bits.slice(index, index + 5).padEnd(5, "0"), 2)];
  return out;
}
const pictureCid = rawCid(picture);

const lexicons = [
  {
    lexicon: 1,
    id: collection,
    defs: {
      main: {
        type: "record",
        key: "any",
        record: {
          type: "object",
          required: ["text"],
          properties: {
            text: { type: "string" },
            image: { type: "blob", accept: ["image/*"] },
          },
        },
      },
    },
  },
];

type Fetch = (url: URL, request: Request) => Response | Promise<Response>;

async function fixture(
  upstream: Fetch = () => new Response("unexpected", { status: 500 }),
  extra: Partial<Parameters<typeof createSpacesWorker>[0]> = {},
) {
  const projection = resolveConfig({
    namespace: type,
    profiles: [],
    collections: { note: { collection, validate: true } },
    validation: { verifyCid: false },
  });
  bindRecordValidationLexicons(projection, lexicons);
  const db = createTestDb();
  await initSpacesStorage(db, projection);
  for (const spaceUri of [space, otherSpace])
    await ensureSpaceWatch(db, { spaceUri, policy: "com.atproto.memberspace.policy" as const });
  await saveAccessLease(db, {
    userDid: guest,
    spaceUri: space,
    generation: 1,
    expiresAt: Date.now() + 60_000,
  });
  const key = await P256Keypair.create({ exportable: true });
  await saveCredential(db, {
    spaceUri: space,
    generation: 1,
    viewerDid: guest,
    encryptionKey,
    credential: {
      format: "http-signature-v1",
      token: "sync-credential",
      privateKey: Buffer.from(await key.export()).toString("base64"),
      expiresAt: Date.now() + 60_000,
    },
  });
  await db.batch([
    saveRepoStateStatement(db, {
      spaceUri: space,
      spaceGeneration: 1,
      repoDid: owner,
      pdsUrl: "https://pds.example",
      rev: "3kaaaaaaaaaaa",
      ltHash: new Uint8Array(4),
      commitHash: new Uint8Array(4),
    }),
  ]);
  await ingestRecords(
    db,
    [
      createIngestEvent({
        uri,
        did: owner,
        collection,
        rkey: "one",
        operation: "create",
        cid: "test-cid",
        value: {
          $type: collection,
          text: "private",
          image: {
            $type: "blob",
            ref: { $link: pictureCid },
            mimeType: "image/png",
            size: picture.byteLength,
          },
        },
        timeUs: 1_000_000,
      }),
    ],
    projection,
    {
      projection: createIsolatedProjection({ kind: "isolated", key: spaceProjectionKey(space, 1) }),
      skipDiagnostics: true,
    },
  );
  const requests: URL[] = [];
  const worker = createSpacesWorker({
    projection,
    lexicons,
    service: {
      endpoint: "https://provider.example",
      audience: "did:web:provider.example#spaces",
    },
    spaceTypes: {
      [type]: {
        collections: [collection],
        policy: { $type: "com.atproto.memberspace.policy" },
      },
    },
    protocol: {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const request = new Request(input, init);
        const url = new URL(request.url);
        requests.push(url);
        if (url.hostname === "plc.directory") {
          const did = decodeURIComponent(url.pathname.slice(1));
          return Response.json({
            id: did,
            alsoKnownAs: [`at://${did.slice(-4)}.example`],
            verificationMethod: [kemMethod(did)],
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: "https://pds.example",
              },
            ],
          });
        }
        return upstream(url, request);
      },
    },
    ...extra,
  } as never);
  const env = { DB: db, SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey };
  const runtime = worker.integrated(env, {
    waitUntil() {},
  } as unknown as ExecutionContext);
  return { db, runtime, requests, worker, env, projection };
}

const part = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
/** A delegation as a PDS issues one; only its claims are read locally. */
const delegationFor = (userDid: string, spaceUri = space) =>
  `${part({})}.${part({ iss: userDid, sub: spaceUri, exp: Date.now() / 1000 + 60 })}.signature`;
/** Everything a logger was given, as one string. */
function recordingLogger() {
  const lines: string[] = [];
  const write = (...values: unknown[]) =>
    void lines.push(
      values
        .map((value) =>
          value instanceof Error
            ? `${value.name} ${value.message} ${value.stack}`
            : String(value),
        )
        .join(" "),
    );
  return { logger: { log: write, warn: write, error: write }, lines };
}

describe("read grants", () => {
  it("reports and revokes one user's grant without touching others", async () => {
    const { db, runtime } = await fixture();
    await saveAccessLease(db, {
      userDid: outsider,
      spaceUri: space,
      generation: 1,
      expiresAt: Date.now() + 60_000,
    });
    const access = await runtime.getAccess({ userDid: guest, space });
    expect(access.read).toBe(true);
    expect(Date.parse(access.grantedAt!)).toBeLessThanOrEqual(Date.now());
    expect(Date.parse(access.expiresAt!)).toBeGreaterThan(Date.now());
    // The owner reads without a lease.
    expect(await runtime.getAccess({ userDid: owner, space })).toEqual({
      read: true,
    });

    await runtime.revokeAccess({ userDid: guest, space });
    expect(await runtime.getAccess({ userDid: guest, space })).toEqual({
      read: false,
    });
    await expect(
      runtime.listSpaceRecords({ userDid: guest, space, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    expect((await runtime.getAccess({ userDid: outsider, space })).read).toBe(
      true,
    );
  });

  it("stops serving when the grant lapses, and lists the Space only as lapsed", async () => {
    const { db, runtime } = await fixture();
    await saveAccessLease(db, {
      userDid: guest,
      spaceUri: space,
      generation: 1,
      expiresAt: Date.now() - 1,
    });
    await expect(
      runtime.listSpaceRecords({ userDid: guest, space, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    expect((await runtime.listSpaces({ userDid: guest })).spaces).toEqual([]);
    expect(
      (await runtime.listSpaces({ userDid: guest, includeLapsed: true }))
        .spaces,
    ).toEqual([{ uri: space, authorityDid: owner, type, read: false, status: "active" }]);
    // Someone never granted anything learns of no Space.
    expect(
      (await runtime.listSpaces({ userDid: outsider, includeLapsed: true }))
        .spaces,
    ).toEqual([]);
    // The owner's own Spaces are always listed as readable.
    expect(
      (await runtime.listSpaces({ userDid: owner, spaceType: type })).spaces,
    ).toEqual([
      { uri: space, authorityDid: owner, type, read: true, status: "active" },
      { uri: otherSpace, authorityDid: owner, type, read: true, status: "active" },
    ]);
    await expect(
      runtime.listSpaces({ userDid: owner, spaceType: "garden.atmo.other" }),
    ).rejects.toThrow("unknown Space type");
  });

  it("reports sync progress to readers only", async () => {
    const { runtime, db } = await fixture();
    const state = await runtime.getSpaceState({ userDid: guest, space });
    expect(state).toEqual({
      generation: 1,
      credentialExpiresAt: expect.any(String),
      writers: [owner],
      failedWriters: [],
    });
    expect(Date.parse(state.credentialExpiresAt!)).toBeGreaterThan(Date.now());
    await db.prepare(`UPDATE spaces_credentials SET expires_at = 0`).run();
    expect(await runtime.getSpaceState({ userDid: guest, space })).not.toHaveProperty("credentialExpiresAt");
    await db.prepare(`DELETE FROM spaces_credentials`).run();
    expect(await runtime.getSpaceState({ userDid: guest, space })).not.toHaveProperty("credentialExpiresAt");
    await expect(
      runtime.getSpaceState({ userDid: outsider, space }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });
});

describe("paging records", () => {
  it("pages past the 200-record limit with the returned cursor", async () => {
    const { db, runtime, projection } = await fixture();
    const events = Array.from({ length: 249 }, (_, index) =>
      createIngestEvent({
        uri: `${space}/${guest}/${collection}/r${index}`,
        did: guest,
        collection,
        rkey: `r${index}`,
        operation: "create",
        cid: "test-cid",
        value: { $type: collection, text: `rsvp ${index}` },
        // Several share a time, so the cursor's tie-break on URI matters.
        timeUs: 2_000_000 + Math.floor(index / 3),
      }),
    );
    await ingestRecords(db, events, projection, {
      projection: createIsolatedProjection({ kind: "isolated", key: spaceProjectionKey(space, 1) }),
      skipDiagnostics: true,
    });
    await expect(
      runtime.listSpaceRecords({ userDid: guest, space, collection, limit: 201 }),
    ).rejects.toMatchObject({ code: "InvalidRequest" });

    const page = (cursor?: string) =>
      runtime.listSpaceRecords<{ uri: string }>({
        userDid: guest,
        space,
        collection,
        limit: 200,
        cursor,
      });
    const first = await page();
    const second = await page(first.cursor);
    expect([first.records.length, second.records.length]).toEqual([200, 50]);
    expect(second.cursor).toBeUndefined();
    // The fixture's record and these 249, each once.
    const uris = [...first.records, ...second.records].map((record) => record.uri);
    expect(new Set(uris).size).toBe(250);
  });
});

describe("member lists", () => {
  const session = (did: string, pages: unknown[][]) => {
    const handle = vi.fn(async (path: string) => {
      const url = new URL(path, "https://pds.example");
      expect(url.pathname).toBe("/xrpc/com.atproto.memberspace.listMembers");
      expect(url.searchParams.get("space")).toBe(space);
      const index = Number(url.searchParams.get("cursor") ?? 0);
      return Response.json({
        members: pages[index],
        ...(index + 1 < pages.length ? { cursor: String(index + 1) } : {}),
      });
    });
    return { did, handle };
  };

  it("serves the owner's list from a short-lived copy", async () => {
    const { runtime } = await fixture();
    const ownerSession = session(owner, [
      [{ did: guest, read: true, write: true }, { did: "nonsense" }],
      [{ did: outsider, read: true, write: false }],
    ]);
    const first = await runtime.listSpaceMembers({ session: ownerSession, space });
    expect(first.members).toEqual([
      { did: guest, read: true, write: true },
      { did: outsider, read: true, write: false },
    ]);
    expect(first.capped).toBe(false);
    expect(ownerSession.handle).toHaveBeenCalledTimes(2);
    await runtime.listSpaceMembers({ session: ownerSession, space });
    expect(ownerSession.handle).toHaveBeenCalledTimes(2);
    await runtime.listSpaceMembers({ session: ownerSession, space, maxAgeMs: 0 });
    expect(ownerSession.handle).toHaveBeenCalledTimes(4);
  });

  it("tells a member of their own entry, and nobody of anyone else's", async () => {
    const { runtime } = await fixture();
    await runtime.revokeAccess({ userDid: guest, space });
    expect(
      (await runtime.listSpaces({ userDid: guest, includeInvited: true }))
        .spaces,
    ).toEqual([]);
    await runtime.listSpaceMembers({
      session: session(owner, [
        [
          { did: guest, read: true, write: true },
          { did: outsider, read: false, write: false },
        ],
      ]),
      space,
    });
    expect(
      (await runtime.listSpaces({ userDid: guest, includeInvited: true }))
        .spaces,
    ).toEqual([{ uri: space, authorityDid: owner, type, read: false, status: "active" }]);
    // Listed is not readable.
    await expect(
      runtime.listSpaceRecords({ userDid: guest, space, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    expect((await runtime.listSpaces({ userDid: guest })).spaces).toEqual([]);
    // An entry without read access is no invitation.
    expect(
      (await runtime.listSpaces({ userDid: outsider, includeInvited: true }))
        .spaces,
    ).toEqual([]);
    // Taken off the list at the next reading.
    await runtime.listSpaceMembers({
      session: session(owner, [[]]),
      space,
      maxAgeMs: 0,
    });
    expect(
      (await runtime.listSpaces({ userDid: guest, includeInvited: true }))
        .spaces,
    ).toEqual([]);
  });

  it("never serves it to anyone else, stored or not", async () => {
    const { runtime } = await fixture();
    await runtime.listSpaceMembers({
      session: session(owner, [[{ did: guest, read: true, write: true }]]),
      space,
    });
    const guestSession = session(guest, [[]]);
    await expect(
      runtime.listSpaceMembers({ session: guestSession, space }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    expect(guestSession.handle).not.toHaveBeenCalled();
  });

  it("passes on the PDS's refusal", async () => {
    const { runtime } = await fixture();
    await expect(
      runtime.listSpaceMembers({
        session: {
          did: owner,
          handle: async () =>
            Response.json({ error: "PolicyMismatch" }, { status: 400 }),
        },
        space,
      }),
    ).rejects.toMatchObject({ code: "PolicyMismatch" });
  });
});

describe("blobs cited by private records", () => {
  const blobHost =
    (body: Uint8Array | Response): Fetch =>
    (url, request) => {
      expect(url.origin).toBe("https://pds.example");
      expect(url.pathname).toBe("/xrpc/com.atproto.space.getBlob");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        space,
        repo: owner,
        cid: pictureCid,
      });
      expect(request.headers.get("authorization")).toBe(
        "Atproto-Space-Credential sync-credential",
      );
      return body instanceof Response ? body : new Response(body);
    };

  it("returns the verified bytes with the record's media type", async () => {
    const { runtime } = await fixture(blobHost(picture));
    for (const userDid of [guest, owner]) {
      const blob = await runtime.getSpaceBlob({
        userDid,
        space,
        uri,
        cid: pictureCid,
      });
      expect(blob.mimeType).toBe("image/png");
      expect(Buffer.from(blob.bytes).equals(Buffer.from(picture))).toBe(true);
    }
  });

  it("refuses someone without a grant before asking any host", async () => {
    const { runtime, requests } = await fixture(blobHost(picture));
    await expect(
      runtime.getSpaceBlob({ userDid: outsider, space, uri, cid: pictureCid }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    expect(requests).toEqual([]);
  });

  it("serves only a CID the projected record cites", async () => {
    const { runtime, requests } = await fixture(blobHost(picture));
    const other = rawCid(new TextEncoder().encode("another blob"));
    await expect(
      runtime.getSpaceBlob({ userDid: guest, space, uri, cid: other }),
    ).rejects.toMatchObject({ code: "BlobNotFound" });
    await expect(
      runtime.getSpaceBlob({
        userDid: guest,
        space,
        uri: `${space}/${owner}/${collection}/missing`,
        cid: pictureCid,
      }),
    ).rejects.toMatchObject({ code: "BlobNotFound" });
    await expect(
      runtime.getSpaceBlob({
        userDid: guest,
        space,
        uri: `${otherSpace}/${owner}/${collection}/one`,
        cid: pictureCid,
      }),
    ).rejects.toThrow("record is not in this Space");
    expect(requests).toEqual([]);
  });

  it("rejects bytes that do not hash to the CID, and oversized blobs", async () => {
    const tampered = await fixture(
      blobHost(new TextEncoder().encode("something else")),
    );
    await expect(
      tampered.runtime.getSpaceBlob({
        userDid: guest,
        space,
        uri,
        cid: pictureCid,
      }),
    ).rejects.toMatchObject({ code: "InvalidResponse" });
    const small = await fixture(blobHost(picture));
    await expect(
      small.runtime.getSpaceBlob({
        userDid: guest,
        space,
        uri,
        cid: pictureCid,
        maxBytes: 4,
      }),
    ).rejects.toMatchObject({ code: "BlobTooLarge" });
    expect(small.requests).toEqual([]);
  });

  // A record first visible in an unfinished chunk of a rewrite is not a
  // citation: the copy it is part of is not whole.
  describe("while the writer's copy is rewritten", () => {
    const unavailable = { code: "Unavailable", status: 503, outcome: "unavailable" };
    type Db = Awaited<ReturnType<typeof fixture>>["db"];
    const begin = (db: Db) =>
      db.batch(beginRepoRebuildStatements(db, { spaceUri: space, generation: 1 }, owner, "https://pds.example"));
    const finish = (db: Db) =>
      saveRepoStateStatement(db, {
        spaceUri: space,
        spaceGeneration: 1,
        repoDid: owner,
        pdsUrl: "https://pds.example",
        rev: "3kaaaaaaaaaab",
        ltHash: new Uint8Array(4),
        commitHash: new Uint8Array(4),
      }).run();
    const cases = [
      ["left open", false],
      ["finished", true],
    ] as const;

    it.each(cases)("asks no host when it began after admission and is %s", async (_name, done) => {
      const { db, runtime, requests } = await fixture(blobHost(picture));
      const prepare = db.prepare.bind(db);
      let armed = true;
      db.prepare = (sql: string) => {
        // Right before the record is looked up: after the watch and the grant.
        if (armed && /FROM isolated_records_note/.test(sql)) {
          armed = false;
          return beforeRead(prepare(sql), async () => {
            await begin(db);
            if (done) await finish(db);
          });
        }
        return prepare(sql);
      };
      for (const userDid of [guest, owner]) {
        armed = true;
        await expect(
          runtime.getSpaceBlob({ userDid, space, uri, cid: pictureCid }),
        ).rejects.toMatchObject(unavailable);
        expect(armed).toBe(false);
        if (!done) await finish(db);
      }
      expect(requests).toEqual([]);
      // Whole again: served.
      const blob = await runtime.getSpaceBlob({ userDid: guest, space, uri, cid: pictureCid });
      expect(Buffer.from(blob.bytes).equals(Buffer.from(picture))).toBe(true);
    });

    it.each(cases)("releases no bytes when it began during the fetch and is %s", async (_name, done) => {
      let during: (() => Promise<unknown>) | undefined;
      const host = blobHost(picture);
      const { db, runtime, requests } = await fixture(async (url, request) => {
        await during?.();
        return host(url, request);
      });
      during = async () => {
        await begin(db);
        if (done) await finish(db);
      };
      await expect(
        runtime.getSpaceBlob({ userDid: guest, space, uri, cid: pictureCid }),
      ).rejects.toMatchObject(unavailable);
      expect(requests.filter((url) => url.pathname.endsWith("getBlob"))).toHaveLength(1);
      if (!done) await finish(db);
      // The grant lapsing during the fetch is a refusal, as for records.
      during = () => db.prepare("UPDATE spaces_access_leases SET expires_at = 0").run();
      await expect(
        runtime.getSpaceBlob({ userDid: guest, space, uri, cid: pictureCid }),
      ).rejects.toMatchObject({ code: "Forbidden" });
    });
  });

  it("reports a blob its host no longer has as not found", async () => {
    const { runtime } = await fixture(
      blobHost(Response.json({ error: "BlobNotFound" }, { status: 400 })),
    );
    await expect(
      runtime.getSpaceBlob({ userDid: guest, space, uri, cid: pictureCid }),
    ).rejects.toMatchObject({ code: "BlobNotFound" });
  });
});

describe("naming people", () => {
  const profileHost: Fetch = (url) => {
    if (url.pathname === "/xrpc/com.atproto.repo.getRecord") {
      expect(url.searchParams.get("collection")).toBe("app.bsky.actor.profile");
      return url.searchParams.get("repo") === guest
        ? Response.json({
            value: {
              displayName: " Bob ",
              avatar: {
                $type: "blob",
                ref: { $link: pictureCid },
                mimeType: "image/jpeg",
                size: 3,
              },
            },
          })
        : Response.json({ error: "RecordNotFound" }, { status: 400 });
    }
    return new Response("unexpected", { status: 500 });
  };

  it("uses the app's own names first, then each person's public profile", async () => {
    const lookup = vi.fn(async () => ({
      [owner]: { handle: "alice.example", displayName: "Alice" },
    }));
    // The DID document claims `<last four>.example`; only bob's resolves back.
    const resolveHandle = vi.fn(async (handle: string) =>
      handle === "bbbb.example" ? guest : "did:plc:someoneelse",
    );
    const { db, runtime, requests } = await fixture(profileHost, {
      people: { lookup, resolveHandle },
    });
    const people = await runtime.namePeople([owner, guest, outsider, guest]);
    expect(people).toEqual({
      [owner]: { did: owner, handle: "alice.example", displayName: "Alice" },
      [guest]: {
        did: guest,
        handle: "bbbb.example",
        displayName: "Bob",
        avatar: { cid: pictureCid, mimeType: "image/jpeg" },
      },
      // A handle that does not point back is not shown.
      [outsider]: { did: outsider },
    });
    expect(lookup).toHaveBeenCalledWith(
      [owner, guest, outsider],
      expect.objectContaining({ env: expect.anything() }),
    );
    // Only public endpoints were asked, and never for the known person.
    expect(requests.some((url) => url.href.includes(owner))).toBe(false);
    expect(
      requests.every(
        (url) =>
          url.hostname === "plc.directory" ||
          url.pathname === "/xrpc/com.atproto.repo.getRecord",
      ),
    ).toBe(true);

    // Named people come from storage next time; the unnamed one is retried.
    requests.length = 0;
    lookup.mockClear();
    await runtime.namePeople([owner, guest, outsider]);
    expect(lookup).toHaveBeenCalledWith([outsider], expect.anything());
    expect(requests.some((url) => url.href.includes(guest))).toBe(false);
    const tables = await db
      .prepare(
        TEST_POSTGRES
          ? `SELECT table_name AS name FROM information_schema.tables WHERE table_name LIKE '%identit%'`
          : `SELECT name FROM sqlite_master WHERE name LIKE '%identit%'`,
      )
      .all<{ name: string }>();
    expect(tables.results).toEqual([]);
  });

  it("answers with DIDs when nothing can be found", async () => {
    const { runtime } = await fixture(
      () => {
        throw new Error("offline");
      },
      { people: { resolveHandle: async () => null } },
    );
    expect(await runtime.namePeople([guest, "not-a-did"])).toEqual({
      [guest]: { did: guest },
    });
  });
});

describe("review fixes", () => {
  it("forgets a refused person's lapsed grant, so the Space is no longer listed for them", async () => {
    const { db, runtime } = await fixture((url) => {
      expect(url.pathname).toBe("/xrpc/com.atproto.space.authorizeSpaceSync");
      return Response.json({ error: "AccountNotAuthorized" }, { status: 400 });
    });
    await saveAccessLease(db, {
      userDid: guest,
      spaceUri: space,
      generation: 1,
      expiresAt: Date.now() - 1,
    });
    await saveAccessLease(db, {
      userDid: outsider,
      spaceUri: space,
      generation: 1,
      expiresAt: Date.now() - 1,
    });
    const lapsed = async (userDid: string) =>
      (await runtime.listSpaces({ userDid, includeLapsed: true })).spaces.map(
        (entry) => entry.uri,
      );
    expect(await lapsed(guest)).toEqual([space]);
    await expect(
      runtime.authorizeSpace({
        userDid: guest,
        space,
        delegation: delegationFor(guest),
      }),
    ).rejects.toMatchObject({ code: "AccountNotAuthorized" });
    expect(await lapsed(guest)).toEqual([]);
    // Nobody else's entry is touched.
    expect(await lapsed(outsider)).toEqual([space]);
  });

  it("keeps a lapsed entry when the authority could not be asked", async () => {
    const { db, runtime } = await fixture(() =>
      Response.json({ error: "UpstreamFailure" }, { status: 503 }),
    );
    await saveAccessLease(db, {
      userDid: guest,
      spaceUri: space,
      generation: 1,
      expiresAt: Date.now() - 1,
    });
    await expect(
      runtime.authorizeSpace({
        userDid: guest,
        space,
        delegation: delegationFor(guest),
      }),
    ).rejects.toThrow();
    expect(
      (await runtime.listSpaces({ userDid: guest, includeLapsed: true }))
        .spaces,
    ).toHaveLength(1);
  });

  it("answers a non-owner the same for a Space that is not here and one they may not read", async () => {
    const { runtime } = await fixture();
    const unknown = `at:space/${owner}/${type}/never-synced`;
    const refusal = async (spaceUri: string) =>
      runtime
        .listSpaceRecords({ userDid: outsider, space: spaceUri, collection })
        .then(
          () => null,
          (error: { code: string; status: number; message: string }) => ({
            code: error.code,
            status: error.status,
            message: error.message,
          }),
        );
    expect(await refusal(unknown)).toEqual(await refusal(space));
    expect(await refusal(space)).toMatchObject({ code: "Forbidden" });
    for (const read of [
      runtime.getSpaceState({ userDid: outsider, space: unknown }),
      runtime.getSpaceRecord({
        userDid: outsider,
        space: unknown,
        collection,
        uri: `${unknown}/${owner}/${collection}/one`,
      }),
      runtime.getSpaceBlob({
        userDid: outsider,
        space: unknown,
        uri: `${unknown}/${owner}/${collection}/one`,
        cid: pictureCid,
      }),
    ]) {
      await expect(read).rejects.toMatchObject({ code: "Forbidden" });
    }
    // The owner is told their own Space is not here.
    await expect(
      runtime.listSpaceRecords({ userDid: owner, space: unknown, collection }),
    ).rejects.toMatchObject({ code: "SpaceUnavailable" });
  });

  it("does not pause the Space when a blob read finds no credential and none can be minted", async () => {
    const renewCredential = vi.fn(async () => null);
    const { db, runtime } = await fixture(undefined, { renewCredential });
    await db.prepare("DELETE FROM spaces_credentials").run();
    await expect(
      runtime.getSpaceBlob({ userDid: guest, space, uri, cid: pictureCid }),
    ).rejects.toMatchObject({
      code: "CredentialMissing",
      outcome: "reauthorize",
    });
    expect(renewCredential).toHaveBeenCalled();
    expect((await getSpaceWatch(db, space))?.status).toBe("active");
    // Everyone else still reads.
    expect(
      (await runtime.listSpaceRecords({ userDid: owner, space, collection }))
        .records,
    ).toHaveLength(1);
  });

  it("backs off without pausing when the authority cannot be reached, and logs no person or Space", async () => {
    const { logger, lines } = recordingLogger();
    const { db, worker, env } = await fixture(
      () => {
        throw new Error(`connect ECONNREFUSED while reading ${space} for ${guest}`);
      },
      { logger, scheduledReconcileLimit: 1 },
    );
    const pending: Promise<unknown>[] = [];
    await worker.scheduled!({} as never, env as never, {
      waitUntil: (task: Promise<unknown>) => void pending.push(task),
    } as unknown as ExecutionContext);
    await Promise.all(pending);
    // One of the two due Spaces was tried (the limit), and it stays active.
    const watches = [
      await getSpaceWatch(db, space),
      await getSpaceWatch(db, otherSpace),
    ];
    expect(watches.map((watch) => watch?.status)).toEqual(["active", "active"]);
    expect(
      watches.map((watch) => watch?.consecutiveFailures).sort(),
    ).toEqual([0, 1]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("[spaces] reconciliation failed: Error");
    for (const secret of [owner, guest, space, "ECONNREFUSED"])
      expect(lines.join("\n")).not.toContain(secret);
  });

  it("rejects a Space type's accessLeaseMs that is not a positive integer", async () => {
    await expect(
      fixture(undefined, {
        spaceTypes: { [type]: { collections: [collection], accessLeaseMs: 0 } },
      }),
    ).rejects.toThrow(`spaceTypes.${type}.accessLeaseMs`);
  });

  it("rejects an out-of-range scheduled limit", async () => {
    await expect(
      fixture(undefined, { scheduledReconcileLimit: 51 }),
    ).rejects.toThrow("scheduledReconcileLimit");
  });

  it.each([
    { accessLeaseMs: 1_000, expected: 1_000 },
    // Never past the expiry of the credential the authority returned.
    { accessLeaseMs: 3_600_000, expected: 600_000 },
    // The default, 15 minutes, is also cut to the credential's 10.
    { accessLeaseMs: undefined, expected: 600_000 },
    // A Space type's own length takes the application's place, either way.
    { accessLeaseMs: 300_000, typeLeaseMs: 1_000, expected: 1_000 },
    { accessLeaseMs: 1_000, typeLeaseMs: 120_000, expected: 120_000 },
    { accessLeaseMs: undefined, typeLeaseMs: 3_600_000, expected: 600_000 },
  ])(
    "grants read for accessLeaseMs=$accessLeaseMs (type: $typeLeaseMs), never past the credential's expiry",
    async ({ accessLeaseMs, typeLeaseMs, expected }: { accessLeaseMs?: number; typeLeaseMs?: number; expected: number }) => {
      const { runtime } = await fixture(
        async (url, request) => {
          if (url.pathname.endsWith("listWriters"))
            return Response.json({ repos: [] });
          if (isPolicyRead(url))
            return publishedPolicy(request, groupSpace, {
              $type: "org.atgrp.policy",
              grants: [{ role: "member", read: true }],
            });
          expect(url.pathname).toBe(
            "/xrpc/com.atproto.space.authorizeSpaceSync",
          );
          const body = (await request.json()) as { credentialKey: string };
          const now = Math.floor(Date.now() / 1000);
          return Response.json({
            credential: `${part({ typ: "atproto-space-credential+jwt", kid: "#atproto" })}.${part(
              {
                iss: owner,
                sub: groupSpace,
                iat: now,
                exp: now + 600,
                jti: "one",
                cnf: { kid: body.credentialKey },
              },
            )}.signature`,
          });
        },
        {
          ...(accessLeaseMs === undefined ? {} : { accessLeaseMs }),
          logger: recordingLogger().logger,
          // The authority's own host decides: its published group policy is
          // read, and the application lets that host decide.
          spaceTypes: {
            [type]: {
              collections: [collection],
              authority: ({ published }) => published?.$type === "org.atgrp.policy",
              ...(typeLeaseMs === undefined ? {} : { accessLeaseMs: typeLeaseMs }),
            },
          },
        },
      );
      const before = Date.now();
      const granted = await runtime.authorizeSpace({
        userDid: outsider,
        space: groupSpace,
        delegation: delegationFor(outsider, groupSpace),
        wait: true,
      });
      const lasts = Date.parse(granted.accessExpiresAt) - before;
      expect(lasts).toBeGreaterThan(expected - 2_000);
      expect(lasts).toBeLessThanOrEqual(expected + 2_000);
      const access = await runtime.getAccess({
        userDid: outsider,
        space: groupSpace,
      });
      expect(access).toMatchObject({
        read: true,
        expiresAt: granted.accessExpiresAt,
      });
    },
  );

  it("asks localAccess only for an authority-decided Space, a person and no live grant", async () => {
    const localAccess = vi.fn(async () => true);
    const { db, runtime } = await fixture(undefined, {
      localAccess,
      spaceTypes: {
        [type]: { collections: [collection], authority: () => true },
      },
    });
    await ensureSpaceWatch(db, { spaceUri: groupSpace, policy: "authority" });
    // A baseline policy never reaches the hook.
    await expect(
      runtime.listSpaceRecords({ userDid: outsider, space, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    // Nor does a read without a person.
    await expect(
      runtime.listSpaceRecords({ space: groupSpace, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    expect(localAccess).not.toHaveBeenCalled();

    expect(
      (
        await runtime.listSpaceRecords({
          userDid: outsider,
          space: groupSpace,
          collection,
        })
      ).records,
    ).toEqual([]);
    expect(localAccess).toHaveBeenCalledWith(
      {
        userDid: outsider,
        spaceUri: groupSpace,
        authorityDid: owner,
        spaceType: type,
      },
      expect.objectContaining({ db }),
    );
    expect(
      await runtime.getAccess({ userDid: outsider, space: groupSpace }),
    ).toEqual({ read: true });

    localAccess.mockResolvedValue(false);
    await expect(
      runtime.listSpaceRecords({
        userDid: outsider,
        space: groupSpace,
        collection,
      }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("does not serve an authority-decided Space without a grant when localAccess is not set", async () => {
    const { db, runtime } = await fixture(undefined, {
      spaceTypes: {
        [type]: { collections: [collection], authority: () => true },
      },
    });
    await ensureSpaceWatch(db, { spaceUri: groupSpace, policy: "authority" });
    await expect(
      runtime.listSpaceRecords({
        userDid: outsider,
        space: groupSpace,
        collection,
      }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("keeps only a well-formed avatar reference", async () => {
    const { runtime } = await fixture(
      (url) =>
        Response.json({
          value: {
            displayName: "Bob",
            avatar: {
              $type: "blob",
              ref: {
                $link:
                  url.searchParams.get("repo") === guest
                    ? "../../evil?x="
                    : pictureCid,
              },
              mimeType: "image/jpeg",
              size: 3,
            },
          },
        }),
      { people: { resolveHandle: async () => null } },
    );
    const people = await runtime.namePeople([guest, outsider]);
    expect(people[guest]).toEqual({ did: guest, displayName: "Bob" });
    expect(people[outsider].avatar).toEqual({
      cid: pictureCid,
      mimeType: "image/jpeg",
    });
  });
});
