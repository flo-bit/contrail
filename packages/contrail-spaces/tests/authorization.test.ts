import {
  bindRecordValidationLexicons,
  createIngestEvent,
  ingestRecords,
  resolveConfig,
} from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { describe, expect, it } from "vitest";
import {
  isPolicyRead,
  kemMethod,
  publishedPolicy,
} from "./fixtures/published-policy";
import { createIsolatedProjection } from "../src/isolated-projection";
import {
  advanceSpaceRev,
  ensureSpaceWatch,
  getSpaceWatch,
  hasAccessLease,
  initSpacesStorage,
  loadCredential,
  saveAccessLease,
  saveCredential,
  updateWatch,
} from "../src/storage";
import { spaceProjectionKey } from "../src/uri";
import { createSpacesWorker } from "../src/worker";

const owner = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const viewer = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const otherViewer = "did:plc:cccccccccccccccccccccccc";
const space = `at:space/${owner}/garden.atmo.circle/self`;
const otherSpace = space.replace(/self$/, "other");
const collection = "garden.atmo.circle.note";
const uri = `${space}/${owner}/${collection}/one`;
const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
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
          properties: { text: { type: "string" } },
        },
      },
    },
  },
];

async function fixture(response: () => Response | Promise<Response>) {
  const projection = resolveConfig({
    namespace: "garden.atmo.circle",
    profiles: [],
    collections: { note: { collection, validate: true } },
    validation: { verifyCid: false },
  });
  bindRecordValidationLexicons(projection, lexicons);
  const db = createSqliteDatabase(":memory:");
  await initSpacesStorage(db, projection);
  for (const spaceUri of [space, otherSpace]) {
    await ensureSpaceWatch(db, { spaceUri, policy: "com.atproto.memberspace.policy" as const });
    for (const userDid of [viewer, otherViewer]) {
      await saveAccessLease(db, {
        userDid,
        spaceUri,
        generation: 1,
        expiresAt: Date.now() + 60_000,
        evidence: "original-grant",
      });
    }
  }
  // Seed the unrelated generation directly: grant writes now reject generation drift.
  await db.prepare(`INSERT INTO spaces_access_leases
    (user_did, space_uri, space_generation, expires_at, evidence, created_at)
    VALUES (?, ?, 2, ?, 'another-generation', ?)`)
    .bind(viewer, space, Date.now() + 60_000, Date.now()).run();
  await saveCredential(db, {
    spaceUri: space,
    generation: 1,
    viewerDid: otherViewer,
    encryptionKey,
    credential: {
      format: "http-signature-v1",
      token: "other-member-sync-credential",
      privateKey: "unused",
      expiresAt: Date.now() + 60_000,
    },
  });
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
        value: { $type: collection, text: "private content" },
        timeUs: 1_000_000,
      }),
    ],
    projection,
    {
      projection: createIsolatedProjection({
        scope: { kind: "isolated", key: spaceProjectionKey(space, 1) },
        partition: owner,
        generation: 1,
        activate: true,
      }),
      skipDiagnostics: true,
    },
  );
  const worker = createSpacesWorker({
    projection,
    lexicons,
    service: {
      endpoint: "https://provider.example",
      audience: "did:web:provider.example#spaces",
    },
    spaceTypes: {
      "garden.atmo.circle": {
        collections: [collection],
        policy: { $type: "com.atproto.memberspace.policy" },
      },
    },
    protocol: {
      async fetch(input) {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname === "plc.directory") {
          return Response.json({
            id: owner,
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: "https://pds.example",
              },
            ],
          });
        }
        expect(url.pathname).toBe("/xrpc/com.atproto.space.authorizeSpaceSync");
        return response();
      },
    },
  });
  const runtime = worker.integrated(
    {
      DB: db,
      SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
    },
    { waitUntil() {} } as unknown as ExecutionContext,
  );
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const delegation = `${part({})}.${part({ iss: viewer, sub: space, exp: Date.now() / 1000 + 60 })}.signature`;
  return {
    db,
    runtime,
    authorize: () =>
      runtime.authorizeSpace({ userDid: viewer, space, delegation }),
  };
}

