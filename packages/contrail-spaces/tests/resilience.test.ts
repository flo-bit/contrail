import { P256Keypair } from "@atproto/crypto";
import { resolveConfig } from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { queryIsolatedRecords } from "../src/isolated-projection";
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
} from "@atproto/space";
import type { DidString, SpaceAtUriString, SpaceRefString, TidString } from "@atproto/syntax";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpaceCredentialTransport } from "../src/protocol";
import {
  SpacesSyncEngine,
  WRITER_GC_WINDOW_MS,
  type SpacesSyncConfig,
} from "../src/sync";
import {
  acquireSyncLease,
  advanceSpaceRev,
  ensureSpaceWatch,
  getRepoState,
  getSpaceWatch,
  hasAccessLease,
  saveAccessLease,
  initSpacesStorage,
  listRepoFailures,
  loadCredential,
  recordRepoFailure,
  releaseSyncLease,
  saveCredential,
  updateWatch,
} from "../src/storage";
import { spaceProjectionKey } from "../src/uri";

const ALICE = "did:plc:alice" as DidString;
const BOB = "did:plc:bob" as DidString;
const CAROL = "did:plc:carol" as DidString;
const SPACE = `at:space/${ALICE}/garden.atmo.circle/self` as SpaceRefString;
const COLLECTION = "garden.atmo.circle.note";
const T1 = "3m22222222222" as TidString;
const T2 = "3m22222222223" as TidString;
const T3 = "3m22222222224" as TidString;
const T4 = "3m22222222225" as TidString;
const T5 = "3m22222222226" as TidString;

const HOSTS: Record<string, string> = {
  [ALICE]: "https://authority.test",
  [BOB]: "https://bob.test",
  [CAROL]: "https://carol.test",
};
const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const WATCH = { spaceUri: SPACE, generation: 1 };

const projection = resolveConfig({
  namespace: "garden.atmo.circle",
  profiles: [],
  collections: { note: { collection: COLLECTION } },
});
const kem = await P256Keypair.create();

type Handler = (url: URL, request: Request) => Response | Promise<Response>;
const xrpcError =
  (error: string, status = 400) =>
  () =>
    Response.json({ error }, { status });

function commitMacHeadersFor(
  request: Request,
  commit: ReturnType<RepoCommit["toCommit"]>,
): Record<string, string> {
  const macReq = parseMacRequest(
    request.headers.get("accept-signature") ?? undefined,
    COMMIT_MAC_PROFILE,
  );
  if (!macReq) throw new Error("Missing Accept-Signature for commit");
  const sharedSecret = decapsulate(kem, macReq.keyShare);
  return createCommitMacHeaders(commit, { ...macReq, sharedSecret }).headers;
}

/** A writer's repo host serving one repo: an archive, and an operation log
 * that reports no operations (so any change is picked up by recovery). */
function writerHost(
  repo: DidString,
  state: { rev: TidString; notes: string[] },
) {
  return async (url: URL, request: Request) => {
    const records = await Promise.all(
      state.notes.map((text, index) =>
        serializeRecord(COLLECTION, `note${index}`, { text }),
      ),
    );
    const commit = RepoCommit.fromRecords(records).toCommit({
      space: SPACE,
      repo,
      rev: state.rev,
    });
    const headers = commitMacHeadersFor(request, commit);
    if (url.pathname.endsWith("getRepo")) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of writeRepoStar(commit, records))
        chunks.push(chunk);
      return new Response(Buffer.concat(chunks), {
        headers: { "content-type": "application/vnd.dasl.star", ...headers },
      });
    }
    return Response.json(
      {
        ops: [],
        commit: {
          ver: commit.ver,
          rev: commit.rev,
          repo: commit.repo,
          space: commit.space,
          data: { $bytes: Buffer.from(commit.data).toString("base64") },
        },
      },
      { headers },
    );
  };
}

async function commitHash(
  repo: DidString,
  state: { rev: TidString; notes: string[] },
) {
  const records = await Promise.all(
    state.notes.map((text, index) =>
      serializeRecord(COLLECTION, `note${index}`, { text }),
    ),
  );
  return RepoCommit.fromRecords(records).toCommit({
    space: SPACE,
    repo,
    rev: state.rev,
  }).data;
}

type Listed =
  | {
      kind?: "write";
      did: DidString;
      state: { rev: TidString; notes: string[] };
      spaceRev: TidString;
    }
  | {
      kind: "removed";
      did: DidString;
      spaceRev: TidString;
    };

/** The Space authority: published policy and `listWriters` ordered by space
 * revision and filtered by cursor. */
function authority(listing: () => Listed[], cursors: (string | null)[] = []) {
  return async (url: URL, request: Request) => {
    if (url.pathname.endsWith("getRecord")) {
      const value = {
        $type: "com.atproto.space.policy",
        policy: {
          $type: "com.atproto.memberspace.policy",
          publishPolicy: true,
        },
      };
      const record = await serializeRecord(
        "com.atproto.space.policy",
        "self",
        value,
      );
      const uri =
        `${SPACE}/${ALICE}/com.atproto.space.policy/self` as SpaceAtUriString;
      const macReq = parseMacRequest(
        request.headers.get("accept-signature") ?? undefined,
        RECORD_MAC_PROFILE,
      )!;
      const sharedSecret = decapsulate(kem, macReq.keyShare);
      const { headers } = createRecordMacHeaders(uri, record.cid, {
        ...macReq,
        sharedSecret,
      });
      return Response.json(
        { uri, cid: record.cid.toString(), value },
        { headers },
      );
    }
    if (url.pathname.endsWith("listWriters")) {
      const cursor = url.searchParams.get("cursor");
      if (url.searchParams.get("limit") !== "1") cursors.push(cursor);
      const repos = await Promise.all(
        listing()
          .filter((entry) => !cursor || entry.spaceRev > cursor)
          .sort((left, right) => (left.spaceRev < right.spaceRev ? -1 : 1))
          .map(async (entry) =>
            entry.kind === "removed"
              ? {
                  $type: "com.atproto.space.defs#repoRemoved",
                  repo: entry.did,
                  spaceRev: entry.spaceRev,
                }
              : {
                  $type: "com.atproto.space.defs#repoWrite",
                  repo: entry.did,
                  repoRev: entry.state.rev,
                  data: {
                    $bytes: Buffer.from(
                      await commitHash(entry.did, entry.state),
                    ).toString("base64"),
                  },
                  spaceRev: entry.spaceRev,
                },
          ),
      );
      return Response.json({ repos, cursor: repos.at(-1)?.spaceRev });
    }
    throw new Error(`Unexpected authority request ${url}`);
  };
}

