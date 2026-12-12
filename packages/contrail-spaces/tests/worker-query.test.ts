import { Secp256k1PrivateKeyExportable } from "@atcute/crypto";
import { createServiceJwt } from "@atcute/xrpc-server/auth";
import {
  bindRecordValidationLexicons,
  createIngestEvent,
  ingestRecords,
  resolveConfig,
} from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createIsolatedProjection } from "../src/isolated-projection";
import { createSpacesWorker } from "../src/worker";
import {
  ensureSpaceWatch,
  initSpacesStorage,
  saveAccessLease,
  spaceNotifyToken,
} from "../src/storage";
import { spaceProjectionKey } from "../src/uri";

const issuer = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const audience = "did:web:spaces.atmo.garden#spaces";
const space = `at:space/${issuer}/garden.atmo.circle/self`;
const collection = "garden.atmo.circle.note";
const otherCollection = "garden.atmo.circle.other";
const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
let keypair: Secp256k1PrivateKeyExportable;

beforeAll(async () => {
  keypair = await Secp256k1PrivateKeyExportable.createKeypair();
});

const projection = resolveConfig({
  namespace: "garden.atmo.circle",
  profiles: [],
  collections: {
    note: { collection, validate: true },
  },
  validation: { verifyCid: false },
});

const lexicons = [
  {
    lexicon: 1,
    id: collection,
    defs: {
      main: {
        type: "record",
        key: "tid",
        record: {
          type: "object",
          required: ["text", "createdAt"],
          properties: {
            text: { type: "string", maxLength: 2000 },
            createdAt: { type: "string", format: "datetime" },
          },
        },
      },
    },
  },
] as const;

async function token(method: string) {
  return createServiceJwt({
    keypair,
    issuer: issuer as never,
    audience: audience as never,
    lxm: method as never,
  });
}

