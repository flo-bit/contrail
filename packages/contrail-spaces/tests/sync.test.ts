import { P256Keypair } from "@atproto/crypto";
import { lexToJson } from "@atproto/lex-json";
import {
  bindRecordValidationProvider,
  resolveConfig,
} from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import {
  activateIsolatedPartitionStatement,
  queryIsolatedRecords,
} from "../src/isolated-projection";
import {
  COMMIT_MAC_PROFILE,
  createCommitMacHeaders,
  createRecordMacHeaders,
  decapsulate,
  parseMacRequest,
  RECORD_MAC_PROFILE,
  RepoCommit,
  serializeRecord,
  writeRepoStar,
  type SpaceCommit,
} from "@atproto/space";
import type {
  DidString,
  SpaceAtUriString,
  SpaceRefString,
  TidString,
} from "@atproto/syntax";
import { describe, expect, it, vi } from "vitest";
import { SpaceCredentialTransport, type RepoOp } from "../src/protocol";
import { createSpaceRecordValidation } from "../src/validation";
import {
  DEFAULT_SPACES_SYNC_BUDGET,
  isRemovalOf,
  resolveSpacesSyncBudget,
  SpacesSyncEngine,
} from "../src/sync";
import {
  ensureSpaceWatch,
  getRepoState,
  getSpaceWatch,
  hasAccessLease,
  initSpacesStorage,
  loadCredential,
  saveAccessLease,
  saveCredential,
  updateWatch,
  type SpaceRepoState,
  type SpaceWatch,
} from "../src/storage";
import { spaceProjectionKey } from "../src/uri";
import { checkpointPolicy, POLICY_COLLECTION } from "../src/anonymous";

const SPACE = "at:space/did:plc:alice/garden.atmo.circle/self" as SpaceRefString;
const WRITER = "did:plc:bob" as DidString;
const COLLECTION = "garden.atmo.circle.note";
const EXCLUDED_COLLECTION = "garden.atmo.circle.rsvp";
const T1 = "3m22222222222" as TidString;
const T2 = "3m22222222223" as TidString;
const T3 = "3m22222222224" as TidString;
const T4 = "3m22222222225" as TidString;
const T5 = "3m22222222226" as TidString;

const projection = resolveConfig({
  namespace: "garden.atmo.circle",
  profiles: [],
  collections: {
    note: { collection: COLLECTION },
  },
});

function watch(): SpaceWatch {
  return {
    spaceUri: SPACE,
    authorityDid: "did:plc:alice",
    spaceType: "garden.atmo.circle",
    generation: 1,
    status: "active",
    registrationExpiresAt: null,
    registrationPdsUrl: null,
    nextReconcileAt: 0,
    lastReconciledAt: null,
    lastError: null,
    spaceRev: null,
    consecutiveFailures: 0,
    lastFullReconcileAt: null,
    policy: "com.atproto.memberspace.policy",
    publicRead: false,
    publicUntil: null,
  };
}

function localState(): SpaceRepoState {
  return {
    spaceUri: SPACE,
    spaceGeneration: 1,
    repoDid: WRITER,
    pdsUrl: "https://writer.test",
    visibleWriterGeneration: 1,
    rev: T1,
    ltHash: new RepoCommit().setHash.state(),
    commitHash: new Uint8Array(32),
  };
}

const kem = await P256Keypair.create();
const MEMBERS_POLICY = {
  $type: "com.atproto.memberspace.policy",
  publishPolicy: true,
};

async function policyResponse(
  headers?: HeadersInit,
  policy: Record<string, string | boolean | string[]> = MEMBERS_POLICY,
  options: { wrongUri?: boolean; badMac?: boolean; tamper?: boolean } = {},
) {
  const macReq = parseMacRequest(
    new Headers(headers).get("accept-signature") ?? undefined,
    RECORD_MAC_PROFILE,
  )!;
  const sharedSecret = decapsulate(kem, macReq.keyShare);
  const value = { $type: "com.atproto.space.policy", policy };
  const record = await serializeRecord(
    "com.atproto.space.policy",
    "self",
    value,
  );
  const uri =
    `${SPACE}/${options.wrongUri ? WRITER : "did:plc:alice"}/com.atproto.space.policy/self` as SpaceAtUriString;
  const { headers: macHeaders } = createRecordMacHeaders(uri, record.cid, {
    ...macReq,
    sharedSecret: options.badMac ? new Uint8Array(32) : sharedSecret,
  });
  return Response.json(
    {
      uri,
      cid: record.cid.toString(),
      value: options.tamper ? { ...value, extra: true } : value,
    },
    { headers: macHeaders },
  );
}

function policyTransport(
  policy: Parameters<typeof policyResponse>[1] = MEMBERS_POLICY,
  options: Parameters<typeof policyResponse>[2] = {},
) {
  return {
    fetch: async (
      input: string | URL,
      init?: RequestInit,
      audience?: string,
    ) => {
      const url = new URL(input);
      expect(url.pathname).toBe("/xrpc/com.atproto.space.getRecord");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        space: SPACE,
        repo: "did:plc:alice",
        collection: "com.atproto.space.policy",
        rkey: "self",
      });
      expect(audience).toBe("did:plc:alice");
      return policyResponse(init?.headers, policy, options);
    },
  } as unknown as SpaceCredentialTransport;
}

async function connect(db: SpacesSyncEngine["db"], engine: SpacesSyncEngine) {
  await ensureSpaceWatch(db, { spaceUri: SPACE, policy: "com.atproto.memberspace.policy" as const });
  const stored = new SpaceCredentialTransport(
    "credential",
    await P256Keypair.create({ exportable: true }),
    Date.now() + 60_000,
  );
  await saveCredential(db, {
    spaceUri: SPACE,
    generation: 1,
    viewerDid: WRITER,
    encryptionKey: engine.config.credentialEncryptionKey,
    credential: await stored.serialize(),
  });
}

function encodedCommit(commit: SpaceCommit): Record<string, unknown> {
  const bytes = (value: Uint8Array) => ({
    $bytes: Buffer.from(value).toString("base64"),
  });
  return {
    ver: commit.ver,
    rev: commit.rev,
    repo: commit.repo,
    space: commit.space,
    data: bytes(commit.data),
  };
}

function transportFor(
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
): SpaceCredentialTransport {
  return {
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const response = await handler(
        new URL(input instanceof Request ? input.url : input),
        init,
      );
      const body = (await response.clone().json()) as {
        commit?: Record<string, unknown>;
      };
      if (body.commit) {
        const macReq = parseMacRequest(
          new Headers(init?.headers).get("accept-signature") ?? undefined,
          COMMIT_MAC_PROFILE,
        )!;
        const sharedSecret = decapsulate(kem, macReq.keyShare);
        const commit = {
          ...body.commit,
          data: Uint8Array.from(
            Buffer.from(
              (body.commit.data as { $bytes: string }).$bytes,
              "base64",
            ),
          ),
        } as SpaceCommit;
        const { headers } = createCommitMacHeaders(commit, {
          ...macReq,
          sharedSecret,
        });
        for (const [name, value] of Object.entries(headers)) {
          response.headers.set(name, value);
        }
      }
      return response;
    },
  } as unknown as SpaceCredentialTransport;
}