async function setup(config: Partial<SpacesSyncConfig> = {}) {
  const db = createSqliteDatabase(":memory:");
  await initSpacesStorage(db, projection);
  const engine = new SpacesSyncEngine(db, {
    projection,
    spaceTypes: {
      "garden.atmo.circle": {
        collections: [COLLECTION],
        policy: { $type: "com.atproto.memberspace.policy" },
      },
    },
    serviceAudience: "did:web:provider.test#spaces",
    serviceEndpoint: "https://provider.test",
    credentialEncryptionKey: KEY,
    logger: { log() {}, warn() {}, error() {} },
    ...config,
  });
  vi.spyOn(engine.identities, "resolvePds").mockImplementation(
    async (did) => HOSTS[did],
  );
  vi.spyOn(engine.identities, "resolveKemKey").mockResolvedValue(
    kem.did() as DidString,
  );
  const calls: string[] = [];
  const serve = (handlers: Record<string, Handler>) => {
    engine.config.protocol = {
      fetch: async (input) => {
        const request = input as Request;
        const url = new URL(request.url);
        calls.push(`${url.host}:${url.pathname.split(".").at(-1)}`);
        const handler = Object.entries(handlers).find(
          ([did]) => HOSTS[did] === url.origin,
        )?.[1];
        if (!handler) throw new Error(`No host for ${url}`);
        return handler(url, request);
      },
    };
  };
  await ensureSpaceWatch(db, { spaceUri: SPACE, policy: "com.atproto.memberspace.policy" as const });
  const connect = async () =>
    saveCredential(db, {
      spaceUri: SPACE,
      generation: 1,
      viewerDid: BOB,
      encryptionKey: KEY,
      credential: await new SpaceCredentialTransport(
        "credential",
        await P256Keypair.create({ exportable: true }),
        Date.now() + 30 * 60_000,
      ).serialize(),
    });
  const notes = async () =>
    (
      await queryIsolatedRecords(db, projection, {
        scope: { kind: "isolated", key: spaceProjectionKey(SPACE, 1) },
        collection: COLLECTION,
      })
    ).records
      .map((row) => JSON.parse(row.record!).text as string)
      .sort();
  return { db, engine, calls, serve, connect, notes };
}

afterEach(() => vi.restoreAllMocks());