describe("Space reauthorization failures", () => {
  it.each([
    ["AccountNotAuthorized", 400],
    ["SpaceNotFound", 400],
    ["CredentialRevoked", 400],
    ["AppNotAuthorized", 400],
    ["NotAuthorized", 403],
  ] as const)(
    "revokes only the denied viewer's exact-Space lease on %s (%s)",
    async (code, status) => {
      const { db, runtime, authorize } = await fixture(() =>
        Response.json({ error: code }, { status }),
      );
      expect(
        (await runtime.listSpaceRecords({ userDid: viewer, space, collection }))
          .records,
      ).toHaveLength(1);
      await expect(authorize()).rejects.toMatchObject({
        code,
        outcome: "refused",
      });
      expect(
        await hasAccessLease(db, {
          userDid: viewer,
          spaceUri: space,
          generation: 1,
        }),
      ).toBe(false);
      await expect(
        runtime.listSpaceRecords({ userDid: viewer, space, collection }),
      ).rejects.toMatchObject({ code: "Forbidden" });
      await expect(
        runtime.getSpaceRecord({ userDid: viewer, space, collection, uri }),
      ).rejects.toMatchObject({ code: "Forbidden" });
      expect(
        (await runtime.listSpaces({ userDid: viewer })).spaces.map(
          (entry) => entry.uri,
        ),
      ).toEqual([otherSpace]);
      expect(
        (
          await runtime.getSpaceRecord<{ value: { text: string } }>({
            userDid: otherViewer,
            space,
            collection,
            uri,
          })
        ).record.value.text,
      ).toBe("private content");
      expect(
        (await runtime.listSpaceRecords({ userDid: owner, space, collection }))
          .records,
      ).toHaveLength(1);
      expect(await getSpaceWatch(db, space)).toMatchObject({
        status: "active",
        generation: 1,
      });
      expect(
        (
          await loadCredential(db, {
            spaceUri: space,
            generation: 1,
            encryptionKey,
          })
        )?.credential.token,
      ).toBe("other-member-sync-credential");
      expect(
        await hasAccessLease(db, {
          userDid: viewer,
          spaceUri: space,
          generation: 2,
        }),
      ).toBe(true);
    },
  );

  it.each([
    // Token, scope and consent problems: sign in again, nothing is revoked.
    ["InvalidDelegationToken", 400, "reauthorize", "InvalidDelegationToken"],
    ["AuthRequired", 401, "reauthorize", "AuthRequired"],
    ["ScopeMissing", 403, "reauthorize", "ScopeMissing"],
    // A bare 401/403 without a known XRPC code, or a CDN's HTML page.
    ["Forbidden", 403, "unavailable", "Forbidden"],
    [null, 403, "unavailable", "UpstreamFailure"],
    [null, 401, "unavailable", "UpstreamFailure"],
  ] as const)(
    "keeps the lease on %s (%s): %s",
    async (code, status, outcome, reported) => {
      const { db, runtime, authorize } = await fixture(() =>
        code
          ? Response.json({ error: code }, { status })
          : new Response("<html><body>Access denied</body></html>", {
              status,
              headers: { "content-type": "text/html" },
            }),
      );
      await expect(authorize()).rejects.toMatchObject({
        name: "SpacesRuntimeError",
        code: reported,
        outcome,
      });
      expect(
        await hasAccessLease(db, {
          userDid: viewer,
          spaceUri: space,
          generation: 1,
        }),
      ).toBe(true);
      expect(
        (await runtime.listSpaceRecords({ userDid: viewer, space, collection }))
          .records,
      ).toHaveLength(1);
      expect(await getSpaceWatch(db, space)).toMatchObject({ status: "active" });
    },
  );

  it.each(["server failure", "network failure"])(
    "keeps the previous lease on transient %s",
    async (failure) => {
      const { db, authorize } = await fixture(() => {
        if (failure === "network failure")
          throw new Error("Network unavailable");
        return Response.json({ error: "UpstreamFailure" }, { status: 503 });
      });
      await expect(authorize()).rejects.toThrow();
      expect(
        await hasAccessLease(db, {
          userDid: viewer,
          spaceUri: space,
          generation: 1,
        }),
      ).toBe(true);
    },
  );

  it("does not revoke a concurrently replaced read lease after a delayed denial", async () => {
    const { db, runtime, authorize } = await fixture(async () => {
      // A concurrent successful authorization replaced the observed grant.
      await saveAccessLease(db, {
        userDid: viewer,
        spaceUri: space,
        generation: 1,
        expiresAt: Date.now() + 60_000,
      });
      return Response.json({ error: "AccountNotAuthorized" }, { status: 400 });
    });
    await expect(authorize()).rejects.toMatchObject({
      code: "AccountNotAuthorized",
    });
    expect(
      await hasAccessLease(db, {
        userDid: viewer,
        spaceUri: space,
        generation: 1,
      }),
    ).toBe(true);
    expect(
      (await runtime.listSpaceRecords({ userDid: viewer, space, collection }))
        .records,
    ).toHaveLength(1);
  });

  it("evicts a failed initialization promise so later requests can recover", async () => {
    const projection = resolveConfig({
      namespace: "garden.atmo.circle",
      profiles: [],
      collections: { note: { collection, validate: true } },
    });
    const inner = createSqliteDatabase(":memory:");
    let failFirst = true;
    const flakyDb = {
      ...inner,
      prepare(sql: string) {
        if (failFirst) {
          failFirst = false;
          throw new Error("transient D1 outage");
        }
        return inner.prepare(sql);
      },
      batch: inner.batch.bind(inner),
    };
    const worker = createSpacesWorker({
      projection,
      lexicons,
      service: {
        endpoint: "https://provider.example",
        audience: "did:web:provider.example#spaces",
      },
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      },
    });
    const env = { DB: flakyDb, SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey };
    const ctx = { waitUntil() {} } as unknown as ExecutionContext;
    await expect(
      worker.integrated(env, ctx).listSpaces({ userDid: owner }),
    ).rejects.toMatchObject({
      name: "SpacesRuntimeError",
      outcome: "unavailable",
      cause: expect.objectContaining({ message: "transient D1 outage" }),
    });
    await expect(
      worker.integrated(env, ctx).listSpaces({ userDid: owner }),
    ).resolves.toEqual({ spaces: [], truncated: false });
  });

  it("does not shortcut an uncertified page cursor even if transport.spaceRev matches", async () => {
    const projection = resolveConfig({
      namespace: "garden.atmo.circle",
      profiles: [],
      collections: { note: { collection, validate: true } },
    });
    const db = createSqliteDatabase(":memory:");
    await initSpacesStorage(db, projection);
    const watch = await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    await advanceSpaceRev(db, watch, { spaceRev: "3m22222222225" });
    await updateWatch(db, space, {
      reconciledAt: Date.now(),
      nextReconcileAt: Date.now() + 300_000,
    });

    let returnedSpaceRev = "3m22222222225";
    const part = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const worker = createSpacesWorker({
      projection,
      lexicons,
      service: {
        endpoint: "https://provider.example",
        audience: "did:web:provider.example#spaces",
      },
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      },
      protocol: {
        async fetch(input) {
          const request = input instanceof Request ? input : new Request(input);
          const url = new URL(request.url);
          if (url.hostname === "plc.directory") {
            return Response.json({
              id: owner,
              verificationMethod: [kemMethod(owner)],
              service: [
                {
                  id: "#atproto_pds",
                  type: "AtprotoPersonalDataServer",
                  serviceEndpoint: "https://pds.example",
                },
              ],
            });
          }
          if (isPolicyRead(url))
            return publishedPolicy(request, space, {
              $type: "com.atproto.memberspace.policy",
              publishPolicy: true,
            });
          const body = (await request.json()) as { credentialKey: string };
          const now = Math.floor(Date.now() / 1000);
          return Response.json({
            credential: `${part({
              typ: "atproto-space-credential+jwt",
              kid: "#atproto",
            })}.${part({
              iss: owner,
              sub: space,
              iat: now,
              exp: now + 600,
              jti: "cred-1",
              cnf: { kid: body.credentialKey },
            })}.signature`,
            spaceRev: returnedSpaceRev,
          });
        },
      },
    });
    const queued: unknown[] = [];
    const env = {
      DB: db,
      SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
      SPACES_QUEUE: {
        async send(message: unknown) {
          queued.push(message);
        },
      },
    };
    const ctx = { waitUntil() {} } as unknown as ExecutionContext;
    const delegation = `${part({})}.${part({ iss: viewer, sub: space, exp: Date.now() / 1000 + 60 })}.signature`;

    // Already at 3m22222222225 with no failures, but no certified authority.
    await worker.integrated(env, ctx).authorizeSpace({
      userDid: viewer,
      space,
      delegation,
    });
    expect(queued.splice(0)).toEqual([{ kind: "reconcile", space }]);

    // Authority reports a newer spaceRev: reconcile is queued.
    returnedSpaceRev = "3m22222222226";
    await worker.integrated(env, ctx).authorizeSpace({
      userDid: viewer,
      space,
      delegation,
    });
    expect(queued).toEqual([{ kind: "reconcile", space }]);
  });

  it("keeps DID documents across integrated() calls", async () => {
    const projection = resolveConfig({
      namespace: "garden.atmo.circle",
      profiles: [],
      collections: { note: { collection, validate: true } },
    });
    const db = createSqliteDatabase(":memory:");
    await initSpacesStorage(db, projection);
    const watch = await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    await advanceSpaceRev(db, watch, { spaceRev: "3m22222222225" });
    const part = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    let lookups = 0;
    const worker = createSpacesWorker({
      projection,
      lexicons,
      service: {
        endpoint: "https://provider.example",
        audience: "did:web:provider.example#spaces",
      },
      spaceTypes: {
        "garden.atmo.circle": {
          collections: [collection],
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      },
      protocol: {
        async fetch(input) {
          const request = input instanceof Request ? input : new Request(input);
          const url = new URL(request.url);
          if (url.hostname === "plc.directory") {
            lookups++;
            return Response.json({
              id: owner,
              verificationMethod: [kemMethod(owner)],
              service: [
                {
                  id: "#atproto_pds",
                  type: "AtprotoPersonalDataServer",
                  serviceEndpoint: "https://pds.example",
                },
              ],
            });
          }
          if (isPolicyRead(url))
            return publishedPolicy(request, space, {
              $type: "com.atproto.memberspace.policy",
              publishPolicy: true,
            });
          const body = (await request.json()) as { credentialKey: string };
          const now = Math.floor(Date.now() / 1000);
          return Response.json({
            credential: `${part({
              typ: "atproto-space-credential+jwt",
              kid: "#atproto",
            })}.${part({
              iss: owner,
              sub: space,
              iat: now,
              exp: now + 600,
              jti: "cred-1",
              cnf: { kid: body.credentialKey },
            })}.signature`,
            spaceRev: "3m22222222225",
          });
        },
      },
    });
    const env = {
      DB: db,
      SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
      SPACES_QUEUE: { async send() {} },
    };
    const ctx = { waitUntil() {} } as unknown as ExecutionContext;
    const delegation = `${part({})}.${part({ iss: viewer, sub: space, exp: Date.now() / 1000 + 60 })}.signature`;
    for (let call = 0; call < 2; call++) {
      await worker.integrated(env, ctx).authorizeSpace({
        userDid: viewer,
        space,
        delegation,
      });
    }
    expect(lookups).toBe(1);
  });
});