type IncrementalRepo = (
  watch: SpaceWatch,
  local: SpaceRepoState,
  transport: SpaceCredentialTransport,
  assertLease: () => Promise<void>,
  deadline?: number,
) => Promise<void>;

function incremental(engine: SpacesSyncEngine): IncrementalRepo {
  return (
    engine as unknown as { incrementalRepo: IncrementalRepo }
  ).incrementalRepo.bind(engine);
}

async function engineFor(
  syncBudget?: {
    maxIncrementalOperations?: number;
    recoveryBatchSize?: number;
  },
  config = projection,
  extra: Partial<ConstructorParameters<typeof SpacesSyncEngine>[1]> = {},
) {
  const db = createSqliteDatabase(":memory:");
  await initSpacesStorage(db, config);
  const engine = new SpacesSyncEngine(db, {
    projection: config,
    spaceTypes: {
      "garden.atmo.circle": {
        collections: [COLLECTION],
        policy: { $type: "com.atproto.memberspace.policy" },
      },
    },
    serviceAudience: "did:web:provider.test#spaces",
    serviceEndpoint: "https://provider.test",
    credentialEncryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    syncBudget,
    ...extra,
  });
  vi.spyOn(engine.identities, "resolvePds").mockResolvedValue(
    "https://writer.test",
  );
  vi.spyOn(engine.identities, "resolveKemKey").mockResolvedValue(
    kem.did() as DidString,
  );
  return { db, engine };
}

async function validatedProjection(verifyCid = true) {
  return (await validatedProjections(verifyCid)).config;
}

/** The projection, and the same one without core's CID re-check as the worker
 * builds it for `prepareRecord`. */
async function validatedProjections(verifyCid = true) {
  const config = resolveConfig({
    namespace: "garden.atmo.circle",
    profiles: [],
    collections: { note: { collection: COLLECTION, validate: true } },
    validation: { verifyCid },
  });
  const validation = createSpaceRecordValidation(
    [
      {
        lexicon: 1,
        id: COLLECTION,
        defs: {
          main: {
            type: "record",
            key: "any",
            record: {
              type: "object",
              required: ["text"],
              properties: {
                text: { type: "string" },
                subject: { type: "string" },
                data: { type: "bytes" },
                ref: { type: "cid-link" },
              },
            },
          },
        },
      },
    ],
    [COLLECTION],
  );
  await validation.ready;
  bindRecordValidationProvider(config, validation.validate);
  const prepared = {
    ...config,
    validation: { ...config.validation, verifyCid: false },
  };
  bindRecordValidationProvider(prepared, validation.validate);
  return { config, prepared };
}

type RecoverRepo = (
  watch: SpaceWatch,
  repo: string,
  transport: SpaceCredentialTransport,
  lease: () => Promise<void>,
) => Promise<void>;

function recovery(engine: SpacesSyncEngine): RecoverRepo {
  return (engine as unknown as { recoverRepo: RecoverRepo }).recoverRepo.bind(
    engine,
  );
}

function starTransport(
  commit: SpaceCommit,
  records: Awaited<ReturnType<typeof serializeRecord>>[],
): SpaceCredentialTransport {
  return {
    fetch: async (_input: unknown, init?: RequestInit) => {
      const macReq = parseMacRequest(
        new Headers(init?.headers).get("accept-signature") ?? undefined,
        COMMIT_MAC_PROFILE,
      )!;
      const sharedSecret = decapsulate(kem, macReq.keyShare);
      const chunks: Uint8Array[] = [];
      for await (const chunk of writeRepoStar(commit, records))
        chunks.push(chunk);
      const { headers } = createCommitMacHeaders(commit, {
        ...macReq,
        sharedSecret,
      });
      return new Response(Buffer.concat(chunks), {
        headers: { "content-type": "application/vnd.dasl.star", ...headers },
      });
    },
  } as unknown as SpaceCredentialTransport;
}

function opsTransport(
  ops: RepoOp[],
  commit: SpaceCommit,
): SpaceCredentialTransport {
  return transportFor(() =>
    Response.json({ ops, commit: encodedCommit(commit) }),
  );
}