describe("writer hosts are not the Space authority", () => {
  it.each([
    ["SpaceDeleted", 400],
    ["CredentialRevoked", 401],
    ["SpaceNotFound", 400],
    ["AuthRequired", 401],
    // A member's host saying our credential expired: the authority is asked,
    // and the Space is not paused for it (review finding 1).
    ["CredentialExpired", 401],
    // A bare 403 without a known XRPC error is an outage, not a claim.
    ["Forbidden", 403],
  ])(
    "keeps the Space when a member's host answers %s",
    async (code, status) => {
      const { db, engine, calls, serve, connect, notes } = await setup();
      await connect();
      const bob = { rev: T1, notes: ["from bob"] };
      const listing = () => [{ did: BOB, state: bob, spaceRev: T1 }];
      serve({ [ALICE]: authority(listing), [BOB]: writerHost(BOB, bob) });
      await engine.syncRepo(SPACE, BOB);
      expect(await notes()).toEqual(["from bob"]);

      calls.length = 0;
      serve({ [ALICE]: authority(listing), [BOB]: xrpcError(code, status) });
      await expect(engine.syncRepo(SPACE, BOB)).resolves.toMatchObject({
        outcome: "failed",
      });
      if (code === "Forbidden") {
        // Not a claim at all: the writer is retried from its archive.
        expect(calls).not.toContain("authority.test:listWriters");
      } else {
        // The claim was checked with the authority, which did not agree.
        expect(calls).toEqual([
          "bob.test:listRepoOps",
          "authority.test:listWriters",
        ]);
      }
      expect(await getSpaceWatch(db, SPACE)).toMatchObject({
        status: "active",
        generation: 1,
      });
      expect(
        await loadCredential(db, { ...WATCH, encryptionKey: KEY }),
      ).not.toBeNull();
      expect(await notes()).toEqual(["from bob"]);
      expect(await listRepoFailures(db, WATCH)).toMatchObject([
        { repoDid: BOB, failures: 1 },
      ]);
    },
  );

  it("purges only once the authority confirms deletion", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    serve({ [ALICE]: authority(() => []), [BOB]: writerHost(BOB, bob) });
    await engine.syncRepo(SPACE, BOB);
    serve({
      [ALICE]: xrpcError("SpaceDeleted"),
      [BOB]: xrpcError("SpaceDeleted"),
    });
    await expect(engine.syncRepo(SPACE, BOB)).resolves.toMatchObject({
      outcome: "deleted",
    });
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({
      status: "hidden",
      generation: 2,
    });
    expect(await notes()).toEqual([]);
  });

  it("confirms #spaceDeleted via authorizeSpaceSync without a delegation token", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    serve({ [ALICE]: authority(() => []), [BOB]: writerHost(BOB, bob) });
    await engine.syncRepo(SPACE, BOB);
    expect(await notes()).toEqual(["from bob"]);

    // Ambiguous AccountNotAuthorized must NOT delete.
    serve({ [ALICE]: xrpcError("AccountNotAuthorized") });
    expect(await engine.confirmSpaceDeletion(SPACE)).toBe(false);
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("active");
    expect(await notes()).toEqual(["from bob"]);

    // Explicit SpaceDeleted from authorizeSpaceSync purges the Space.
    serve({ [ALICE]: xrpcError("SpaceDeleted") });
    expect(await engine.confirmSpaceDeletion(SPACE)).toBe(true);
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("hidden");
    expect(await notes()).toEqual([]);
  });

  it("drops the credential and goes idle once the authority confirms revocation", async () => {
    const { db, engine, serve, connect } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    serve({ [ALICE]: authority(() => []), [BOB]: writerHost(BOB, bob) });
    await engine.syncRepo(SPACE, BOB);
    serve({
      [ALICE]: xrpcError("CredentialRevoked", 401),
      [BOB]: xrpcError("CredentialRevoked", 401),
    });
    await expect(engine.syncRepo(SPACE, BOB)).rejects.toMatchObject({
      code: "CredentialRevoked",
    });
    // The credential was bought with one person's delegation: losing it is not
    // a refusal of the Space, which waits for someone else's.
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("idle");
    expect(
      await loadCredential(db, { ...WATCH, encryptionKey: KEY }),
    ).toBeNull();
  });

  it("is not paused when the authority's host says our credential expired", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    serve({ [ALICE]: authority(() => []), [BOB]: writerHost(BOB, bob) });
    await engine.syncRepo(SPACE, BOB);
    // Clocks differ: the authority already considers it expired.
    serve({ [ALICE]: xrpcError("CredentialExpired", 401) });
    await expect(engine.reconcileSpace(SPACE)).rejects.toMatchObject({
      code: "CredentialExpired",
    });
    // Not a refusal: the credential is dropped and the Space waits for a new
    // one, with its data and readers kept.
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("idle");
    expect(
      await loadCredential(db, { ...WATCH, encryptionKey: KEY }),
    ).toBeNull();
    expect(await notes()).toEqual(["from bob"]);
  });

  it("retries a paused Space from cron with backoff, and resumes it when the authority agrees", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    serve({ [ALICE]: authority(() => []), [BOB]: writerHost(BOB, bob) });
    await engine.syncRepo(SPACE, BOB);
    serve({ [ALICE]: xrpcError("AccountNotAuthorized") });
    await expect(engine.reconcileSpace(SPACE)).rejects.toMatchObject({
      code: "AccountNotAuthorized",
    });
    const paused = (await getSpaceWatch(db, SPACE))!;
    expect(paused).toMatchObject({ status: "paused", consecutiveFailures: 1 });
    expect(paused.nextReconcileAt).toBeGreaterThan(Date.now() + 30_000);
    // Not due yet: cron leaves it alone.
    expect(await engine.reconcileDue()).toBe(0);
    // Still refused when due: it stays paused and backs off further.
    await updateWatch(db, SPACE, { nextReconcileAt: Date.now() - 1 });
    expect(await engine.reconcileDue()).toBe(0);
    const again = (await getSpaceWatch(db, SPACE))!;
    expect(again).toMatchObject({ status: "paused", consecutiveFailures: 2 });
    expect(again.nextReconcileAt).toBeGreaterThan(Date.now() + 90_000);
    // The authority lets it in again: the next due pass resumes it.
    serve({
      [ALICE]: authority(() => [{ did: BOB, state: bob, spaceRev: T1 }]),
      [BOB]: writerHost(BOB, bob),
    });
    await updateWatch(db, SPACE, { nextReconcileAt: Date.now() - 1 });
    expect(await engine.reconcileDue()).toBe(1);
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({
      status: "active",
      consecutiveFailures: 0,
    });
    expect(await notes()).toEqual(["from bob"]);
  });

  it("does not keep taking a cron slot for a paused Space it cannot retry", async () => {
    const { db, engine, serve, connect } = await setup();
    await connect();
    serve({ [ALICE]: xrpcError("SpaceNotFound") });
    await expect(engine.reconcileSpace(SPACE)).rejects.toMatchObject({
      code: "SpaceNotFound",
    });
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("paused");
    // Its credential runs out; no renewCredential is configured.
    await db.prepare(`UPDATE spaces_credentials SET expires_at = ?`).bind(Date.now() - 1).run();
    await updateWatch(db, SPACE, { nextReconcileAt: Date.now() - 1 });
    expect(await engine.reconcileDue()).toBe(1);
    expect((await getSpaceWatch(db, SPACE))!.nextReconcileAt).toBeGreaterThan(
      Date.now() + 30 * 60_000,
    );
  });

  it("still trusts the authority's host for its own repo", async () => {
    const { db, engine, serve, connect } = await setup();
    await connect();
    serve({ [ALICE]: xrpcError("SpaceDeleted") });
    await expect(engine.syncRepo(SPACE, ALICE)).resolves.toMatchObject({
      outcome: "deleted",
    });
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("hidden");
  });
});

