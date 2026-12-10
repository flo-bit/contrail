// Reading one's own write back: `syncSpace({ repo, wait: true })` brings
// that writer current without asking the authority for its writer list, and
// still verifies everything a full pass would. And DID documents kept across
// calls never let a host an account has left refuse for it.
import { P256Keypair } from "@atproto/crypto";
import { resolveConfig } from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import {
  COMMIT_MAC_PROFILE,
  createCommitMacHeaders,
  decapsulate,
  parseMacRequest,
  RepoCommit,
  serializeRecord,
  writeRepoStar,
} from "@atproto/space";
import type { DidString, TidString } from "@atproto/syntax";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isPolicyRead,
  kem,
  kemMethod,
  publishedPolicy,
} from "./fixtures/published-policy";
import { SpaceCredentialTransport } from "../src/protocol";
import {
  acquireSyncLease,
  ensureSpaceWatch,
  getRepoState,
  getSpaceWatch,
  hasAccessLease,
  initSpacesStorage,
  listRepoFailures,
  loadCredential,
  releaseSyncLease,
  saveAccessLease,
  saveCredential,
  updateWatch,
} from "../src/storage";
import { createSpacesWorker } from "../src/worker";

const ALICE = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" as DidString;
const BOB = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb" as DidString;
const CAROL = "did:plc:cccccccccccccccccccccccc" as DidString;
const SPACE = `at:space/${ALICE}/garden.atmo.circle/self`;
const COLLECTION = "garden.atmo.circle.note";
const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const WATCH = { spaceUri: SPACE, generation: 1 };
const T1 = "3m22222222222" as TidString;
const T2 = "3m22222222223" as TidString;
const T3 = "3m22222222224" as TidString;
const lexicons = [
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
          properties: { text: { type: "string" } },
        },
      },
    },
  },
];

type Repo = { rev: TidString; notes: unknown[] };
type Handler = (
  url: URL,
  request: Request,
) => Response | undefined | Promise<Response | undefined>;

const record = (value: unknown) =>
  ({ $type: COLLECTION, ...(value as object) }) as never;

async function commitOf(repo: DidString, state: Repo) {
  const records = await Promise.all(
    state.notes.map((value, index) =>
      serializeRecord(COLLECTION, `note${index}`, record(value)),
    ),
  );
  return {
    records,
    commit: RepoCommit.fromRecords(records).toCommit({
      space: SPACE as never,
      repo,
      rev: state.rev,
    }),
  };
}

const encodedCommit = (commit: Awaited<ReturnType<typeof commitOf>>["commit"]) => ({
  ver: commit.ver,
  rev: commit.rev,
  repo: commit.repo,
  space: commit.space,
  data: { $bytes: Buffer.from(commit.data).toString("base64") },
});

/** A writer's host for one repo. `ops` lets `listRepoOps` serve the
 * operations since a revision; without it, it serves none, and a changed
 * repo is recovered from its archive. */
function writerHost(
  repo: DidString,
  state: Repo,
  ops?: (since: string) => unknown[],
) {
  return async (url: URL, request: Request) => {
    const { commit, records } = await commitOf(repo, state);
    const macRequest = parseMacRequest(
      request.headers.get("accept-signature") ?? undefined,
      COMMIT_MAC_PROFILE,
    )!;
    const { headers } = createCommitMacHeaders(commit, {
      ...macRequest,
      sharedSecret: decapsulate(kem, macRequest.keyShare),
    });
    if (url.pathname.endsWith("getRepo")) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of writeRepoStar(commit, records)) chunks.push(chunk);
      return new Response(Buffer.concat(chunks), {
        headers: { "content-type": "application/vnd.dasl.star", ...headers },
      });
    }
    const since = url.searchParams.get("since") ?? "";
    return Response.json(
      { ops: ops?.(since) ?? [], commit: encodedCommit(commit) },
      { headers },
    );
  };
}