describe("Spaces incremental synchronization", () => {
  it("binds unprojected policy changes and deletions to each verified authority checkpoint", async () => {
    const { db, engine } = await engineFor();
    const repo = watch().authorityDid as DidString;
    let state = { ...localState(), repoDid: repo as string };
    const policy = await serializeRecord(POLICY_COLLECTION, "self", {
      $type: POLICY_COLLECTION,
      policy: MEMBERS_POLICY,
    });
    const other = await serializeRecord(EXCLUDED_COLLECTION, "extra", {
      text: "other",
    });
    for (const [rev, records, op, expected] of [
      [
        T2,
        [policy],
        {
          collection: POLICY_COLLECTION,
          rkey: "self",
          cid: policy.cid.toString(),
          prev: null,
        },
        policy.cid.toString(),
      ],
      [
        T3,
        [policy, other],
        {
          collection: EXCLUDED_COLLECTION,
          rkey: "extra",
          cid: other.cid.toString(),
          prev: null,
        },
        policy.cid.toString(),
      ],
      [
        T4,
        [other],
        {
          collection: POLICY_COLLECTION,
          rkey: "self",
          cid: null,
          prev: policy.cid.toString(),
        },
        null,
      ],
    ] as const) {
      const commit = RepoCommit.fromRecords([...records]).toCommit({
        space: SPACE,
        repo,
        rev,
      });
      const transport = transportFor(() =>
        Response.json({ ops: [{ ...op, rev }], commit: encodedCommit(commit) }),
      );
      await incremental(engine)(watch(), state, transport, async () => {});
      expect(await checkpointPolicy(db, state)).toBeNull();
      state = (await getRepoState(db, watch(), repo))!;
      expect(await checkpointPolicy(db, state)).toEqual({
        policy_cid: expected,
      });
    }
  });

  it("applies multi-page listRepoOps where every page carries commit and MAC", async () => {
    const { db, engine } = await engineFor();
    const first = await serializeRecord(COLLECTION, "one", { text: "first" });
    const second = await serializeRecord(COLLECTION, "two", { text: "second" });
    const finalCommit = RepoCommit.fromRecords([first, second]).toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T3,
    });
    const pages = [
      {
        ops: [
          {
            rev: T2,
            collection: COLLECTION,
            rkey: "one",
            cid: first.cid.toString(),
            prev: null,
            value: { text: "first" },
          },
        ],
        commit: encodedCommit(finalCommit),
        cursor: "page2",
      },
      {
        ops: [
          {
            rev: T3,
            collection: COLLECTION,
            rkey: "two",
            cid: second.cid.toString(),
            prev: null,
            value: { text: "second" },
          },
        ],
        commit: encodedCommit(finalCommit),
      },
    ];
    let index = 0;
    const transport = transportFor(() => Response.json(pages[index++]));
    await db.batch([
      activateIsolatedPartitionStatement(db, {
        scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
        partition: WRITER,
        generation: 1,
      }),
    ]);
    await incremental(engine)(watch(), localState(), transport, async () => {});
    const result = await queryIsolatedRecords(db, projection, {
      scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
      collection: COLLECTION,
    });
    expect(
      result.records.map((row) => JSON.parse(row.record!).text).sort(),
    ).toEqual(["first", "second"]);
    expect((await getRepoState(db, watch(), WRITER))?.rev).toBe(T3);
  });

  it.each([true, false])(
    "retracts schema-invalid updates without losing the authenticated checkpoint (verifyCid=%s)",
    async (verifyCid) => {
      const config = await validatedProjection(verifyCid);
      const { db, engine } = await engineFor(undefined, config);
      const scope = {
        kind: "isolated" as const,
        key: spaceProjectionKey(SPACE, 1),
      };
      const before = await serializeRecord(COLLECTION, "one", {
        $type: COLLECTION,
        text: "before",
      });
      await recovery(engine)(
        watch(),
        WRITER,
        starTransport(
          RepoCommit.fromRecords([before]).toCommit({
            space: SPACE,
            repo: WRITER,
            rev: T3,
          }),
          [before],
        ),
        async () => {},
      );
      const checkpoint = (await getRepoState(db, watch(), WRITER))!;
      const invalidValue = { $type: COLLECTION, text: 123 };
      const invalid = await serializeRecord(COLLECTION, "one", invalidValue);
      const invalidCommit = RepoCommit.fromRecords([invalid]).toCommit({
        space: SPACE,
        repo: WRITER,
        rev: T4,
      });
      await incremental(engine)(
        watch(),
        checkpoint,
        opsTransport(
          [
            {
              rev: T4,
              collection: COLLECTION,
              rkey: "one",
              cid: invalid.cid.toString(),
              prev: before.cid.toString(),
              value: invalidValue,
            },
          ],
          invalidCommit,
        ),
        async () => {},
      );
      expect(
        (
          await queryIsolatedRecords(db, config, {
            scope,
            collection: COLLECTION,
          })
        ).records,
      ).toEqual([]);
      const invalidCheckpoint = (await getRepoState(db, watch(), WRITER))!;
      expect(invalidCheckpoint).toMatchObject({
        rev: T4,
        commitHash: invalidCommit.data,
        visibleWriterGeneration: 1,
      });
      expect(
        await db
          .prepare(
            "SELECT operation, cid, source_revision FROM isolated_record_versions WHERE uri = ?",
          )
          .bind(`${SPACE}/${WRITER}/${COLLECTION}/one`)
          .first(),
      ).toEqual({
        operation: "delete",
        cid: invalid.cid.toString(),
        source_revision: T4,
      });

      // A fresh recovery of the same authenticated source must agree.
      const fresh = await engineFor(undefined, config);
      await recovery(fresh.engine)(
        watch(),
        WRITER,
        starTransport(invalidCommit, [invalid]),
        async () => {},
      );
      expect(
        (
          await queryIsolatedRecords(fresh.db, config, {
            scope,
            collection: COLLECTION,
          })
        ).records,
      ).toEqual([]);
      expect(
        (await getRepoState(fresh.db, watch(), WRITER))?.commitHash,
      ).toEqual(invalidCheckpoint.commitHash);

      // Later valid writes start from the rejected record's real CID/LtHash.
      const restoredValue = { $type: COLLECTION, text: "restored" };
      const restored = await serializeRecord(COLLECTION, "one", restoredValue);
      await incremental(engine)(
        watch(),
        invalidCheckpoint,
        opsTransport(
          [
            {
              rev: T5,
              collection: COLLECTION,
              rkey: "one",
              cid: restored.cid.toString(),
              prev: invalid.cid.toString(),
              value: restoredValue,
            },
          ],
          RepoCommit.fromRecords([restored]).toCommit({
            space: SPACE,
            repo: WRITER,
            rev: T5,
          }),
        ),
        async () => {},
      );
      expect(
        (
          await queryIsolatedRecords(db, config, {
            scope,
            collection: COLLECTION,
          })
        ).records.map((row) => JSON.parse(row.record!)),
      ).toEqual([restoredValue]);
      expect((await getRepoState(db, watch(), WRITER))?.rev).toBe(T5);
    },
  );

  it.each([true, false])(
    "rejects mismatched values before projection/checkpoint writes (verifyCid=%s)",
    async (verifyCid) => {
      const { config, prepared } = await validatedProjections(verifyCid);
      // Also with a prepareRecord hook, and a cleaned record in the batch.
      const seen: unknown[] = [];
      const { db, engine } = await engineFor(undefined, config, {
        prepareRecord: {
          [COLLECTION]: (record) => {
            seen.push(record.text);
            const { data: _data, ...rest } = record;
            return rest;
          },
        },
        preparedProjection: prepared,
      });
      const before = { $type: COLLECTION, text: "verified" };
      const oldRecord = await serializeRecord(COLLECTION, "one", before);
      const oldCommit = RepoCommit.fromRecords([oldRecord]).toCommit({
        space: SPACE,
        repo: WRITER,
        rev: T3,
      });
      await db.batch([
        activateIsolatedPartitionStatement(db, {
          scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
          partition: WRITER,
          generation: 1,
        }),
      ]);
      await incremental(engine)(
        watch(),
        localState(),
        opsTransport(
          [
            {
              rev: T3,
              collection: COLLECTION,
              rkey: "one",
              cid: oldRecord.cid.toString(),
              prev: null,
              value: before,
            },
          ],
          oldCommit,
        ),
        async () => {},
      );
      const checkpoint = (await getRepoState(db, watch(), WRITER))!;
      const updated = await serializeRecord(COLLECTION, "one", {
        $type: COLLECTION,
        text: "updated",
      });
      const strippedValue = { $type: COLLECTION, text: "stripped", data: 1 };
      const stripped = await serializeRecord(COLLECTION, "two", strippedValue);
      const commit = RepoCommit.fromRecords([updated, stripped]).toCommit({
        space: SPACE,
        repo: WRITER,
        rev: T4,
      });
      await expect(
        incremental(engine)(
          watch(),
          checkpoint,
          opsTransport(
            [
              {
                rev: T4,
                collection: COLLECTION,
                rkey: "two",
                cid: stripped.cid.toString(),
                prev: null,
                value: strippedValue,
              },
              {
                rev: T4,
                collection: COLLECTION,
                rkey: "one",
                cid: updated.cid.toString(),
                prev: oldRecord.cid.toString(),
                value: { $type: COLLECTION, text: "tampered" },
              },
            ],
            commit,
          ),
          async () => {},
        ),
      ).rejects.toThrow(/record CID verification failed/);
      // The hook cleaned the first record and never saw the forged value.
      expect(seen).toEqual(["verified", "stripped"]);
      expect(await getRepoState(db, watch(), WRITER)).toEqual(checkpoint);
      const result = await queryIsolatedRecords(db, config, {
        scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
        collection: COLLECTION,
      });
      expect(result.records.map((row) => JSON.parse(row.record!))).toEqual([
        before,
      ]);
      expect(
        await db
          .prepare("SELECT source_revision FROM isolated_record_versions")
          .first(),
      ).toEqual({ source_revision: T3 });
    },
  );

  it.each(["incremental", "recovery"])(
    "preserves bytes and CID links through %s projection",
    async (mode) => {
      const config = await validatedProjection();
      const { db, engine } = await engineFor(undefined, config);
      const target = await serializeRecord(COLLECTION, "target", {
        text: "target",
      });
      const value = {
        $type: COLLECTION,
        text: "binary",
        data: new Uint8Array([1, 2, 3]),
        ref: target.cid,
      };
      const record = await serializeRecord(COLLECTION, "one", value);
      const commit = RepoCommit.fromRecords([record]).toCommit({
        space: SPACE,
        repo: WRITER,
        rev: T3,
      });
      if (mode === "incremental") {
        await db.batch([
          activateIsolatedPartitionStatement(db, {
            scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
            partition: WRITER,
            generation: 1,
          }),
        ]);
        await incremental(engine)(
          watch(),
          localState(),
          transportFor(() =>
            Response.json({
              ops: [
                {
                  rev: T3,
                  collection: COLLECTION,
                  rkey: "one",
                  cid: record.cid.toString(),
                  prev: null,
                  value: lexToJson(value),
                },
              ],
              commit: encodedCommit(commit),
            }),
          ),
          async () => {},
        );
      } else {
        await recovery(engine)(
          watch(),
          WRITER,
          starTransport(commit, [record]),
          async () => {},
        );
      }
      const result = await queryIsolatedRecords(db, config, {
        scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
        collection: COLLECTION,
      });
      expect(result.records.map((row) => JSON.parse(row.record!))).toEqual([
        lexToJson(value),
      ]);
      expect(result.records[0].cid).toBe(record.cid.toString());
      expect((await getRepoState(db, watch(), WRITER))?.rev).toBe(T3);
    },
  );

  it("projects an update without recovering when its superseded create has no value", async () => {
    const { db, engine } = await engineFor();
    const oldRecord = { text: "old" };
    const currentRecord = { text: "current" };
    const [oldSerialized, currentSerialized] = await Promise.all([
      serializeRecord(COLLECTION, "one", oldRecord),
      serializeRecord(COLLECTION, "one", currentRecord),
    ]);
    const commit = RepoCommit.fromRecords([currentSerialized]).toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T3,
    });
    const operations: RepoOp[] = [
      {
        rev: T2,
        collection: COLLECTION,
        rkey: "one",
        cid: oldSerialized.cid.toString(),
        prev: null,
      },
      {
        rev: T3,
        collection: COLLECTION,
        rkey: "one",
        cid: currentSerialized.cid.toString(),
        prev: oldSerialized.cid.toString(),
        value: currentRecord,
      },
    ];
    const transport = transportFor(
      () =>
        new Response(
          JSON.stringify({
            ops: operations,
            commit: encodedCommit(commit),
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );

    await db.batch([
      activateIsolatedPartitionStatement(db, {
        scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
        partition: WRITER,
        generation: 1,
      }),
    ]);
    await incremental(engine)(watch(), localState(), transport, async () => {});

    const result = await queryIsolatedRecords(db, projection, {
      scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
      collection: COLLECTION,
    });
    expect(result.records).toHaveLength(1);
    expect(JSON.parse(result.records[0].record!)).toEqual(currentRecord);
    expect((await getRepoState(db, watch(), WRITER))?.rev).toBe(T3);
  });

  it("projects a delete without recovering when its superseded create has no value", async () => {
    const { db, engine } = await engineFor();
    const created = await serializeRecord(COLLECTION, "one", {
      text: "temporary",
    });
    const commit = new RepoCommit().toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T3,
    });
    const operations: RepoOp[] = [
      {
        rev: T2,
        collection: COLLECTION,
        rkey: "one",
        cid: created.cid.toString(),
        prev: null,
      },
      {
        rev: T3,
        collection: COLLECTION,
        rkey: "one",
        cid: null,
        prev: created.cid.toString(),
      },
    ];
    const transport = transportFor(
      () =>
        new Response(
          JSON.stringify({
            ops: operations,
            commit: encodedCommit(commit),
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );

    await incremental(engine)(watch(), localState(), transport, async () => {});

    const result = await queryIsolatedRecords(db, projection, {
      scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
      collection: COLLECTION,
    });
    expect(result.records).toEqual([]);
    expect(
      await db
        .prepare(
          `SELECT operation FROM isolated_record_versions
       WHERE scope_key = ? AND partition_key = ? AND partition_generation = ?`,
        )
        .bind(spaceProjectionKey(SPACE, 1), WRITER, 1)
        .first(),
    ).toEqual({
      operation: "delete",
    });
    expect((await getRepoState(db, watch(), WRITER))?.rev).toBe(T3);
  });

  it("counts excluded-collection operations against the whole-repo limit", async () => {
    const { engine } = await engineFor({ maxIncrementalOperations: 2 });
    const commit = new RepoCommit().toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T4,
    });
    let requestedLimit: string | null = null;
    const transport = transportFor((url) => {
      requestedLimit = url.searchParams.get("limit");
      return new Response(
        JSON.stringify({
          ops: ["one", "two", "three"].map(
            (rkey, index): RepoOp => ({
              rev: [T2, T3, T4][index],
              collection: EXCLUDED_COLLECTION,
              rkey,
              cid: null,
              prev: null,
            }),
          ),
          commit: encodedCommit(commit),
        }),
        { headers: { "content-type": "application/json" } },
      );
    });

    await expect(
      incremental(engine)(watch(), localState(), transport, async () => {}),
    ).rejects.toThrow(/bounded operation limit/);
    expect(requestedLimit).toBe("3");
  });

  it("stops between operation pages at the reconciliation deadline", async () => {
    const { engine } = await engineFor();
    const commit = new RepoCommit().toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T2,
    });
    let now = 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    let requests = 0;
    const transport = transportFor(() => {
      requests++;
      now = 200;
      return new Response(
        JSON.stringify({ ops: [], commit: encodedCommit(commit), cursor: "next" }),
        { headers: { "content-type": "application/json" } },
      );
    });

    try {
      await expect(
        incremental(engine)(
          watch(),
          localState(),
          transport,
          async () => {},
          150,
        ),
      ).rejects.toThrow(/deadline reached/);
      expect(requests).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("prepareRecord", () => {
  const scope = { kind: "isolated" as const, key: spaceProjectionKey(SPACE, 1) };
  const SUBJECT = "at://did:plc:alice/garden.atmo.circle.event/one";
  // `data` must be bytes: this number fails strict validation until removed.
  const sourceValue = {
    $type: COLLECTION,
    text: "keep me",
    subject: SUBJECT,
    data: 123,
  };
  const cleaned = { $type: COLLECTION, text: "keep me", subject: SUBJECT };
  const strip = (record: Record<string, unknown>) => {
    const { data: _data, ...rest } = record;
    return rest;
  };
  type Hook = (record: Record<string, unknown>) => unknown;
  type Synced = { cids: Record<string, string>; commit: SpaceCommit };

  async function setup(
    hook: Hook,
    extra: Partial<ConstructorParameters<typeof SpacesSyncEngine>[1]> = {},
  ) {
    const { config, prepared } = await validatedProjections();
    const { engine } = await engineFor(undefined, config, {
      prepareRecord: { [COLLECTION]: hook as never },
      preparedProjection: prepared,
      ...extra,
    });
    return engine;
  }

  /** Sync `records` (rkey: value) as the writer's whole repo, by full
   * recovery or incrementally: as creates, or as updates of `after`. */
  async function sync(
    engine: SpacesSyncEngine,
    mode: "incremental" | "recovery",
    records: Record<string, NonNullable<RepoOp["value"]>>,
    after?: Synced,
  ): Promise<Synced> {
    const rev = after ? T4 : T3;
    const serialized = await Promise.all(
      Object.entries(records).map(([rkey, value]) =>
        serializeRecord(COLLECTION, rkey, value),
      ),
    );
    const commit = RepoCommit.fromRecords(serialized).toCommit({
      space: SPACE,
      repo: WRITER,
      rev,
    });
    const cids = Object.fromEntries(
      serialized.map((record) => [record.rkey, record.cid.toString()]),
    );
    if (mode === "recovery") {
      await recovery(engine)(
        watch(),
        WRITER,
        starTransport(commit, serialized),
        async () => {},
      );
      return { cids, commit };
    }
    if (!after) {
      await engine.db.batch([
        activateIsolatedPartitionStatement(engine.db, {
          scope,
          partition: WRITER,
          generation: 1,
        }),
      ]);
    }
    await incremental(engine)(
      watch(),
      after ? (await getRepoState(engine.db, watch(), WRITER))! : localState(),
      opsTransport(
        Object.entries(records).map(([rkey, value]) => ({
          rev,
          collection: COLLECTION,
          rkey,
          cid: cids[rkey],
          prev: after?.cids[rkey] ?? null,
          value,
        })),
        commit,
      ),
      async () => {},
    );
    return { cids, commit };
  }

  /** The visible records, by rkey. */
  async function rows(engine: SpacesSyncEngine) {
    const { records } = await queryIsolatedRecords(
      engine.db,
      engine.config.projection,
      { scope, collection: COLLECTION },
    );
    return Object.fromEntries(
      records.map((row) => [
        row.uri.split("/").pop(),
        { cid: row.cid, record: JSON.parse(row.record!) },
      ]),
    );
  }

  it("projects the cleaned value under the author's source CID, and a changed hook's at the next recovery", async () => {
    const seen: unknown[] = [];
    const engine = await setup((record) => {
      seen.push(record);
      return strip(record);
    });
    // `two` meets the hook too, which leaves it as it is.
    const kept = { $type: COLLECTION, text: "untouched" };
    const synced = await sync(engine, "incremental", {
      one: sourceValue,
      two: kept,
    });
    expect(seen).toEqual([sourceValue, kept]);
    const expected = {
      one: { cid: synced.cids.one, record: cleaned },
      two: { cid: synced.cids.two, record: kept },
    };
    expect(await rows(engine)).toEqual(expected);
    // The checkpoint is the author's repo, not the cleaned value.
    expect((await getRepoState(engine.db, watch(), WRITER))?.commitHash).toEqual(
      synced.commit.data,
    );

    // A changed hook applies when a record is next synced: here a full
    // recovery of the same records, under the same CIDs.
    const later = new SpacesSyncEngine(engine.db, {
      ...engine.config,
      prepareRecord: {
        [COLLECTION]: (record) => {
          const { subject: _subject, ...rest } = strip(record);
          return rest;
        },
      },
    });
    vi.spyOn(later.identities, "resolvePds").mockResolvedValue("https://writer.test");
    vi.spyOn(later.identities, "resolveKemKey").mockResolvedValue(kem.did() as DidString);
    await sync(later, "recovery", { one: sourceValue, two: kept });
    expect(await rows(engine)).toEqual({
      ...expected,
      one: { cid: synced.cids.one, record: { $type: COLLECTION, text: "keep me" } },
    });
  });

  it.each(["incremental", "recovery"] as const)(
    "projects a record the hook leaves unchanged as without a hook (%s)",
    async (mode) => {
      const engine = await setup((record) => ({ ...record }));
      // Refuse everything on the path for cleaned values: an unchanged
      // record must not take it.
      bindRecordValidationProvider(engine.config.preparedProjection!, () => false);
      const value = { $type: COLLECTION, text: "fine" };
      const synced = await sync(engine, mode, { one: value });
      expect(await rows(engine)).toEqual({
        one: { cid: synced.cids.one, record: value },
      });
    },
  );

  it("checks and projects one reading of the hook's output", async () => {
    let reads = 0;
    const engine = await setup((record) => ({
      ...strip(record),
      // Reads as the author's text once, then as something else.
      get text() {
        return reads++ ? "forged" : record.text;
      },
    }));
    const synced = await sync(engine, "incremental", { one: sourceValue });
    expect(await rows(engine)).toEqual({
      one: { cid: synced.cids.one, record: cleaned },
    });
  });

  const fail = () => {
    throw new Error(`secret ${WRITER}`);
  };
  it.each<[string, Hook, boolean]>([
    ["returns null", () => null, false],
    // A removal, but of a required field, from an otherwise valid value.
    [
      "removes a required field",
      (record) => {
        const { text: _text, ...rest } = strip(record);
        return rest;
      },
      false,
    ],
    [
      "redirects a strong reference",
      (record) => ({
        ...strip(record),
        subject: "at://did:plc:mallory/garden.atmo.circle.event/other",
      }),
      true,
    ],
    ["throws", fail, true],
    ["throws when its output's then is read", () => ({ get then() { return fail(); } }), true],
    ["throws when its output's keys are read", () => ({ get text() { return fail(); } }), true],
    ["returns a promise that never settles", () => new Promise(() => {}), true],
    ["returns a rejected promise", () => Promise.reject(new Error("no")), true],
  ])("leaves a record out when the hook %s", async (_name, hook, warns) => {
    const lines: string[] = [];
    const write = (...values: unknown[]) => void lines.push(values.join(" "));
    const logger = { log: write, warn: write, error: write };
    // Only the update meets the hook; the version before it is kept.
    const engine = await setup(
      (record) => (record.text === "before" ? record : hook(record)),
      { logger },
    );
    const before = await sync(engine, "recovery", {
      one: { $type: COLLECTION, text: "before" },
    });
    const update = await sync(engine, "incremental", { one: sourceValue }, before);
    // The previous version is retracted, the tombstone keeps the source CID,
    // and the checkpoint moves on.
    expect(await rows(engine)).toEqual({});
    expect(
      await engine.db
        .prepare("SELECT operation, cid FROM isolated_record_versions WHERE uri = ?")
        .bind(`${SPACE}/${WRITER}/${COLLECTION}/one`)
        .first(),
    ).toEqual({ operation: "delete", cid: update.cids.one });
    expect((await getRepoState(engine.db, watch(), WRITER))?.rev).toBe(T4);
    // A full recovery leaves it out too.
    const fresh = await setup(hook, { logger });
    await sync(fresh, "recovery", { one: sourceValue });
    expect(await rows(fresh)).toEqual({});
    // A failing hook is logged, without its message or the writer.
    expect(lines.some((line) => line.includes("prepareRecord"))).toBe(warns);
    expect(lines.join("\n")).not.toContain(WRITER);
  });

  it("accepts only removals, also inside kept array items", () => {
    const image = { $type: "blob", ref: { $link: "bafkreiaaa" }, size: 10 };
    const source = {
      text: "a",
      media: [{ image, alt: "a cat" }, { alt: "a dog" }, "three"],
    };
    const cases: Array<[unknown, boolean]> = [
      [source, true],
      [{}, true],
      // Items dropped, and a kept one stripped (a picture losing its alt).
      [{ media: [{ image }, "three"] }, true],
      [{ text: "b" }, false],
      [{ text: null }, false],
      [{ text: "a", ref: { $link: "bafkreibbb" } }, false], // a blob added
      [{ media: [{ image: { ...image, ref: { $link: "bafkreibbb" } } }] }, false],
      [{ media: [{ image, alt: "a dog" }] }, false], // mixed from two items
      [{ media: ["three", { alt: "a dog" }] }, false], // reordered
      [{ media: [{ alt: "a dog" }, { alt: "a dog" }] }, false], // one item twice
      [{ media: {} }, false],
    ];
    for (const [result, expected] of cases)
      expect(isRemovalOf(result, source), JSON.stringify(result)).toBe(expected);
  });

  it("requires the prepared projection", async () => {
    await expect(
      engineFor(undefined, await validatedProjection(), {
        prepareRecord: { [COLLECTION]: () => null },
      }),
    ).rejects.toThrow(TypeError);
  });
});

describe("Space policy and authorization checks", () => {
  it.each(["repo", "reconcile"])(
    "does not replay revoked credentials across %s jobs or engine instances",
    async (mode) => {
      const { db, engine } = await engineFor();
      await ensureSpaceWatch(db, { spaceUri: SPACE, policy: "com.atproto.memberspace.policy" as const });
      const value = { text: "keep verified content" };
      const record = await serializeRecord(COLLECTION, "one", value);
      const commit = RepoCommit.fromRecords([record]).toCommit({
        space: SPACE,
        repo: WRITER,
        rev: T3,
      });
      await recovery(engine)(
        watch(),
        WRITER,
        starTransport(commit, [record]),
        async () => {},
      );
      const checkpoint = await getRepoState(db, watch(), WRITER);
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({ error: "CredentialRevoked" }, { status: 401 }),
      );
      engine.config.protocol = { fetch: fetchImpl };
      const stored = new SpaceCredentialTransport(
        "revoked-token",
        await P256Keypair.create({ exportable: true }),
        Date.now() + 60_000,
      );
      await saveCredential(db, {
        spaceUri: SPACE,
        generation: 1,
        viewerDid: WRITER,
        encryptionKey: engine.config.credentialEncryptionKey,
        credential: await stored.serialize(),
      });
      await saveAccessLease(db, {
        userDid: WRITER,
        spaceUri: SPACE,
        generation: 1,
        expiresAt: Date.now() + 60_000,
      });
      await expect(
        mode === "repo"
          ? engine.syncRepo(SPACE, WRITER)
          : engine.reconcileSpace(SPACE),
      ).rejects.toMatchObject({ code: "CredentialRevoked" });
      // A writer's host reporting revocation is confirmed with the authority
      // (one more request) before the credential is dropped.
      const requests = mode === "reconcile" ? 1 : 2;
      expect(fetchImpl).toHaveBeenCalledTimes(requests);
      expect((await getSpaceWatch(db, SPACE))?.status).toBe("idle");
      expect(
        await loadCredential(db, {
          spaceUri: SPACE,
          generation: 1,
          encryptionKey: engine.config.credentialEncryptionKey,
        }),
      ).toBeNull();
      expect(
        await hasAccessLease(db, {
          userDid: WRITER,
          spaceUri: SPACE,
          generation: 1,
        }),
      ).toBe(false);
      const restarted = new SpacesSyncEngine(db, engine.config);
      await restarted.syncRepo(SPACE, WRITER);
      await restarted.reconcileSpace(SPACE);
      expect(fetchImpl).toHaveBeenCalledTimes(requests);
      expect(await getRepoState(db, watch(), WRITER)).toEqual(checkpoint);
      const result = await queryIsolatedRecords(db, projection, {
        scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
        collection: COLLECTION,
      });
      expect(result.records.map((row) => JSON.parse(row.record!))).toEqual([
        value,
      ]);
    },
  );
  it("authenticates the authority's published policy, including public read/write flags", async () => {
    const { engine } = await engineFor();
    await expect(
      engine.validateWatch(watch(), policyTransport()),
    ).resolves.toEqual({
      policy: "com.atproto.memberspace.policy",
      publicRead: false,
    });
    for (const flag of ["publicRead", "publicWrite"]) {
      await expect(
        engine.validateWatch(
          watch(),
          policyTransport({ ...MEMBERS_POLICY, [flag]: true }),
        ),
      ).rejects.toMatchObject({ code: "PolicyMismatch" });
    }
    await expect(
      engine.validateWatch(
        watch(),
        policyTransport({ ...MEMBERS_POLICY, publishPolicy: false }),
      ),
    ).rejects.toMatchObject({ code: "PolicyMismatch" });
  });
  it.each<[boolean | undefined, boolean | undefined, boolean]>([
    [undefined, true, true], // unstated: either value, as before
    [false, true, false],
    [false, undefined, true], // absent from the published policy is false
    [true, undefined, false],
    [true, true, true],
  ])(
    "checks publishMembers only when the Space type states it (type %s, published %s)",
    async (stated, published, accepted) => {
      const policy = {
        $type: "com.atproto.memberspace.policy" as const,
        ...(stated === undefined ? {} : { publishMembers: stated }),
      };
      const { engine } = await engineFor(undefined, projection, {
        spaceTypes: { "garden.atmo.circle": { collections: [COLLECTION], policy } },
      });
      const result = engine.validateWatch(
        watch(),
        policyTransport(
          published === undefined
            ? MEMBERS_POLICY
            : { ...MEMBERS_POLICY, publishMembers: published },
        ),
      );
      await (accepted
        ? expect(result).resolves.toEqual({
            policy: "com.atproto.memberspace.policy",
            publicRead: false,
          })
        : expect(result).rejects.toMatchObject({ code: "PolicyMismatch", outcome: "refused" }));
    },
  );

  it.each([{ wrongUri: true }, { badMac: true }, { tamper: true }])(
    "rejects unauthenticated policy metadata: %j",
    async (options) => {
      const { engine } = await engineFor();
      await expect(
        engine.validateWatch(watch(), policyTransport(MEMBERS_POLICY, options)),
      ).rejects.toMatchObject({ code: "PolicyVerificationFailed" });
      expect(engine.identities.resolveKemKey).toHaveBeenLastCalledWith(
        "did:plc:alice",
        true,
      );
    },
  );
  it("refreshes the authority KEM key and uses a fresh share after policy MAC failure", async () => {
    const { engine } = await engineFor();
    const shares: string[] = [];
    const transport = {
      fetch: async (_input: unknown, init?: RequestInit) => {
        const parsedReq = parseMacRequest(
          new Headers(init?.headers).get("accept-signature") ?? undefined,
          RECORD_MAC_PROFILE,
        )!;
        shares.push(parsedReq.keyShare);
        return policyResponse(init?.headers, MEMBERS_POLICY, {
          badMac: shares.length === 1,
        });
      },
    } as unknown as SpaceCredentialTransport;
    await engine.validateWatch(watch(), transport);
    expect(shares).toHaveLength(2);
    expect(new Set(shares).size).toBe(2);
    expect(engine.identities.resolveKemKey).toHaveBeenLastCalledWith(
      "did:plc:alice",
      true,
    );
  });
  it("requires owner action for an unpublished policy, without treating it as deletion", async () => {
    const { db, engine } = await engineFor();
    await connect(db, engine);
    engine.config.protocol = {
      fetch: async () =>
        Response.json({ error: "RecordNotFound" }, { status: 400 }),
    };
    await expect(engine.reconcileSpace(SPACE)).rejects.toMatchObject({
      code: "PolicyNotPublished",
    });
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("paused");
    expect((await getSpaceWatch(db, SPACE))?.generation).toBe(1);
  });
  it.each([
    ["a refused connection", () => new TypeError("fetch failed")],
    ["a timeout", () => new DOMException("timed out", "TimeoutError")],
  ])(
    "backs off without pausing when the policy read fails with %s",
    async (_name, failure) => {
      const { db, engine } = await engineFor();
      await connect(db, engine);
      const fetchImpl = vi.fn(async () => {
        throw failure();
      });
      engine.config.protocol = { fetch: fetchImpl as never };
      const error = await engine.reconcileSpace(SPACE).then(
        () => null,
        (cause: unknown) => cause,
      );
      // The failure itself, not a 403 policy refusal.
      expect(error).not.toMatchObject({ code: "PolicyVerificationFailed" });
      expect(error).toBeInstanceOf(Error);
      // Not retried as if a key had rotated.
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const after = await getSpaceWatch(db, SPACE);
      expect(after).toMatchObject({ status: "active", consecutiveFailures: 1 });
      expect(after!.nextReconcileAt).toBeGreaterThan(Date.now() + 30_000);
    },
  );
  it("still pauses on a policy answer that fails verification", async () => {
    const { db, engine } = await engineFor();
    await connect(db, engine);
    engine.config.protocol = {
      fetch: (async (input: Request) =>
        policyResponse(input.headers, MEMBERS_POLICY, {
          badMac: true,
        })) as never,
    };
    await expect(engine.reconcileSpace(SPACE)).rejects.toMatchObject({
      code: "PolicyVerificationFailed",
    });
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("paused");
  });
  it("rejects unsupported policies and app allowlists, and binds managedspace to this app", async () => {
    const { engine } = await engineFor();
    for (const policy of [
      { $type: "unknown.policy", publishPolicy: true },
      { $type: "com.atproto.personalspace.policy", publishPolicy: true },
      { ...MEMBERS_POLICY, allowedApps: ["https://client.example"] },
    ]) {
      await expect(
        engine.validateWatch(watch(), policyTransport(policy)),
      ).rejects.toMatchObject({ code: "PolicyMismatch" });
    }
    engine.config.spaceTypes["garden.atmo.circle"].policy = {
      $type: "com.atproto.managedspace.policy",
      managingApp: engine.config.serviceAudience,
    };
    await expect(
      engine.validateWatch(
        { ...watch(), policy: null },
        policyTransport({
          $type: "com.atproto.managedspace.policy",
          managingApp: engine.config.serviceAudience,
          publishPolicy: true,
        }),
      ),
    ).resolves.toEqual({
      policy: "com.atproto.managedspace.policy",
      publicRead: false,
    });
    await expect(
      engine.validateWatch(
        watch(),
        policyTransport({
          $type: "com.atproto.managedspace.policy",
          managingApp: "did:web:other.example#spaces",
          publishPolicy: true,
        }),
      ),
    ).rejects.toMatchObject({ code: "PolicyMismatch" });
  });
  it("does not replay a revoked credential", async () => {
    const { engine } = await engineFor();
    let requests = 0;
    const transport = {
      fetch: async () => {
        requests++;
        return Response.json({ error: "CredentialRevoked" }, { status: 401 });
      },
    } as unknown as SpaceCredentialTransport;
    await expect(
      incremental(engine)(watch(), localState(), transport, async () => {}),
    ).rejects.toMatchObject({ code: "CredentialRevoked" });
    expect(requests).toBe(1);
  });
  it("does not checkpoint a response with a missing MAC", async () => {
    const { db, engine } = await engineFor();
    const commit = new RepoCommit().toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T3,
    });
    const transport = {
      fetch: async () =>
        Response.json({ ops: [], commit: encodedCommit(commit) }),
    } as unknown as SpaceCredentialTransport;
    await expect(
      incremental(engine)(watch(), localState(), transport, async () => {}),
    ).rejects.toThrow(/signature|MAC/i);
    expect(await getRepoState(db, watch(), WRITER)).toBeNull();
  });
});