describe("writer set lifecycle and failure isolation", () => {
  it("syncs the remaining writers, backs off the failing one, schedules earlier retry, and retries it", async () => {
    const { db, engine, calls, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    const carol = { rev: T1, notes: ["from carol"] };
    const cursors: (string | null)[] = [];
    const listing = () => [
      { did: BOB, state: bob, spaceRev: T1 },
      { did: CAROL, state: carol, spaceRev: T2 },
    ];
    serve({
      [ALICE]: authority(listing, cursors),
      [BOB]: xrpcError("InternalServerError", 500),
      [CAROL]: writerHost(CAROL, carol),
    });
    const before = Date.now();
    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from carol"]);
    const watchAfter = (await getSpaceWatch(db, SPACE))!;
    expect(watchAfter).toMatchObject({
      status: "active",
      lastError: null,
      spaceRev: T2,
      consecutiveFailures: 0,
    });
    // Failed writer's 1-minute retry shortens nextReconcileAt below the 5-minute default.
    expect(watchAfter.nextReconcileAt - before).toBeLessThan(2 * 60_000);
    expect(await listRepoFailures(db, WATCH)).toMatchObject([
      { repoDid: BOB, failures: 1 },
    ]);

    // Backing off: the failing host is left alone, and the listing is
    // incremental from the processed revision.
    calls.length = 0;
    await engine.reconcileSpace(SPACE);
    expect(calls.filter((call) => call.startsWith("bob.test"))).toEqual([]);
    expect(cursors).toEqual([null, T2, T2]);

    // Once due, it is retried even though the listing no longer names it.
    await db.prepare(`UPDATE spaces_repo_failures SET retry_after = 0`).run();
    serve({
      [ALICE]: authority(listing, cursors),
      [BOB]: writerHost(BOB, bob),
      [CAROL]: writerHost(CAROL, carol),
    });
    await engine.reconcileSpace(SPACE);
    expect(cursors.at(-1)).toBe(T2);
    expect(await notes()).toEqual(["from bob", "from carol"]);
    expect(await listRepoFailures(db, WATCH)).toEqual([]);
  });

  it("removes a writer on #repoRemoved in listWriters and re-adds it after a later write", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    const carol = { rev: T1, notes: ["from carol"] };
    let entries: Listed[] = [
      { did: BOB, state: bob, spaceRev: T1 },
      { did: CAROL, state: carol, spaceRev: T2 },
    ];
    serve({
      [ALICE]: authority(() => entries),
      [BOB]: writerHost(BOB, bob),
      [CAROL]: writerHost(CAROL, carol),
    });
    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from bob", "from carol"]);

    // Authority removes Bob from the writer set.
    entries = [
      { did: CAROL, state: carol, spaceRev: T2 },
      { kind: "removed", did: BOB, spaceRev: T3 },
    ];
    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from carol"]);
    expect(await getRepoState(db, WATCH, BOB)).toBeNull();
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T3);

    // Bob writes again later and is recovered cleanly.
    bob.rev = T2;
    bob.notes = ["bob returned"];
    entries = [
      { did: CAROL, state: carol, spaceRev: T2 },
      { did: BOB, state: bob, spaceRev: T4 },
    ];
    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["bob returned", "from carol"]);
  });

  it("prunes missing writers after the 72-hour GC window via a full listing", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    const carol = { rev: T1, notes: ["from carol"] };
    let entries: Listed[] = [
      { did: BOB, state: bob, spaceRev: T1 },
      { did: CAROL, state: carol, spaceRev: T2 },
    ];
    const cursors: (string | null)[] = [];
    serve({
      [ALICE]: authority(() => entries, cursors),
      [BOB]: writerHost(BOB, bob),
      [CAROL]: writerHost(CAROL, carol),
    });
    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from bob", "from carol"]);

    // Simulate >72h elapsed since last reconcile and Bob garbage-collected from listWriters.
    entries = [{ did: CAROL, state: carol, spaceRev: T2 }];
    await updateWatch(db, SPACE, {
      reconciledAt: Date.now() - WRITER_GC_WINDOW_MS - 1_000,
    });
    cursors.length = 0;
    await engine.reconcileSpace(SPACE);
    expect(cursors[0]).toBeNull();
    expect(await notes()).toEqual(["from carol"]);
    expect(await getRepoState(db, WATCH, BOB)).toBeNull();
  });

  it("refuses to mass-prune local writers after 72h if full listWriters unexpectedly returns empty", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    const carol = { rev: T1, notes: ["from carol"] };
    let entries: Listed[] = [
      { did: BOB, state: bob, spaceRev: T1 },
      { did: CAROL, state: carol, spaceRev: T2 },
    ];
    serve({
      [ALICE]: authority(() => entries),
      [BOB]: writerHost(BOB, bob),
      [CAROL]: writerHost(CAROL, carol),
    });
    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from bob", "from carol"]);

    entries = [];
    await updateWatch(db, SPACE, {
      reconciledAt: Date.now() - WRITER_GC_WINDOW_MS - 1_000,
    });
    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from bob", "from carol"]);
    expect(await getRepoState(db, WATCH, BOB)).not.toBeNull();
    expect(await getRepoState(db, WATCH, CAROL)).not.toBeNull();
  });

  it("finishes a writer left part-way through a rewrite on the next pass, unlisted and without a recorded failure", async () => {
    const { db, engine, serve, connect, notes, calls } = await setup({
      syncBudget: { recoveryBatchSize: 1 },
    });
    await connect();
    const bob = { rev: T1, notes: ["one", "two", "three"] };
    const carol = { rev: T1, notes: ["from carol"] };
    const entries: Listed[] = [
      { did: BOB, state: bob, spaceRev: T1 },
      { did: CAROL, state: carol, spaceRev: T2 },
    ];
    serve({
      [ALICE]: authority(() => entries),
      [BOB]: writerHost(BOB, bob),
      [CAROL]: writerHost(CAROL, carol),
    });
    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from carol", "one", "three", "two"]);
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T2);

    // A worker began rewriting Bob's copy and died after one chunk: the
    // marker is durable, one record is already the new one, nothing else is
    // recorded anywhere. The authority's listing has nothing new to say.
    bob.rev = T3;
    bob.notes = ["one", "two changed", "three changed", "four"];
    let dead = false;
    const batch = db.batch.bind(db);
    let transactions = 0;
    db.batch = async (statements) => {
      if (dead || ++transactions === 3) {
        dead = true;
        throw new Error("isolate evicted");
      }
      return batch(statements);
    };
    await expect(
      (
        engine as unknown as {
          recoverRepo(watch: unknown, repo: string, transport: unknown, lease: () => Promise<void>): Promise<void>;
        }
      ).recoverRepo(
        await getSpaceWatch(db, SPACE),
        BOB,
        { fetch: (input: string | URL | Request, init?: RequestInit) => engine.config.protocol!.fetch!(new Request(input, init)) },
        async () => {},
      ),
    ).rejects.toThrow("isolate evicted");
    db.batch = batch;
    expect(await notes()).toEqual(["from carol", "one", "three", "two changed"]);
    expect(await getRepoState(db, WATCH, BOB)).toMatchObject({ incomplete: true, rev: "" });
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({ rebuilding: true, spaceRev: T2 });
    expect(await listRepoFailures(db, WATCH)).toEqual([]);

    calls.length = 0;
    await engine.reconcileSpace(SPACE);
    // Recovered in full from the archive; the operation log is not consulted.
    expect(calls.filter((call) => call.startsWith(new URL(HOSTS[BOB]).host))).toEqual([
      `${new URL(HOSTS[BOB]).host}:getRepo`,
    ]);
    expect(await notes()).toEqual(["four", "from carol", "one", "three changed", "two changed"]);
    expect(await getRepoState(db, WATCH, BOB)).toMatchObject({ incomplete: false, rev: T3 });
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({ rebuilding: false });

    // The host is unreachable for the retry: tried again within a minute, not an hour.
    bob.rev = T4;
    bob.notes = ["a", "b", "c", "d"];
    await db.prepare("UPDATE spaces_repo_state SET incomplete = 1, rev = '' WHERE repo_did = ?").bind(BOB).run();
    serve({
      [ALICE]: authority(() => entries),
      [BOB]: async () => {
        throw new Error("connection refused");
      },
      [CAROL]: writerHost(CAROL, carol),
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      await db.prepare("UPDATE spaces_repo_failures SET retry_after = 0").run();
      await engine.reconcileSpace(SPACE);
    }
    const [failure] = await listRepoFailures(db, WATCH);
    expect(failure).toMatchObject({ repoDid: BOB, failures: 3 });
    expect(failure.retryAfter - Date.now()).toBeLessThanOrEqual(60_000);
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({ rebuilding: true });
  });

  it("treats RepoNotFound from a writer's host as an empty repo without failing", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    serve({ [ALICE]: authority(() => []), [BOB]: writerHost(BOB, bob) });
    await engine.syncRepo(SPACE, BOB);
    expect(await notes()).toEqual(["from bob"]);

    // Repo GC'd after being cleared: RepoNotFound clears local state cleanly.
    serve({ [ALICE]: authority(() => []), [BOB]: xrpcError("RepoNotFound") });
    await expect(engine.syncRepo(SPACE, BOB)).resolves.toMatchObject({
      outcome: "synced",
    });
    expect(await notes()).toEqual([]);
    expect(await getRepoState(db, WATCH, BOB)).toBeNull();
    expect(await listRepoFailures(db, WATCH)).toEqual([]);
  });

  it("refreshes a writer's PDS on RepoNotFound before clearing local records after PDS migration", async () => {
    const { db, engine, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["before migration"] };
    const migratedPds = "https://bob-migrated.test";
    let migrated = false;
    vi.spyOn(engine.identities, "resolvePds").mockImplementation(
      async (did, forceRefresh = false) => {
        if (did === BOB && migrated && forceRefresh) return migratedPds;
        return HOSTS[did];
      },
    );
    const oldHandler = writerHost(BOB, bob);
    const bobMigrated = { rev: T2, notes: ["after migration"] };
    const newHandler = writerHost(BOB, bobMigrated);
    engine.config.protocol = {
      fetch: async (input) => {
        const request = input as Request;
        const url = new URL(request.url);
        if (url.origin === HOSTS[ALICE])
          return authority(() => [])(url, request);
        if (url.origin === HOSTS[BOB]) {
          return migrated
            ? Response.json({ error: "RepoNotFound" }, { status: 400 })
            : oldHandler(url, request);
        }
        if (url.origin === migratedPds) return newHandler(url, request);
        throw new Error(`No host for ${url}`);
      },
    };

    await engine.syncRepo(SPACE, BOB);
    expect(await notes()).toEqual(["before migration"]);

    // Bob moved PDS while the old host is still cached and now answers RepoNotFound.
    migrated = true;
    await expect(engine.syncRepo(SPACE, BOB)).resolves.toMatchObject({
      outcome: "synced",
    });
    expect(await notes()).toEqual(["after migration"]);
    expect((await getRepoState(db, WATCH, BOB))?.pdsUrl).toBe(migratedPds);
  });

  it("resumes an interrupted pass immediately and from where it stopped", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    const carol = { rev: T1, notes: ["from carol"] };
    serve({
      [ALICE]: authority(() => [
        { did: BOB, state: bob, spaceRev: T1 },
        { did: CAROL, state: carol, spaceRev: T2 },
      ]),
      [BOB]: async (url, request) => {
        // Time runs out while the first writer is being read.
        await new Promise((resolve) => setTimeout(resolve, 200));
        return writerHost(BOB, bob)(url, request);
      },
      [CAROL]: writerHost(CAROL, carol),
    });
    await engine.reconcileSpace(SPACE, { deadline: Date.now() + 150 });
    expect(await notes()).toEqual(["from bob"]);
    const interrupted = (await getSpaceWatch(db, SPACE))!;
    // Carol was not reached, so the checkpoint stays behind her.
    expect(interrupted.spaceRev).toBeNull();
    expect(interrupted.lastFullReconcileAt).toBeNull();
    expect(interrupted.nextReconcileAt).toBeLessThanOrEqual(Date.now());

    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from bob", "from carol"]);
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T2);
  });

  it("retries a full pass when a writer is busy instead of stamping fullReconciledAt", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    const carol = { rev: T1, notes: ["from carol"] };
    const cursors: (string | null)[] = [];
    serve({
      [ALICE]: authority(
        () => [
          { did: BOB, state: bob, spaceRev: T1 },
          { did: CAROL, state: carol, spaceRev: T2 },
        ],
        cursors,
      ),
      [BOB]: writerHost(BOB, bob),
      [CAROL]: writerHost(CAROL, carol),
    });

    // Establish an earlier checkpoint so an incremental pass would skip Bob.
    await advanceSpaceRev(db, WATCH, { spaceRev: T2 });
    await acquireSyncLease(db, {
      ...WATCH,
      repoDid: BOB,
      owner: "other-worker",
      ttlMs: 60_000,
    });

    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from carol"]);
    const afterBusy = (await getSpaceWatch(db, SPACE))!;
    expect(afterBusy.lastFullReconcileAt).toBeNull();
    expect(afterBusy.nextReconcileAt).toBeLessThanOrEqual(Date.now());

    await releaseSyncLease(db, {
      ...WATCH,
      repoDid: BOB,
      owner: "other-worker",
    });
    await engine.reconcileSpace(SPACE);
    expect(cursors).toEqual([null, T2, null, T2]);
    expect(await notes()).toEqual(["from bob", "from carol"]);
    expect((await getSpaceWatch(db, SPACE))?.lastFullReconcileAt).not.toBeNull();
  });

  it("backs off exponentially per writer, capped at an hour", async () => {
    const { db } = await setup();
    const delays: number[] = [];
    for (let attempt = 0; attempt < 9; attempt++) {
      const failure = await recordRepoFailure(db, WATCH, BOB, {
        error: "down",
        now: 0,
      });
      delays.push(failure.retryAfter / 60_000);
    }
    expect(delays).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
  });

  it("backs off a failing Space instead of retrying every minute", async () => {
    const { db, engine, serve, connect } = await setup();
    await connect();
    serve({ [ALICE]: xrpcError("RepoDeactivated") });
    const before = Date.now();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect(engine.reconcileSpace(SPACE)).rejects.toMatchObject({
        code: "RepoDeactivated",
      });
      const watch = (await getSpaceWatch(db, SPACE))!;
      // A suspended authority is neither deleted nor an access refusal.
      expect(watch).toMatchObject({
        status: "active",
        consecutiveFailures: attempt,
      });
      expect(watch.nextReconcileAt - before).toBeGreaterThanOrEqual(
        60_000 * 2 ** (attempt - 1),
      );
    }
  });

  it("hides a taken-down writer's records and restores them on reinstatement", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    const carol = { rev: T1, notes: ["from carol"] };
    const hosts = {
      [ALICE]: authority(() => []),
      [BOB]: writerHost(BOB, bob),
      [CAROL]: writerHost(CAROL, carol),
    };
    serve(hosts);
    await engine.syncRepo(SPACE, BOB);
    await engine.syncRepo(SPACE, CAROL);
    expect(await notes()).toEqual(["from bob", "from carol"]);

    serve({ ...hosts, [BOB]: xrpcError("RepoTakendown") });
    await expect(engine.syncRepo(SPACE, BOB)).resolves.toMatchObject({
      outcome: "failed",
    });
    expect(await notes()).toEqual(["from carol"]);
    expect(await getRepoState(db, WATCH, BOB)).toBeNull();
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("active");

    serve(hosts);
    await engine.syncRepo(SPACE, BOB);
    expect(await notes()).toEqual(["from bob", "from carol"]);
    expect(await listRepoFailures(db, WATCH)).toEqual([]);
  });

  it("keeps a deactivated writer's records and does not attempt recovery", async () => {
    const { engine, calls, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    serve({ [ALICE]: authority(() => []), [BOB]: writerHost(BOB, bob) });
    await engine.syncRepo(SPACE, BOB);
    calls.length = 0;
    serve({
      [ALICE]: authority(() => []),
      [BOB]: xrpcError("RepoDeactivated"),
    });
    await expect(engine.syncRepo(SPACE, BOB)).resolves.toMatchObject({
      outcome: "failed",
    });
    expect(calls).toEqual(["bob.test:listRepoOps"]);
    expect(await notes()).toEqual(["from bob"]);
  });
});