async function setup(
  options: { renew?: boolean; spaceRev?: TidString } = {},
) {
  const projection = resolveConfig({
    namespace: "garden.atmo.circle",
    profiles: [],
    collections: { note: { collection: COLLECTION, validate: true } },
  });
  const db = createSqliteDatabase(":memory:");
  await initSpacesStorage(db, projection);
  await ensureSpaceWatch(db, {
    spaceUri: SPACE,
    policy: "com.atproto.memberspace.policy" as const,
  });
  await saveCredential(db, {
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
  for (const userDid of [BOB, CAROL]) {
    await saveAccessLease(db, {
      userDid,
      spaceUri: SPACE,
      generation: 1,
      expiresAt: Date.now() + 60_000,
      evidence: "test",
    });
  }
  // What each host holds; the authority lists every writer at T1.
  const repos: Record<string, Repo> = {
    [ALICE]: { rev: T1, notes: [] },
    [BOB]: { rev: T1, notes: [{ text: "first" }] },
    [CAROL]: { rev: T1, notes: [{ text: "carol" }] },
  };
  const hosts: Record<string, string> = {
    [ALICE]: "https://authority.test",
    [BOB]: "https://bob.test",
    [CAROL]: "https://carol.test",
  };
  // Answers a test puts in front of the hosts above, by origin.
  const overrides: Record<string, Handler> = {};
  let spaceRev = options.spaceRev ?? T1;
  const calls: string[] = [];
  const ops: Record<string, (since: string) => unknown[]> = {};
  const worker = createSpacesWorker({
    projection,
    lexicons,
    service: {
      endpoint: "https://provider.test",
      audience: "did:web:provider.test#spaces",
    },
    spaceTypes: {
      "garden.atmo.circle": {
        collections: [COLLECTION],
        policy: { $type: "com.atproto.memberspace.policy" },
      },
    },
    logger: { log() {}, warn() {}, error() {} },
    ...(options.renew ? { renewCredential: async () => null } : {}),
    protocol: {
      plcUrl: "https://plc.test",
      async fetch(input, init) {
        const request = new Request(input, init);
        const url = new URL(request.url);
        calls.push(`${url.host}:${url.pathname.split(".").at(-1)}`);
        if (url.host === "plc.test") {
          const did = decodeURIComponent(url.pathname.slice(1));
          return Response.json({
            id: did,
            verificationMethod: [kemMethod(did)],
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: hosts[did],
              },
            ],
          });
        }
        const override = await overrides[url.origin]?.(url, request);
        if (override) return override;
        if (url.origin === hosts[ALICE] || url.origin === "https://authority-new.test") {
          if (url.searchParams.get("repo") === ALICE && !isPolicyRead(url))
            return writerHost(ALICE, repos[ALICE], ops[ALICE])(url, request);
          if (isPolicyRead(url))
            return publishedPolicy(request, SPACE, {
              $type: "com.atproto.memberspace.policy",
              publishPolicy: true,
            });
          if (url.pathname.endsWith("listWriters")) {
            const cursor = url.searchParams.get("cursor");
            if (cursor && cursor >= spaceRev) return Response.json({ repos: [] });
            const repos = [];
            for (const did of [ALICE, BOB, CAROL]) {
              const { commit } = await commitOf(did, repos_(did));
              repos.push({
                $type: "com.atproto.space.defs#repoWrite",
                repo: did,
                repoRev: commit.rev,
                data: { $bytes: Buffer.from(commit.data).toString("base64") },
                spaceRev,
              });
            }
            return Response.json({ repos, cursor: spaceRev });
          }
        }
        for (const did of [BOB, CAROL]) {
          if (url.origin === hosts[did])
            return writerHost(did, repos[did], ops[did])(url, request);
        }
        return new Response("unexpected", { status: 500 });
      },
    },
  });
  const repos_ = (did: string) => repos[did];
  const queued: unknown[] = [];
  const env = {
    DB: db,
    SPACES_CREDENTIAL_ENCRYPTION_KEY: KEY,
    SPACES_QUEUE: {
      async send(message: unknown) {
        queued.push(message);
      },
    },
  };
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const runtime = () => worker.integrated(env, ctx);
  const notes = async () =>
    (
      await runtime().listSpaceRecords<{ value: { text: string } }>({
        userDid: BOB,
        space: SPACE,
        collection: COLLECTION,
      })
    ).records
      .map((item) => item.value.text)
      .sort();
  const ownSync = (userDid: string = BOB, repo: string = BOB) =>
    runtime().syncSpace({ userDid, space: SPACE, repo, wait: true });
  return {
    db,
    repos,
    hosts,
    overrides,
    ops,
    calls,
    queued,
    runtime,
    notes,
    ownSync,
    setSpaceRev: (value: TidString) => (spaceRev = value),
  };
}