describe("sync lifecycle", () => {
  it("recovers after clearRecords, removing absent records only after authenticating the empty repo", async () => {
    const { db, engine } = await engineFor();
    await connect(db, engine);
    const record = await serializeRecord(COLLECTION, "one", {
      text: "before clear",
    });
    const before = RepoCommit.fromRecords([record]).toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T1,
    });
    await recovery(engine)(
      watch(),
      WRITER,
      starTransport(before, [record]),
      async () => {},
    );
    const empty = new RepoCommit().toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T2,
    });
    expect(Buffer.from(empty.data).toString("hex")).toBe(
      "e5a00aa9991ac8a5ee3109844d84a55583bd20572ad3ffcd42792f3c36b183ad",
    );
    const paths: string[] = [];
    engine.config.protocol = {
      fetch: async (input) => {
        const request = input as Request;
        const path = new URL(request.url).pathname;
        paths.push(path);
        return (
          path.endsWith("listRepoOps")
            ? opsTransport([], empty)
            : starTransport(empty, [])
        ).fetch(request, { headers: request.headers }, WRITER);
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await engine.syncRepo(SPACE, WRITER);
    } finally {
      warn.mockRestore();
    }
    expect(paths).toEqual([
      "/xrpc/com.atproto.space.listRepoOps",
      "/xrpc/com.atproto.space.getRepo",
    ]);
    const checkpoint = await getRepoState(db, watch(), WRITER);
    expect(checkpoint?.rev).toBe(T2);
    expect(checkpoint?.visibleWriterGeneration).toBe(2);
    expect(checkpoint?.commitHash).toEqual(empty.data);
    expect(
      (
        await queryIsolatedRecords(db, projection, {
          scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
          collection: COLLECTION,
        })
      ).records,
    ).toEqual([]);
  });

  it("advances a migrated repo checkpoint with unchanged data and no operations", async () => {
    const { db, engine } = await engineFor();
    const record = await serializeRecord(COLLECTION, "one", {
      text: "preserved",
    });
    const state = RepoCommit.fromRecords([record]);
    await recovery(engine)(
      watch(),
      WRITER,
      starTransport(state.toCommit({ space: SPACE, repo: WRITER, rev: T1 }), [
        record,
      ]),
      async () => {},
    );
    const before = (await getRepoState(db, watch(), WRITER))!;
    vi.mocked(engine.identities.resolvePds).mockResolvedValue(
      "https://new-writer.test",
    );
    await incremental(engine)(
      watch(),
      before,
      opsTransport(
        [],
        state.toCommit({ space: SPACE, repo: WRITER, rev: T2 }),
      ),
      async () => {},
    );
    expect(await getRepoState(db, watch(), WRITER)).toMatchObject({
      rev: T2,
      pdsUrl: "https://new-writer.test",
      visibleWriterGeneration: 1,
      commitHash: before.commitHash,
    });
    expect(
      (
        await queryIsolatedRecords(db, projection, {
          scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
          collection: COLLECTION,
        })
      ).records,
    ).toHaveLength(1);
  });

  it("re-registers at a migrated authority via authorizeSpaceSync, without deleting omitted writers within 72h", async () => {
    const { db, engine } = await engineFor();
    await connect(db, engine);
    const record = await serializeRecord(COLLECTION, "one", {
      text: "not deleted by transient omission",
    });
    const commit = RepoCommit.fromRecords([record]).toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T1,
    });
    await recovery(engine)(
      watch(),
      WRITER,
      starTransport(commit, [record]),
      async () => {},
    );
    const jwtPart = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    engine.config.notificationRegistration = "enabled";
    engine.config.renewCredential = async () => ({
      userDid: WRITER,
      delegation: `${jwtPart({})}.${jwtPart({
        iss: WRITER,
        sub: SPACE,
        exp: Math.floor(Date.now() / 1000) + 60,
      })}.sig`,
    });
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    await updateWatch(db, SPACE, {
      registrationExpiresAt: expiresAt,
      registrationPdsUrl: "https://old-authority.test",
      reconciledAt: Date.now(),
    });
    vi.mocked(engine.identities.resolvePds).mockResolvedValue(
      "https://new-authority.test",
    );
    const paths: string[] = [];
    engine.config.protocol = {
      fetch: async (input) => {
        const request = input as Request;
        const url = new URL(request.url);
        expect(url.origin).toBe("https://new-authority.test");
        paths.push(url.pathname);
        if (url.pathname.endsWith("authorizeSpaceSync")) {
          const body = (await request.json()) as {
            credentialKey: string;
            notify?: { endpoint: string; token: string };
          };
          expect(body.notify?.endpoint).toBe("https://provider.test");
          const now = Math.floor(Date.now() / 1000);
          return Response.json({
            credential: `${jwtPart({
              typ: "atproto-space-credential+jwt",
              kid: "#atproto",
            })}.${jwtPart({
              iss: "did:plc:alice",
              sub: SPACE,
              iat: now,
              exp: now + 3600,
              jti: "migrated-cred",
              cnf: { kid: body.credentialKey },
            })}.sig`,
          });
        }
        if (url.pathname.endsWith("getRecord"))
          return policyResponse(request.headers);
        if (url.pathname.endsWith("listWriters"))
          return Response.json({ repos: [] });
        throw new Error(`Unexpected request ${url}`);
      },
    };
    await engine.reconcileSpace(SPACE);
    expect((await getSpaceWatch(db, SPACE))?.registrationPdsUrl).toBe(
      "https://new-authority.test",
    );
    await engine.reconcileSpace(SPACE);
    expect(
      paths.filter((path) => path.endsWith("authorizeSpaceSync")),
    ).toHaveLength(1);
    expect(await getRepoState(db, watch(), WRITER)).not.toBeNull();
    expect(
      (
        await queryIsolatedRecords(db, projection, {
          scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
          collection: COLLECTION,
        })
      ).records,
    ).toHaveLength(1);
  });

  it("pauses on SpaceNotFound without purging verified data or changing generation", async () => {
    const { db, engine } = await engineFor();
    await connect(db, engine);
    const record = await serializeRecord(COLLECTION, "one", {
      text: "retained",
    });
    const commit = RepoCommit.fromRecords([record]).toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T1,
    });
    await recovery(engine)(
      watch(),
      WRITER,
      starTransport(commit, [record]),
      async () => {},
    );
    engine.config.protocol = {
      fetch: async () =>
        Response.json({ error: "SpaceNotFound" }, { status: 400 }),
    };
    await expect(engine.reconcileSpace(SPACE)).rejects.toMatchObject({
      code: "SpaceNotFound",
      outcome: "refused",
      deleted: false,
    });
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({
      status: "paused",
      generation: 1,
    });
    expect(await getRepoState(db, watch(), WRITER)).not.toBeNull();
    expect(
      (
        await queryIsolatedRecords(db, projection, {
          scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
          collection: COLLECTION,
        })
      ).records,
    ).toHaveLength(1);
  });
});

