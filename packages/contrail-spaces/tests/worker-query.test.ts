import {
  bindRecordValidationLexicons,
  createIngestEvent,
  ingestRecords,
  resolveConfig,
} from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { describe, expect, it, vi } from "vitest";
import { createIsolatedProjection } from "../src/isolated-projection";
import { createSpacesWorker } from "../src/worker";
import {
  ensureSpaceWatch,
  initSpacesStorage,
  spaceNotifyToken,
} from "../src/storage";
import { spaceProjectionKey } from "../src/uri";

const issuer = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const space = `at:space/${issuer}/garden.atmo.circle/self`;
const collection = "garden.atmo.circle.note";
const otherCollection = "garden.atmo.circle.other";
const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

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

function context(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

describe("Spaces Worker private query boundary", () => {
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
      projection: createIsolatedProjection({ kind: "isolated", key: spaceProjectionKey(space, 1) }),
      skipDiagnostics: true,
    });

    const worker = createSpacesWorker({
      projection,
      lexicons,
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: {
            $type: "com.atproto.memberspace.policy",
          },
          skey: "self",
        },
      },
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
      { authorization: "Bearer unused" },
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
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      },
    });
    for (const path of ["/.well-known/contrail-spaces", "/.well-known/did.json", "/subscribe", "/xrpc/com.atproto.managedspace.checkAccess", "/xrpc/garden.atmo.circle.listSpaces"]) {
      const response = await worker.fetch!(new Request(`https://spaces.atmo.garden${path}`) as never, {} as never, context());
      expect(response.status).toBe(404);
    }
  });

  it.each([undefined, "not a URL", "file:///tmp"])("rejects an invalid static notification endpoint: %s", (notificationEndpoint) => {
    expect(() => createSpacesWorker({
      projection, lexicons, spaceTypes: {}, notificationRegistration: "enabled", notificationEndpoint,
    })).toThrow(/notificationEndpoint/);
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
      notificationEndpoint: "https://spaces.atmo.garden",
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

  it("refuses a prepareRecord hook that is no function or names no Space collection", () => {
    const base = {
      projection,
      lexicons,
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