function context(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

describe("Spaces Worker private query boundary", () => {
  it.each([false, true])(
    "reauthorizes indexed Spaces and paginates past denied leases (custom lookup=%s)",
    async (customLookup) => {
      const db = createSqliteDatabase(":memory:");
      await initSpacesStorage(db, projection);
      const userDid = "did:plc:bob";
      const uri = (key: string) => space.replace(/self$/, key);
      const denied = ["00", "01", "02", "03"].map(uri);
      const allowed = ["A", "Z", "a", "z"].map(uri);
      const custom = uri("B");
      for (const spaceUri of [...denied, ...allowed, custom]) {
        await ensureSpaceWatch(db, { spaceUri, policy: "com.atproto.managedspace.policy" as const });
        if (spaceUri !== custom) {
          await saveAccessLease(db, {
            userDid,
            spaceUri,
            generation: 1,
            expiresAt: Date.now() + 60_000,
          });
        }
      }
      let permit = true;
      const authorize = vi.fn(
        (input: {
          userDid?: string;
          spaceUri: string;
          action: string;
          method: string;
        }) => permit && [...allowed, custom].includes(input.spaceUri),
      );
      const worker = createSpacesWorker({
        projection,
        lexicons,
        service: { endpoint: "https://spaces.atmo.garden", audience },
        spaceTypes: {
          "garden.atmo.circle": {
            collections: [collection],
            policy: {
              $type: "com.atproto.managedspace.policy",
              managingApp: audience,
            },
          },
        },
        authorization: {
          authorize,
          ...(customLookup
            ? { listSpaces: () => [denied[0], allowed[0], custom] }
            : {}),
        },
      });
      const runtime = worker.integrated(
        {
          DB: db,
          SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
        },
        context(),
      );
      const expected = [...allowed, ...(customLookup ? [custom] : [])].sort();
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await runtime.listSpaces({ userDid, limit: 2, cursor });
        expect(page.spaces.length).toBeGreaterThan(0);
        expect(page.spaces.length).toBeLessThanOrEqual(2);
        if (page.cursor) expect(expected).toContain(page.cursor);
        seen.push(...page.spaces.map((entry) => entry.uri));
        expect(seen.length).toBeLessThanOrEqual(expected.length);
        cursor = page.cursor;
        expect(page.truncated).toBe(Boolean(cursor));
      } while (cursor);
      expect(seen).toEqual(expected);
      for (const spaceUri of [...denied, ...allowed]) {
        expect(authorize).toHaveBeenCalledWith(
          {
            userDid,
            spaceUri,
            action: "read",
            method: "garden.atmo.circle.listSpaces",
          },
          expect.anything(),
        );
      }
      // Existing leases cannot override a newly denied managing-app decision.
      permit = false;
      expect(await runtime.listSpaces({ userDid, limit: 2 })).toEqual({
        spaces: [],
        truncated: false,
      });
      await expect(
        runtime.listSpaceRecords({ userDid, space: allowed[0], collection }),
      ).rejects.toMatchObject({ code: "Forbidden" });
    },
  );

  it("enforces per-Space-type collection allowlists on private queries", async () => {
    const multiProjection = resolveConfig({
      namespace: "garden.atmo.circle",
      profiles: [],
      collections: {
        note: { collection, validate: true },
        other: { collection: otherCollection, validate: true },
      },
      validation: { verifyCid: false },
    });
    const multiLexicons = [
      ...lexicons,
      {
        lexicon: 1,
        id: otherCollection,
        defs: {
          main: {
            type: "record",
            key: "tid",
            record: {
              type: "object",
              required: ["text"],
              properties: { text: { type: "string" } },
            },
          },
        },
      },
    ];
    const db = createSqliteDatabase(":memory:");
    await initSpacesStorage(db, multiProjection);
    await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    const worker = createSpacesWorker({
      projection: multiProjection,
      lexicons: multiLexicons,
      service: { endpoint: "https://spaces.atmo.garden", audience },
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" },
        },
        "garden.atmo.other": {
          collections: [otherCollection],
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      },
    });
    const runtime = worker.integrated(
      { DB: db, SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey },
      context(),
    );
    await expect(
      runtime.listSpaceRecords({
        userDid: issuer,
        space,
        collection: otherCollection,
      }),
    ).rejects.toThrow(/not allowed for Space type/);
    const denied = { userDid: issuer, space, collection: otherCollection };
    await expect(
      runtime.getSpaceRecords({ ...denied, uris: [] }),
    ).rejects.toThrow(/not allowed for Space type/);
    await expect(
      runtime.listSpaceRecords({
        ...denied,
        filterIn: { field: "text", values: [] },
      }),
    ).rejects.toThrow(/not allowed for Space type/);
    await expect(
      runtime.getSpaceRecord({
        userDid: issuer,
        space,
        collection: otherCollection,
        uri: `${space}/${issuer}/${otherCollection}/3h4oqw2vvxpwz`,
      }),
    ).rejects.toThrow(/not allowed for Space type/);
  });

  it("serves a person's reads through the integrated runtime only", async () => {
    const db = createSqliteDatabase(":memory:");
    bindRecordValidationLexicons(projection, lexicons);
    await initSpacesStorage(db, projection);
    await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    const event = createIngestEvent({
      uri: `${space}/${issuer}/${collection}/3h4oqw2vvxpwz`,
      did: issuer,
      collection,
      rkey: "3h4oqw2vvxpwz",
      operation: "create",
      cid: "bafy-test",
      value: {
        $type: collection,
        text: "private hello",
        createdAt: "2026-08-21T00:00:00Z",
      },
      timeUs: 1_000_000,
      source: { id: "space-test", revision: "1", time_us: 1_000_000 },
    });
    await ingestRecords(db, [event], projection, {
      projection: createIsolatedProjection({
        scope: { kind: "isolated", key: spaceProjectionKey(space, 1) },
        partition: issuer,
        generation: 1,
        activate: true,
      }),
      skipDiagnostics: true,
    });

    const worker = createSpacesWorker({
      projection,
      lexicons,
      service: {
        endpoint: "https://spaces.atmo.garden",
        audience,
        resolver: {
          async resolve(did) {
            return {
              "@context": [],
              id: did,
              verificationMethod: [
                {
                  id: `${did}#atproto`,
                  type: "Multikey",
                  controller: did,
                  publicKeyMultibase: await keypair.exportPublicKey("multikey"),
                },
              ],
            };
          },
        },
      },
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: {
            $type: "com.atproto.managedspace.policy",
            managingApp: audience,
          },
          skey: "self",
        },
      },
      authorization: { authorize: () => true },
    });
    const queued: unknown[] = [];
    const env = {
      DB: db,
      SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
      SPACES_QUEUE: {
        send: async (message: unknown) => {
          queued.push(message);
        },
      },
    } as never;

    // There is no HTTP route for a person's reads, with or without a token.
    const method = "garden.atmo.circle.note.listSpaceRecords";
    const url = `https://spaces.atmo.garden/xrpc/${method}?space=${encodeURIComponent(space)}`;
    const attempts: Array<Record<string, string>> = [
      {},
      { authorization: `Bearer ${await token(method)}` },
    ];
    for (const headers of attempts) {
      const response = await worker.fetch!(
        new Request(url, { headers }) as never,
        env,
        context(),
      );
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("private hello");
    }

    const integrated = worker.integrated(env, context());
    expect(
      (
        await integrated.listSpaceRecords<{ value: { text: string } }>({
          userDid: issuer,
          space,
          collection,
        })
      ).records.map((record) => record.value.text),
    ).toEqual(["private hello"]);
    expect(await integrated.listSpaces({ userDid: issuer })).toEqual({
      spaces: [
        {
          uri: space,
          authorityDid: issuer,
          type: "garden.atmo.circle",
          read: true,
          status: "active",
        },
      ],
      truncated: false,
    });

    expect(
      await integrated.syncSpace({
        userDid: issuer,
        space,
        repo: "did:plc:unadvertised",
      }),
    ).toEqual({ queued: true });
    expect(queued).toEqual([
      {
        kind: "reconcile",
        space,
        preferredRepo: "did:plc:unadvertised",
      },
    ]);
  });

  it("has no user-facing HTTP methods and exposes token-authenticated notification methods", async () => {
    const worker = createSpacesWorker({
      projection,
      lexicons,
      service: {
        endpoint: "https://spaces.atmo.garden",
        audience,
      },
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      },
    });
    const discovery = await worker.fetch!(
      new Request(
        "https://spaces.atmo.garden/.well-known/contrail-spaces",
      ) as never,
      {} as never,
      context(),
    );
    expect(await discovery.json()).toMatchObject({
      methods: [],
      notificationMethods: [
        "com.atproto.space.confirmRegistration",
        "com.atproto.space.notifySpaceUpdate",
      ],
      spaces: "0.1.0",
    });
    const removed = await worker.fetch!(
      new Request(
        "https://spaces.atmo.garden/xrpc/garden.atmo.circle.listSpaces",
      ) as never,
      {} as never,
      context(),
    );
    expect(removed.status).toBe(404);
  });

  it("serves managedspace checkAccess with exact lxm, optional repo, and { read, write } output", async () => {
    const db = createSqliteDatabase(":memory:");
    await initSpacesStorage(db, projection);
    await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.managedspace.policy" as const });
    const authorize = vi.fn(
      (input: { userDid?: string; action: "read" | "write" }) =>
        input.userDid ? input.action === "read" : false,
    );
    const worker = createSpacesWorker({
      projection,
      lexicons,
      service: {
        endpoint: "https://spaces.atmo.garden",
        audience,
        resolver: {
          async resolve(did) {
            return {
              "@context": [],
              id: did,
              verificationMethod: [
                {
                  id: `${did}#atproto`,
                  type: "Multikey",
                  controller: did,
                  publicKeyMultibase: await keypair.exportPublicKey("multikey"),
                },
              ],
            };
          },
        },
      },
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: {
            $type: "com.atproto.managedspace.policy",
            managingApp: audience,
          },
        },
      },
      authorization: { authorize },
    });
    const env = {
      DB: db,
      SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
    };
    const method = "com.atproto.managedspace.checkAccess";
    const call = async (params: Record<string, string>, jwt?: string) => {
      const url = new URL(`/xrpc/${method}`, "https://spaces.atmo.garden");
      url.search = new URLSearchParams(params).toString();
      return worker.fetch!(
        new Request(url, {
          headers: { authorization: `Bearer ${jwt ?? (await token(method))}` },
        }) as never,
        env,
        context(),
      );
    };
    expect(
      (
        await call(
          { space, repo: "did:plc:bob" },
          await token("com.atproto.managedspace.checkUserAccess"),
        )
      ).status,
    ).toBe(401);

    const memberRes = await call({
      space,
      repo: "did:plc:bob",
      clientId: "https://client.example/meta.json",
    });
    expect(memberRes.status).toBe(200);
    expect(await memberRes.json()).toEqual({ read: true, write: false });
    expect(authorize).toHaveBeenCalledWith(
      {
        userDid: "did:plc:bob",
        spaceUri: space,
        action: "read",
        method,
        clientId: "https://client.example/meta.json",
      },
      expect.anything(),
    );
    expect(authorize).toHaveBeenCalledWith(
      {
        userDid: "did:plc:bob",
        spaceUri: space,
        action: "write",
        method,
        clientId: "https://client.example/meta.json",
      },
      expect.anything(),
    );

    // Without a delegation token, repo is omitted: check public read only.
    const anonRes = await call({ space });
    expect(anonRes.status).toBe(200);
    expect(await anonRes.json()).toEqual({ read: false, write: false });

    // Authority always has read + write.
    const authorityRes = await call({ space, repo: issuer });
    expect(await authorityRes.json()).toEqual({ read: true, write: true });

    authorize.mockImplementation(() => {
      throw new Error("offline");
    });
    expect((await call({ space, repo: "did:plc:bob" })).status).toBe(500);
  });

  it("confirms webhook registrations and dispatches notifySpaceUpdate variants with token auth", async () => {
    const db = createSqliteDatabase(":memory:");
    await initSpacesStorage(db, projection);
    await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    const notifyToken = await spaceNotifyToken({
      spaceUri: space,
      generation: 1,
      encryptionKey,
    });
    const worker = createSpacesWorker({
      projection,
      lexicons,
      service: {
        endpoint: "https://spaces.atmo.garden",
        audience,
      },
      notificationRegistration: "enabled",
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      },
    });
    const queued: Record<string, unknown>[] = [];
    const env = {
      DB: db,
      SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
      SPACES_QUEUE: {
        async send(message: Record<string, unknown>) {
          queued.push(message);
        },
      },
    };

    // confirmRegistration verifies token and echoes challenge.
    const confirm = (body: Record<string, unknown>) =>
      worker.fetch!(
        new Request(
          "https://spaces.atmo.garden/xrpc/com.atproto.space.confirmRegistration",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        ) as never,
        env,
        context(),
      );
    expect(
      (await confirm({ space, token: "wrong", challenge: "abc" })).status,
    ).toBe(403);
    const confirmed = await confirm({
      space,
      token: notifyToken,
      challenge: "challenge-123",
    });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ challenge: "challenge-123" });

    // Disabled notification registration rejects confirmRegistration even with a valid token.
    const disabledWorker = createSpacesWorker({
      projection,
      lexicons,
      service: { endpoint: "https://spaces.atmo.garden", audience },
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      },
    });
    expect(
      (
        await disabledWorker.fetch!(
          new Request(
            "https://spaces.atmo.garden/xrpc/com.atproto.space.confirmRegistration",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                space,
                token: notifyToken,
                challenge: "challenge-123",
              }),
            },
          ) as never,
          env,
          context(),
        )
      ).status,
    ).toBe(403);

    // notifySpaceUpdate rejects invalid tokens with non-retryable 400.
    const notify = (body: Record<string, unknown>) =>
      worker.fetch!(
        new Request(
          "https://spaces.atmo.garden/xrpc/com.atproto.space.notifySpaceUpdate",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        ) as never,
        env,
        context(),
      );
    expect(
      (
        await notify({
          space,
          token: "bad-token",
          update: { $type: "com.atproto.space.notifySpaceUpdate#spaceDeleted" },
        })
      ).status,
    ).toBe(400);

    // #repoWrite carries space sequencing to the sync job.
    const writeUpdate = {
      $type: "com.atproto.space.defs#repoWrite",
      repo: "did:plc:bob",
      repoRev: "3mabcdefghi2a",
      data: { $bytes: Buffer.alloc(32).toString("base64") },
      spaceRev: "3mabcdefghi2c",
      prevSpaceRev: "3mabcdefghi2b",
    };
    expect(
      (await notify({ space, token: notifyToken, update: writeUpdate })).status,
    ).toBe(202);
    expect(
      (
        await notify({
          space,
          token: notifyToken,
          update: { ...writeUpdate, prevSpaceRev: 7 },
        })
      ).status,
    ).toBe(400);

    // #repoRemoved enqueues writer removal with sequencing.
    expect(
      (
        await notify({
          space,
          token: notifyToken,
          update: {
            $type: "com.atproto.space.defs#repoRemoved",
            repo: "did:plc:bob",
            spaceRev: "3mabcdefghi2d",
            prevSpaceRev: "3mabcdefghi2c",
          },
        })
      ).status,
    ).toBe(202);

    // #spaceDeleted enqueues confirmation rather than dropping on the notice alone.
    expect(
      (
        await notify({
          space,
          token: notifyToken,
          update: { $type: "com.atproto.space.notifySpaceUpdate#spaceDeleted" },
        })
      ).status,
    ).toBe(200);

    // #registrationExpired enqueues reauthorization when active.
    expect(
      (
        await notify({
          space,
          token: notifyToken,
          update: {
            $type: "com.atproto.space.notifySpaceUpdate#registrationExpired",
            spaceRev: "3mabcdefghi2e",
          },
        })
      ).status,
    ).toBe(200);

    expect(queued).toMatchObject([
      {
        kind: "repo",
        repo: "did:plc:bob",
        rev: "3mabcdefghi2a",
        spaceRev: "3mabcdefghi2c",
        prevSpaceRev: "3mabcdefghi2b",
      },
      {
        kind: "repoRemoved",
        repo: "did:plc:bob",
        spaceRev: "3mabcdefghi2d",
        prevSpaceRev: "3mabcdefghi2c",
      },
      { kind: "confirmDeletion", space },
      { kind: "reauthorize", space, spaceRev: "3mabcdefghi2e" },
    ]);

    // Another worker holds this writer's lease: both repo and repoRemoved retry.
    await db
      .prepare(
        `INSERT INTO spaces_sync_leases
           (space_uri, space_generation, repo_did, owner, expires_at)
         VALUES (?, 1, 'did:plc:bob', 'other-worker', ?)`,
      )
      .bind(space, Date.now() + 60_000)
      .run();
    for (const job of [queued[0], queued[1]]) {
      const ack = vi.fn();
      const retry = vi.fn();
      await worker.queue!(
        { messages: [{ body: job, ack, retry }] } as never,
        env,
        context(),
      );
      expect(retry).toHaveBeenCalledWith({ delaySeconds: 5 });
      expect(ack).not.toHaveBeenCalled();
    }
  });

  it("requires an application authorizer only for managing-app policies", () => {
    const base = {
      projection,
      lexicons,
      service: {
        endpoint: "https://spaces.atmo.garden",
        audience,
      },
    };
    expect(() =>
      createSpacesWorker({
        ...base,
        spaceTypes: {
          // Neither a policy nor an authority hook.
          "garden.atmo.circle": { collections: [collection] },
        },
      }),
    ).toThrow(/explicit supported policy/);
    expect(() =>
      createSpacesWorker({
        ...base,
        spaceTypes: {
          "garden.atmo.circle": {
            collections: [collection],
            policy: {
              $type: "com.atproto.managedspace.policy",
              managingApp: audience,
            },
          },
        },
      }),
    ).toThrow(/Managing-app/);
    expect(() =>
      createSpacesWorker({
        ...base,
        spaceTypes: {
          "garden.atmo.circle": {
            collections: [collection],
            policy: { $type: "com.atproto.memberspace.policy" },
          },
        },
      }),
    ).not.toThrow();
  });

  it("refuses a prepareRecord hook that is no function or names no Space collection", () => {
    const base = {
      projection,
      lexicons,
      service: { endpoint: "https://spaces.atmo.garden", audience },
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" as const },
        },
      },
    };
    expect(() =>
      createSpacesWorker({
        ...base,
        prepareRecord: { "garden.atmo.other": (record) => record },
      }),
    ).toThrow(/unknown Space collection/);
    expect(() =>
      createSpacesWorker({
        ...base,
        prepareRecord: { [collection]: "strip" as never },
      }),
    ).toThrow(/must be a function/);
  });
});
