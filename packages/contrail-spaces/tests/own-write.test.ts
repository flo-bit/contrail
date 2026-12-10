// Reading one's own write back: `syncSpace({ repo, wait: true })` brings
// that writer current without asking the authority for its writer list, and
// still verifies everything a full pass would.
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
import { describe, expect, it } from "vitest";
import { isPolicyRead, kem, kemMethod, publishedPolicy } from "./fixtures/published-policy";
import { SpaceCredentialTransport } from "../src/protocol";
import {
  ensureSpaceWatch,
  getRepoState,
  getSpaceWatch,
  initSpacesStorage,
  saveAccessLease,
  saveCredential,
  updateWatch,
} from "../src/storage";
import { createSpacesWorker } from "../src/worker";

const ALICE = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" as DidString;
const BOB = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb" as DidString;
const SPACE = `at:space/${ALICE}/garden.atmo.circle/self`;
const COLLECTION = "garden.atmo.circle.note";
const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const T1 = "3m22222222222" as TidString;
const T2 = "3m22222222223" as TidString;
const HOSTS: Record<string, string> = {
  [ALICE]: "https://authority.test",
  [BOB]: "https://bob.test",
};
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

async function commitOf(repo: DidString, state: Repo) {
  const records = await Promise.all(
    state.notes.map((value, index) =>
      serializeRecord(
        COLLECTION,
        `note${index}`,
        { $type: COLLECTION, ...(value as object) } as never,
      ),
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

async function setup() {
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
  await saveAccessLease(db, {
    userDid: BOB,
    spaceUri: SPACE,
    generation: 1,
    expiresAt: Date.now() + 60_000,
    evidence: "test",
  });
  // What Bob's host holds, and what the authority lists for him.
  const bob: Repo = { rev: T1, notes: [{ text: "first" }] };
  let listed: Repo = bob;
  const calls: string[] = [];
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
    protocol: {
      plcUrl: "https://plc.test",
      additionalAllowedHosts: ["plc.test", "authority.test", "bob.test"],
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
                serviceEndpoint: HOSTS[did],
              },
            ],
          });
        }
        if (url.origin === HOSTS[ALICE]) {
          if (isPolicyRead(url))
            return publishedPolicy(request, SPACE, {
              $type: "com.atproto.memberspace.policy",
              publishPolicy: true,
            });
          if (url.pathname.endsWith("listWriters")) {
            const cursor = url.searchParams.get("cursor");
            const { commit } = await commitOf(BOB, listed);
            const repos =
              cursor && cursor >= T1
                ? []
                : [
                    {
                      $type: "com.atproto.space.defs#repoWrite",
                      repo: BOB,
                      repoRev: commit.rev,
                      data: {
                        $bytes: Buffer.from(commit.data).toString("base64"),
                      },
                      spaceRev: T1,
                    },
                  ];
            return Response.json({ repos, cursor: repos.length ? T1 : undefined });
          }
        }
        if (url.origin === HOSTS[BOB]) {
          const { commit, records } = await commitOf(BOB, bob);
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
            for await (const chunk of writeRepoStar(commit, records))
              chunks.push(chunk);
            return new Response(Buffer.concat(chunks), {
              headers: { "content-type": "application/vnd.dasl.star", ...headers },
            });
          }
          if (url.pathname.endsWith("listRepoOps")) {
            // No operations: a changed repo fails LtHash and is recovered
            // from its archive.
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
          }
        }
        return new Response("unexpected", { status: 500 });
      },
    },
  });
  const queued: unknown[] = [];
  const env = {
    DB: db,
    SPACES_CREDENTIAL_ENCRYPTION_KEY: KEY,
    SPACES_QUEUE: { async send(message: unknown) { queued.push(message); } },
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
      .map((record) => record.value.text)
      .sort();
  return {
    db,
    bob,
    calls,
    queued,
    runtime,
    notes,
    list: (state: Repo) => (listed = state),
  };
}

describe("reading one's own write back", () => {
  it("syncs only that writer, verified, and reconciles the rest later", async () => {
    const { db, bob, calls, queued, runtime, notes } = await setup();
    // First contact: the writer is not known here yet, so a full pass runs.
    await runtime().syncSpace({ userDid: BOB, space: SPACE, repo: BOB, wait: true });
    expect(await notes()).toEqual(["first"]);
    // A full pass lists writers until an empty page: two requests here.
    expect(calls.filter((call) => call.endsWith("listWriters"))).toHaveLength(2);

    bob.rev = T2;
    bob.notes = [{ text: "first" }, { text: "second" }];
    calls.length = 0;
    queued.length = 0;
    expect(
      await runtime().syncSpace({ userDid: BOB, space: SPACE, repo: BOB, wait: true }),
    ).toEqual({ queued: false });
    expect(await notes()).toEqual(["first", "second"]);
    // Only Bob's host was asked; DID documents were kept from the first call.
    expect(calls).toEqual(["bob.test:listRepoOps", "bob.test:getRepo"]);
    // The full pass just ran, so nothing more is due.
    expect(queued).toEqual([]);
    expect((await getRepoState(db, { spaceUri: SPACE, generation: 1 }, BOB))?.rev).toBe(T2);
  });

  it("starts the rest of the Space in the background only when it is due", async () => {
    const { db, bob, queued, runtime, notes } = await setup();
    await runtime().syncSpace({ userDid: BOB, space: SPACE, repo: BOB, wait: true });
    await updateWatch(db, SPACE, { nextReconcileAt: Date.now() - 1 });
    bob.rev = T2;
    bob.notes = [{ text: "second" }];
    queued.length = 0;
    await runtime().syncSpace({ userDid: BOB, space: SPACE, repo: BOB, wait: true });
    expect(await notes()).toEqual(["second"]);
    expect(queued).toEqual([{ kind: "reconcile", space: SPACE }]);
  });

  it("drops what the writer's host does not hold, and excludes an invalid record", async () => {
    const { bob, runtime, notes } = await setup();
    bob.notes = [{ text: "first" }, { text: "kept" }];
    await runtime().syncSpace({ userDid: BOB, space: SPACE, repo: BOB, wait: true });
    expect(await notes()).toEqual(["first", "kept"]);

    // The write the app thought happened did not; another record is invalid.
    bob.rev = T2;
    bob.notes = [{ text: "first" }, { nottext: 1 }];
    await runtime().syncSpace({ userDid: BOB, space: SPACE, repo: BOB, wait: true });
    expect(await notes()).toEqual(["first"]);
  });

  it("does not move the Space checkpoint", async () => {
    const { db, bob, runtime } = await setup();
    await runtime().syncSpace({ userDid: BOB, space: SPACE, repo: BOB, wait: true });
    const before = (await getSpaceWatch(db, SPACE))?.spaceRev;
    bob.rev = T2;
    bob.notes = [{ text: "second" }];
    await runtime().syncSpace({ userDid: BOB, space: SPACE, repo: BOB, wait: true });
    expect((await getSpaceWatch(db, SPACE))?.spaceRev).toBe(before);
  });

  it("falls back to a full pass for a writer it does not know yet", async () => {
    const { calls, queued, runtime, notes } = await setup();
    await runtime().syncSpace({ userDid: BOB, space: SPACE, repo: BOB, wait: true });
    expect(calls.some((call) => call.endsWith("listWriters"))).toBe(true);
    expect(calls.some((call) => call.endsWith("getRecord"))).toBe(true);
    expect(queued).toEqual([]);
    expect(await notes()).toEqual(["first"]);
  });
});