afterEach(() => vi.useRealTimers());

describe("reading one's own write back", () => {
  it("syncs only that writer, verified, and reconciles the rest later", async () => {
    const { db, repos, calls, queued, notes, ownSync } = await setup();
    // First contact: the writer is not known here yet, so a full pass runs.
    await ownSync();
    expect(await notes()).toEqual(["carol", "first"]);

    repos[BOB] = { rev: T2, notes: [{ text: "first" }, { text: "second" }] };
    calls.length = 0;
    queued.length = 0;
    expect(await ownSync()).toEqual({ queued: false });
    expect(await notes()).toEqual(["carol", "first", "second"]);
    // Only Bob's host was asked; DID documents were kept from the first call.
    expect(calls).toEqual(["bob.test:listRepoOps", "bob.test:getRepo"]);
    // The full pass just ran, so nothing more is due.
    expect(queued).toEqual([]);
    expect((await getRepoState(db, WATCH, BOB))?.rev).toBe(T2);
  });

  it("applies an incremental page without the archive", async () => {
    const { repos, ops, calls, notes, ownSync } = await setup();
    await ownSync();
    const second = await serializeRecord(COLLECTION, "note1", record({ text: "second" }));
    repos[BOB] = { rev: T2, notes: [{ text: "first" }, { text: "second" }] };
    ops[BOB] = (since) =>
      since === T1
        ? [
            {
              rev: T2,
              collection: COLLECTION,
              rkey: "note1",
              cid: second.cid.toString(),
              prev: null,
              value: { $type: COLLECTION, text: "second" },
            },
          ]
        : [];
    calls.length = 0;
    await ownSync();
    expect(calls).toEqual(["bob.test:listRepoOps"]);
    expect(await notes()).toEqual(["carol", "first", "second"]);
  });

  it("starts the rest of the Space in the background only when it is due", async () => {
    const { db, repos, queued, notes, ownSync } = await setup();
    await ownSync();
    await updateWatch(db, SPACE, { nextReconcileAt: Date.now() - 1 });
    repos[BOB] = { rev: T2, notes: [{ text: "second" }] };
    queued.length = 0;
    await ownSync();
    expect(await notes()).toEqual(["carol", "second"]);
    expect(queued).toEqual([{ kind: "reconcile", space: SPACE }]);
  });

  it("drops what the writer's host does not hold, and excludes an invalid record", async () => {
    const { repos, notes, ownSync } = await setup();
    repos[BOB] = { rev: T1, notes: [{ text: "first" }, { text: "kept" }] };
    await ownSync();
    expect(await notes()).toEqual(["carol", "first", "kept"]);

    // The write the app thought happened did not; another record is invalid.
    repos[BOB] = { rev: T2, notes: [{ text: "first" }, { nottext: 1 }] };
    await ownSync();
    expect(await notes()).toEqual(["carol", "first"]);
  });

  it("does not move the Space checkpoint", async () => {
    const { db, repos, calls, ownSync, setSpaceRev } = await setup();
    await ownSync();
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T1);
    // The authority has moved on; only a full pass would pick that up.
    setSpaceRev(T3);
    repos[BOB] = { rev: T2, notes: [{ text: "second" }] };
    calls.length = 0;
    await ownSync();
    expect(calls.some((call) => call.endsWith("listWriters"))).toBe(false);
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(T1);
  });

  it("takes the full pass for a writer it does not know yet", async () => {
    const { calls, queued, notes, ownSync } = await setup();
    await ownSync();
    expect(calls.some((call) => call.endsWith("listWriters"))).toBe(true);
    expect(calls.some((call) => call.endsWith("getRecord"))).toBe(true);
    expect(queued).toEqual([]);
    expect(await notes()).toEqual(["carol", "first"]);
  });

  it("takes the full pass when a reader names someone else's repo", async () => {
    const { calls, ownSync, setSpaceRev } = await setup();
    await ownSync();
    setSpaceRev(T2);
    calls.length = 0;
    // Bob asks for Carol's repo: the authority is asked who still writes.
    await ownSync(BOB, CAROL);
    expect(calls).toContain("authority.test:listWriters");
    expect(calls).toContain("authority.test:getRecord");
  });

  it("lets the owner fast-sync any writer", async () => {
    const { db, repos, calls, ownSync } = await setup();
    await ownSync();
    repos[CAROL] = { rev: T2, notes: [{ text: "carol again" }] };
    calls.length = 0;
    await ownSync(ALICE, CAROL);
    expect(calls).toEqual(["carol.test:listRepoOps", "carol.test:getRepo"]);
    expect((await getRepoState(db, WATCH, CAROL))?.rev).toBe(T2);
  });

  it("refuses a caller without a grant before any request", async () => {
    const { db, calls, ownSync } = await setup();
    await ownSync();
    const outsider = "did:plc:dddddddddddddddddddddddd";
    calls.length = 0;
    await expect(ownSync(outsider, outsider)).rejects.toMatchObject({
      code: "Forbidden",
    });
    await saveAccessLease(db, {
      userDid: BOB,
      spaceUri: SPACE,
      generation: 1,
      expiresAt: Date.now() - 1,
      evidence: "expired",
    });
    await expect(ownSync()).rejects.toMatchObject({ code: "Forbidden" });
    expect(calls).toEqual([]);
  });

  it.each([false, true])(
    "reports a revoked credential, and the Space goes idle (renewCredential: %s)",
    async (renew) => {
      const { db, hosts, overrides, ownSync } = await setup({ renew });
      await ownSync();
      // The owner's repo: its host is the authority, whose answer is final.
      await ownSync(ALICE, ALICE);
      overrides[hosts[ALICE]] = () =>
        Response.json({ error: "CredentialRevoked" }, { status: 401 });
      await expect(ownSync(ALICE, ALICE)).rejects.toMatchObject({
        code: "CredentialRevoked",
        outcome: "refused",
      });
      expect(await getSpaceWatch(db, SPACE)).toMatchObject({ status: "idle" });
      expect(await loadCredential(db, { ...WATCH, encryptionKey: KEY })).toBeNull();
    },
  );

  it("records a writer host's failure and makes the Space due for its retry", async () => {
    const { db, hosts, overrides, ownSync } = await setup();
    await ownSync();
    await updateWatch(db, SPACE, { nextReconcileAt: Date.now() + 60 * 60_000 });
    overrides[hosts[BOB]] = () => new Response("down", { status: 502 });
    expect(await ownSync()).toEqual({ queued: false });
    const [failure] = await listRepoFailures(db, WATCH);
    expect(failure).toMatchObject({ repoDid: BOB, failures: 1 });
    expect((await getSpaceWatch(db, SPACE))?.nextReconcileAt).toBe(failure.retryAfter);
  });

  it("waits briefly for a busy writer, then takes the full pass within the same budget", async () => {
    const { db, repos, calls, notes, ownSync } = await setup();
    await ownSync();
    const owner = "someone-else";
    await acquireSyncLease(db, { ...WATCH, repoDid: BOB, owner, ttlMs: 60_000 });
    // The other worker finishes while this call waits.
    setTimeout(
      () => void releaseSyncLease(db, { ...WATCH, repoDid: BOB, owner }),
      100,
    );
    repos[BOB] = { rev: T2, notes: [{ text: "second" }] };
    calls.length = 0;
    await ownSync();
    expect(await notes()).toEqual(["carol", "second"]);
    expect(calls.some((call) => call.endsWith("listWriters"))).toBe(false);
  });
});