describe("STAR recovery", () => {
  it("verifies a full archive before activating it, and preserves it after a failed replacement", async () => {
    const { db, engine } = await engineFor();
    const record = await serializeRecord(COLLECTION, "one", {
      text: "verified",
    });
    const commit = RepoCommit.fromRecords([record]).toCommit({
      space: SPACE,
      repo: WRITER,
      rev: T3,
    });
    let corrupt = false;
    let requests = 0;
    const shares = new Set<string>();
    const transport = {
      fetch: async (_input: unknown, init?: RequestInit) => {
        requests++;
        const macReq = parseMacRequest(
          new Headers(init?.headers).get("accept-signature") ?? undefined,
          COMMIT_MAC_PROFILE,
        )!;
        shares.add(macReq.keyShare);
        const sharedSecret = decapsulate(kem, macReq.keyShare);
        const chunks: Uint8Array[] = [];
        for await (const chunk of writeRepoStar(commit, [record]))
          chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const { headers } = createCommitMacHeaders(commit, {
          ...macReq,
          sharedSecret: corrupt ? new Uint8Array(32) : sharedSecret,
        });
        return new Response(bytes, {
          headers: { "content-type": "application/vnd.dasl.star", ...headers },
        });
      },
    } as unknown as SpaceCredentialTransport;
    const recover = (
      engine as unknown as {
        recoverRepo(
          watch: SpaceWatch,
          repo: string,
          transport: SpaceCredentialTransport,
          lease: () => Promise<void>,
        ): Promise<void>;
      }
    ).recoverRepo.bind(engine);
    await recover(watch(), WRITER, transport, async () => {});
    expect((await getRepoState(db, watch(), WRITER))?.rev).toBe(T3);
    corrupt = true;
    await expect(
      recover(watch(), WRITER, transport, async () => {}),
    ).rejects.toThrow(/MAC|signature|verification/i);
    const result = await queryIsolatedRecords(db, projection, {
      scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
      collection: COLLECTION,
    });
    expect(result.records.map((row) => JSON.parse(row.record!).text)).toEqual([
      "verified",
    ]);
    expect(
      (await getRepoState(db, watch(), WRITER))?.visibleWriterGeneration,
    ).toBe(1);
    expect(requests).toBe(3);
    expect(shares.size).toBe(3);
    expect(engine.identities.resolveKemKey).toHaveBeenLastCalledWith(
      WRITER,
      true,
    );
  });
});

describe("Spaces sync budget", () => {
  it("keeps incremental and recovery bounds independent", () => {
    expect(resolveSpacesSyncBudget()).toEqual(DEFAULT_SPACES_SYNC_BUDGET);
    expect(resolveSpacesSyncBudget({ maxIncrementalOperations: 4 })).toEqual({
      maxIncrementalOperations: 4,
      recoveryBatchSize: 50,
    });
    expect(resolveSpacesSyncBudget({ recoveryBatchSize: 20 })).toEqual({
      maxIncrementalOperations: 50,
      recoveryBatchSize: 20,
    });
    expect(
      resolveSpacesSyncBudget({ maxIncrementalOperations: 1000 })
        .maxIncrementalOperations,
    ).toBe(1000);
    expect(() =>
      resolveSpacesSyncBudget({ maxIncrementalOperations: 1001 }),
    ).toThrow(
      "syncBudget.maxIncrementalOperations must be an integer from 1 through 1000",
    );
    expect(() => resolveSpacesSyncBudget({ recoveryBatchSize: 0 })).toThrow(
      "syncBudget.recoveryBatchSize must be an integer from 1 through 50",
    );
  });
});