describe("notification sequencing", () => {
  it("skips applied revisions, advances the checkpoint and reports gaps", async () => {
    const { db, engine, calls, serve, connect } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["from bob"] };
    serve({
      [ALICE]: authority(() => [{ did: BOB, state: bob, spaceRev: T1 }]),
      [BOB]: writerHost(BOB, bob),
    });
    await engine.reconcileSpace(SPACE);
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T1);

    // A duplicate of an applied revision costs no request at all.
    calls.length = 0;
    await expect(
      engine.syncRepo(SPACE, BOB, {
        rev: T1,
        hash: await commitHash(BOB, bob),
        spaceRev: T2,
        prevSpaceRev: T1,
      }),
    ).resolves.toEqual({ outcome: "unchanged", catchUp: false });
    expect(calls).toEqual([]);
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T2);

    // Revision T4 never arrived: the checkpoint must not skip over it.
    await expect(
      engine.syncRepo(SPACE, BOB, {
        rev: T1,
        spaceRev: T5,
        prevSpaceRev: T4,
      }),
    ).resolves.toEqual({ outcome: "unchanged", catchUp: true });
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T2);
  });

  it("never moves the checkpoint backward", async () => {
    const { db } = await setup();
    expect(await advanceSpaceRev(db, WATCH, { spaceRev: T5 })).toBe(true);
    expect(await advanceSpaceRev(db, WATCH, { spaceRev: T3 })).toBe(true);
    expect(
      await advanceSpaceRev(db, WATCH, {
        spaceRev: T4,
        prevSpaceRev: T1,
        contiguousOnly: true,
      }),
    ).toBe(true);
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T5);
  });

  it("re-reads a host that is behind its own notification", async () => {
    const { db, engine, calls, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T1, notes: ["first"] };
    const host = writerHost(BOB, bob);
    let reads = 0;
    serve({
      [ALICE]: authority(() => []),
      [BOB]: (url, request) => {
        // The write lands on the host only after the first re-read.
        if (++reads === 3) Object.assign(bob, { rev: T2, notes: ["second"] });
        return host(url, request);
      },
    });
    await engine.syncRepo(SPACE, BOB);
    calls.length = 0;
    await expect(
      engine.syncRepo(SPACE, BOB, { rev: T2 }),
    ).resolves.toMatchObject({ outcome: "synced" });
    expect(calls.filter((call) => call.endsWith("listRepoOps"))).toHaveLength(
      2,
    );
    expect((await getRepoState(db, WATCH, BOB))?.rev).toBe(T2);
    expect(await notes()).toEqual(["second"]);
  });

  it("skips a stale #repoRemoved notification when the checkpoint is already past its spaceRev", async () => {
    const { db, engine, serve, connect, notes } = await setup();
    await connect();
    const bob = { rev: T2, notes: ["bob re-added"] };
    serve({
      [ALICE]: authority(() => [{ did: BOB, state: bob, spaceRev: T3 }]),
      [BOB]: writerHost(BOB, bob),
    });
    await engine.reconcileSpace(SPACE);
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T3);
    expect(await notes()).toEqual(["bob re-added"]);

    // A delayed #repoRemoved from T2 arrives after Bob was re-added at T3.
    await expect(
      engine.handleRepoRemoved(SPACE, BOB, {
        spaceRev: T2,
        prevSpaceRev: T1,
      }),
    ).resolves.toEqual({ outcome: "unchanged", catchUp: false });
    expect(await notes()).toEqual(["bob re-added"]);
    expect(await getRepoState(db, WATCH, BOB)).not.toBeNull();

    // A newer #repoRemoved at T4 removes Bob and advances the checkpoint.
    await expect(
      engine.handleRepoRemoved(SPACE, BOB, {
        spaceRev: T4,
        prevSpaceRev: T3,
      }),
    ).resolves.toEqual({ outcome: "removed", catchUp: false });
    expect(await notes()).toEqual([]);
    expect(await getRepoState(db, WATCH, BOB)).toBeNull();
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T4);
  });
});