describe("DID documents kept across calls", () => {
  it("does not take a refusal from a host the authority has left", async () => {
    const { db, hosts, overrides, runtime, ownSync, calls } = await setup();
    await ownSync();
    // Alice moved to a new host; the old one no longer knows the Space.
    hosts[ALICE] = "https://authority-new.test";
    overrides["https://authority.test"] = () =>
      Response.json({ error: "SpaceNotFound" }, { status: 400 });
    overrides["https://authority-new.test"] = async (url, request) => {
      if (!url.pathname.endsWith("authorizeSpaceSync")) return undefined;
      const body = (await request.json()) as { credentialKey: string };
      const part = (value: object) =>
        Buffer.from(JSON.stringify(value)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      return Response.json({
        credential: `${part({ typ: "atproto-space-credential+jwt", kid: "#atproto" })}.${part({
          iss: ALICE,
          sub: SPACE,
          iat: now,
          exp: now + 600,
          jti: "moved",
          cnf: { kid: body.credentialKey },
        })}.signature`,
      });
    };
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 30_000 });
    const part = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const delegation = `${part({})}.${part({ iss: BOB, sub: SPACE, exp: Date.now() / 1000 + 60 })}.signature`;
    calls.length = 0;
    await runtime().authorizeSpace({ userDid: BOB, space: SPACE, delegation, wait: true });
    expect(calls).toContain("authority-new.test:authorizeSpaceSync");
    expect(
      await hasAccessLease(db, { userDid: BOB, spaceUri: SPACE, generation: 1 }),
    ).toBe(true);
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({ status: "active" });

    // A full pass after the move: the policy is read at the new host.
    await runtime().syncSpace({ userDid: BOB, space: SPACE, wait: true });
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({ status: "active" });
  });

  it("does not pause a Space on a stale authority host's answer during a full pass", async () => {
    const { db, hosts, overrides, runtime, ownSync } = await setup();
    await ownSync();
    hosts[ALICE] = "https://authority-new.test";
    overrides["https://authority.test"] = () =>
      Response.json({ error: "SpaceNotFound" }, { status: 400 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 30_000 });
    await runtime().syncSpace({ userDid: BOB, space: SPACE, wait: true });
    expect(await getSpaceWatch(db, SPACE)).toMatchObject({ status: "active" });
  });

  it("follows a writer that moved while its old host answers RepoDeactivated", async () => {
    const { db, repos, hosts, overrides, notes, ownSync } = await setup();
    await ownSync();
    hosts[BOB] = "https://bob-new.test";
    overrides["https://bob.test"] = () =>
      Response.json({ error: "RepoDeactivated" }, { status: 400 });
    repos[BOB] = { rev: T2, notes: [{ text: "after the move" }] };
    overrides["https://bob-new.test"] = (url, request) =>
      writerHost(BOB, repos[BOB])(url, request);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 30_000 });
    await ownSync();
    expect(await notes()).toEqual(["after the move", "carol"]);
    expect((await getRepoState(db, WATCH, BOB))?.pdsUrl).toBe("https://bob-new.test");
    expect(await listRepoFailures(db, WATCH)).toEqual([]);
  });
});