describe("credential renewal", () => {
  const jwt = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const delegation = (userDid: string) =>
    `${jwt({})}.${jwt({
      iss: userDid,
      sub: SPACE,
      exp: Math.floor(Date.now() / 1000) + 60,
    })}.signature`;
  const issuing = (
    inner: Handler,
    issued: Array<{ delegationToken: string; notify?: unknown }>,
  ): Handler => {
    return async (url, request) => {
      if (!url.pathname.endsWith("authorizeSpaceSync"))
        return inner(url, request);
      const body = (await request.json()) as {
        credentialKey: string;
        delegationToken: string;
        notify?: { endpoint: string; token: string };
      };
      issued.push({
        delegationToken: body.delegationToken,
        notify: body.notify,
      });
      const now = Math.floor(Date.now() / 1000);
      return Response.json({
        credential: `${jwt({
          typ: "atproto-space-credential+jwt",
          kid: "#atproto",
        })}.${jwt({
          iss: ALICE,
          sub: SPACE,
          iat: now,
          exp: now + 3600,
          jti: `credential-${issued.length}`,
          cnf: { kid: body.credentialKey },
        })}.signature`,
      });
    };
  };

  it("mints a fresh sync credential without granting anyone read access", async () => {
    const renewCredential = vi.fn(async () => ({
      userDid: BOB,
      delegation: delegation(BOB),
    }));
    const { db, engine, serve, notes } = await setup({ renewCredential });
    const bob = { rev: T1, notes: ["from bob"] };
    const issued: Array<{ delegationToken: string; notify?: unknown }> = [];
    serve({
      [ALICE]: issuing(
        authority(() => [{ did: BOB, state: bob, spaceRev: T1 }]),
        issued,
      ),
      [BOB]: writerHost(BOB, bob),
    });
    await engine.reconcileSpace(SPACE);
    expect(renewCredential).toHaveBeenCalledWith({
      spaceUri: SPACE,
      authorityDid: ALICE,
      viewerDid: undefined,
    });
    expect(await notes()).toEqual(["from bob"]);
    expect(issued).toHaveLength(1);
    expect(issued[0].notify).toBeUndefined();
    expect(
      (await loadCredential(db, { ...WATCH, encryptionKey: KEY }))?.viewerDid,
    ).toBe(BOB);
    expect(await hasAccessLease(db, { ...WATCH, userDid: BOB })).toBe(false);

    // A credential with plenty of life left is not renewed again.
    await engine.reconcileSpace(SPACE);
    expect(issued).toHaveLength(1);
  });

  it("re-registers webhook notify via authorizeSpaceSync when enabled or authority PDS changes", async () => {
    const renewCredential = vi.fn(async () => ({
      userDid: BOB,
      delegation: delegation(BOB),
    }));
    const { db, engine, serve } = await setup({
      renewCredential,
      notificationRegistration: "enabled",
    });
    const issued: Array<{ delegationToken: string; notify?: unknown }> = [];
    serve({
      [ALICE]: issuing(authority(() => []), issued),
    });
    await engine.reconcileSpace(SPACE);
    expect(issued).toHaveLength(1);
    expect(issued[0].notify).toMatchObject({
      endpoint: "https://provider.test",
      token: expect.any(String),
    });
    expect((await getSpaceWatch(db, SPACE))?.registrationPdsUrl).toBe(
      "https://authority.test",
    );

    // Reauthorizing keeps the exact same stable token.
    await engine.reauthorizeSpace(SPACE, { spaceRev: T2 });
    expect(issued).toHaveLength(2);
    expect(issued[1].notify).toEqual(issued[0].notify);
  });

  it("falls back once without notify using a fresh delegation on RegistrationNotConfirmed", async () => {
    let minted = 0;
    const renewCredential = vi.fn(async () => ({
      userDid: BOB,
      delegation: `${jwt({})}.${jwt({
        iss: BOB,
        sub: SPACE,
        jti: `delegation-${++minted}`,
        exp: Math.floor(Date.now() / 1000) + 60,
      })}.signature`,
    }));
    const { db, engine, serve, notes } = await setup({
      renewCredential,
      notificationRegistration: "enabled",
    });
    const bob = { rev: T1, notes: ["from bob"] };
    const seen: Array<{ delegationToken: string; notify?: unknown }> = [];
    const inner = issuing(
      authority(() => [{ did: BOB, state: bob, spaceRev: T1 }]),
      seen,
    );
    serve({
      [ALICE]: async (url, request) => {
        if (url.pathname.endsWith("authorizeSpaceSync")) {
          const clone = request.clone();
          const body = (await clone.json()) as {
            delegationToken: string;
            notify?: unknown;
          };
          if (body.notify) {
            seen.push({
              delegationToken: body.delegationToken,
              notify: body.notify,
            });
            return Response.json(
              { error: "RegistrationNotConfirmed" },
              { status: 400 },
            );
          }
        }
        return inner(url, request);
      },
      [BOB]: writerHost(BOB, bob),
    });

    await engine.reconcileSpace(SPACE);
    expect(renewCredential).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(2);
    expect(seen[0].notify).toBeDefined();
    expect(seen[1].notify).toBeUndefined();
    expect(seen[0].delegationToken).not.toBe(seen[1].delegationToken);
    expect(await notes()).toEqual(["from bob"]);
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({
      status: "active",
      registrationExpiresAt: null,
      registrationPdsUrl: null,
    });
  });

  it("goes idle, not paused, when no session can mint, and stays active when the hook fails", async () => {
    const renewCredential = vi.fn(async () => null);
    const { db, engine, serve } = await setup({ renewCredential });
    serve({ [ALICE]: authority(() => []) });
    await expect(engine.reconcileSpace(SPACE)).rejects.toMatchObject({
      code: "CredentialMissing",
    });
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("idle");

    const failing = await setup({
      renewCredential: async () => {
        throw new Error("session store unavailable");
      },
    });
    failing.serve({ [ALICE]: authority(() => []) });
    await expect(failing.engine.reconcileSpace(SPACE)).rejects.toThrow(
      "session store unavailable",
    );
    expect(await getSpaceWatch(failing.db, SPACE)).toMatchObject({
      status: "active",
      consecutiveFailures: 1,
    });
  });

  it("tries the next sponsor after a refusal when more attempts are allowed", async () => {
    const asked: Array<readonly string[] | undefined> = [];
    const renewCredential = vi.fn(
      async (input: { refused?: readonly string[] }) => {
        asked.push(input.refused);
        const userDid = input.refused?.includes(CAROL) ? BOB : CAROL;
        return { userDid, delegation: delegation(userDid) };
      },
    );
    const { db, engine, serve, notes } = await setup({
      renewCredential,
      renewCredentialAttempts: 3,
    });
    await saveAccessLease(db, {
      ...WATCH,
      userDid: CAROL,
      expiresAt: Date.now() + 60_000,
    });
    const bob = { rev: T1, notes: ["from bob"] };
    const issued: Array<{ delegationToken: string; notify?: unknown }> = [];
    const inner = issuing(
      authority(() => [{ did: BOB, state: bob, spaceRev: T1 }]),
      issued,
    );
    serve({
      [ALICE]: async (url, request) => {
        if (url.pathname.endsWith("authorizeSpaceSync")) {
          const body = (await request.clone().json()) as {
            delegationToken: string;
          };
          if (body.delegationToken === delegation(CAROL))
            return Response.json({ error: "NotAuthorized" }, { status: 403 });
        }
        return inner(url, request);
      },
      [BOB]: writerHost(BOB, bob),
    });
    await engine.reconcileSpace(SPACE);
    expect(asked).toEqual([undefined, [CAROL]]);
    expect(await notes()).toEqual(["from bob"]);
    expect(
      (await loadCredential(db, { ...WATCH, encryptionKey: KEY }))?.viewerDid,
    ).toBe(BOB);
    // The refused sponsor lost their grant.
    expect(await hasAccessLease(db, { ...WATCH, userDid: CAROL })).toBe(false);
  });

  it.each([
    { name: "at the attempt limit", attempts: 2, repeat: false },
    { name: "when the hook names a refused sponsor again", attempts: 5, repeat: true },
  ])("stops $name", async ({ attempts, repeat }) => {
    let minted = 0;
    const renewCredential = vi.fn(async () => {
      const userDid = (
        repeat ? CAROL : `did:plc:sponsor${++minted}`
      ) as DidString;
      return { userDid, delegation: delegation(userDid) };
    });
    const { db, engine, serve } = await setup({
      renewCredential,
      renewCredentialAttempts: attempts,
    });
    const inner = authority(() => []);
    serve({
      [ALICE]: (url, request) =>
        url.pathname.endsWith("authorizeSpaceSync")
          ? Response.json({ error: "NotAuthorized" }, { status: 403 })
          : inner(url, request),
    });
    await expect(engine.reconcileSpace(SPACE)).rejects.toMatchObject({
      code: "CredentialMissing",
    });
    expect(renewCredential).toHaveBeenCalledTimes(2);
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("idle");
  });

  it("keeps a still-valid credential when renewal is refused", async () => {
    const { db, engine, serve, notes } = await setup({
      renewCredential: async () => ({
        userDid: CAROL,
        delegation: delegation(CAROL),
      }),
    });
    await saveCredential(db, {
      spaceUri: SPACE,
      generation: 1,
      viewerDid: BOB,
      encryptionKey: KEY,
      credential: await new SpaceCredentialTransport(
        "credential",
        await P256Keypair.create({ exportable: true }),
        Date.now() + 2 * 60_000,
      ).serialize(),
    });
    const bob = { rev: T1, notes: ["from bob"] };
    const inner = authority(() => [{ did: BOB, state: bob, spaceRev: T1 }]);
    serve({
      [ALICE]: (url, request) =>
        url.pathname.endsWith("authorizeSpaceSync")
          ? Response.json({ error: "SpaceNotFound" }, { status: 400 })
          : inner(url, request),
      [BOB]: writerHost(BOB, bob),
    });
    await engine.reconcileSpace(SPACE);
    expect(await notes()).toEqual(["from bob"]);
    expect((await getSpaceWatch(db, SPACE))?.status).toBe("active");
  });
});
