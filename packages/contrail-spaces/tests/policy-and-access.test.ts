// The policy is decided per Space, from what its authority publishes, and a
// Space is treated as decided by its authority's own host only where the
// application opts in. Also: reads of a public Space without a person.
import {
  bindRecordValidationLexicons,
  createIngestEvent,
  ingestRecords,
  resolveConfig,
} from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { jsonToLex } from "@atproto/lex-json";
import {
  COMMIT_MAC_PROFILE,
  createCommitMacHeaders,
  decapsulate,
  parseMacRequest,
  RepoCommit,
  serializeRecord,
  writeRepoStar,
} from "@atproto/space";
import { describe, expect, it, vi } from "vitest";
import {
  createIsolatedProjection,
  deleteIsolatedWriterStatements,
} from "../src/isolated-projection";
import { rawCid } from "./fixtures/raw-cid";
import { isSyncedSpacePolicy } from "../src/policy";
import {
  getSpaceWatch,
  hideDeletedSpace,
  hasAccessLease,
  initSpacesStorage,
  saveAccessLease,
  saveRepoStateStatement,
  updateWatch,
} from "../src/storage";
import * as storage from "../src/storage";
import { claimPublic, duePublic } from "../src/public-watch";
import { spaceProjectionKey } from "../src/uri";
import { createSpacesWorker } from "../src/worker";
import type { SpaceTypeConfig } from "../src/sync";
import type { AuthorityPolicyInput } from "../src/policy";
import {
  isPolicyRead,
  kem,
  kemMethod,
  publishedPolicy,
} from "./fixtures/published-policy";

const host = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const group = "did:plc:gggggggggggggggggggggggg";
const reader = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const audience = "did:web:events.example#spaces";
const type = "community.lexicon.calendar.collection";
const collection = "community.lexicon.calendar.event";
const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const GROUP_HOST = "https://groups.example";
const picture = new TextEncoder().encode("group picture");

const eventSpace = `at:space/${host}/${type}/party`;
const groupSpace = `at:space/${group}/${type}/calendar`;

const MEMBERSPACE = {
  $type: "com.atproto.memberspace.policy",
  publishPolicy: true,
};
const GROUP_POLICY = {
  $type: "org.atgrp.policy",
  grants: [{ role: "member", read: true, write: true }],
};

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
          required: ["name"],
          properties: {
            name: { type: "string" },
            picture: { type: "blob", accept: ["image/*"] },
          },
        },
      },
    },
  },
];

const part = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const delegationFor = (userDid: string, space: string) =>
  `${part({})}.${part({ iss: userDid, sub: space, exp: Date.now() / 1000 + 60 })}.signature`;

/** A credential as an authority issues one, for the key in the request. */
async function credential(request: Request, space: string, iss: string, spaceRev?: string) {
  const body = (await request.json()) as {
    credentialKey: string;
    delegationToken?: string;
  };
  const now = Math.floor(Date.now() / 1000);
  return {
    body,
    response: Response.json({
      spaceRev,
      credential: `${part({ typ: "atproto-space-credential+jwt", kid: "#atproto" })}.${part(
        {
          iss,
          sub: space,
          iat: now,
          exp: now + 600,
          jti: crypto.randomUUID(),
          cnf: { kid: body.credentialKey },
        },
      )}.signature`,
    }),
  };
}

interface Authority {
  /** The published policy, or null for none. */
  policy: Record<string, unknown> | null;
  /** Issue a credential without a delegation. */
  anonymous?: boolean;
  /** Answer for every request about the Space instead. */
  refuse?: () => Response;
  /** Runs while the authority is deciding, before it answers. */
  deciding?: () => Promise<void>;
  archiving?: () => Promise<void>;
  policyRead?: () => Promise<void>;
  listing?: (entry: Awaited<ReturnType<typeof authorityRepo>>["entry"], cursor: string | null) => Response | Promise<Response>;
  repoPolicy?: Record<string, unknown> | null;
  writer?: string;
  writerRecords?: Record<string, Record<string, unknown>>;
  writerRev?: string;
  spaceRev?: string;
  /** The connection to the host fails: for authorizeSpaceSync, or for the
   * published policy read. */
  outage?: "authorize" | "policy";
  /** The authority's own records in the Space (rkey: JSON value), which
   * makes it the Space's one writer. */
  records?: Record<string, Record<string, unknown>>;
}

/** The authority's repo in `space` holding `records`: its listWriters
 * entry, and the archive its host serves. */
async function authorityRepo(space: string, records: Record<string, Record<string, unknown>>, policy: Authority["policy"], writer = space.split("/")[1], rev = "3kaaaaaaaaaaa") {
  const serialized = await Promise.all(
    Object.entries(records).map(([rkey, value]) =>
      serializeRecord(collection as never, rkey as never, jsonToLex(value as never) as never),
    ),
  );
  if (policy) serialized.unshift(await serializeRecord("com.atproto.space.policy", "self", {
    $type: "com.atproto.space.policy", policy,
  } as never));
  const commit = RepoCommit.fromRecords(serialized).toCommit({
    space: space as never,
    repo: writer as never,
    rev: rev as never,
  });
  return {
    entry: {
      $type: "com.atproto.space.defs#repoWrite",
      repo: commit.repo,
      repoRev: commit.rev,
      data: { $bytes: Buffer.from(commit.data).toString("base64") },
      spaceRev: commit.rev,
    },
    async archive(request: Request) {
      const mac = parseMacRequest(
        request.headers.get("accept-signature") ?? undefined,
        COMMIT_MAC_PROFILE,
      )!;
      const sharedSecret = decapsulate(kem, mac.keyShare);
      const chunks: Uint8Array[] = [];
      for await (const chunk of writeRepoStar(commit, serialized)) chunks.push(chunk);
      return new Response(Buffer.concat(chunks), {
        headers: {
          "content-type": "application/vnd.dasl.star",
          ...createCommitMacHeaders(commit, { ...mac, sharedSecret }).headers,
        },
      });
    },
  };
}

async function fixture(
  types: Record<string, SpaceTypeConfig>,
  authorities: Record<string, Authority>,
  extra: Record<string, unknown> = {},
) {
  const projection = resolveConfig({
    namespace: "community.lexicon.calendar.private",
    profiles: [],
    collections: { event: { collection, validate: true, queryable: { name: {} } } },
    validation: { verifyCid: false },
  });
  bindRecordValidationLexicons(projection, lexicons);
  const db = createSqliteDatabase(":memory:");
  await initSpacesStorage(db, projection);
  const requests: Array<{ url: URL; delegation?: string }> = [];
  const pdsOf = (did: string) =>
    did === group ? GROUP_HOST : "https://pds.example";
  const restart = () => createSpacesWorker({
    projection,
    lexicons,
    service: { endpoint: "https://events.example", audience },
    spaceTypes: types,
    protocol: {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "plc.directory") {
          const did = decodeURIComponent(url.pathname.slice(1));
          return Response.json({
            id: did,
            verificationMethod: [kemMethod(did)],
            service: [
              {
                id: "#atproto_pds",
                type: "AtprotoPersonalDataServer",
                serviceEndpoint: pdsOf(did),
              },
            ],
          });
        }
        const space = url.searchParams.get("space") ?? "";
        if (url.pathname.endsWith("authorizeSpaceSync")) {
          const cloned = request.clone();
          const { space: body } = (await cloned.json()) as { space: string };
          const authority = authorities[body];
          const issued = await credential(
            request,
            body,
            body.split("/")[1],
            authority?.spaceRev,
          );
          requests.push({ url, delegation: issued.body.delegationToken });
          if (authority?.outage === "authorize") throw new TypeError("fetch failed: reset");
          if (!authority) return Response.json({ error: "SpaceNotFound" }, { status: 400 });
          await authority.deciding?.();
          if (authority.refuse) return authority.refuse();
          if (!issued.body.delegationToken && !authority.anonymous)
            return Response.json({ error: "SpaceNotFound" }, { status: 400 });
          return issued.response;
        }
        requests.push({ url });
        // A refusal answers every request made for the Space.
        const refusal = authorities[space]?.refuse;
        if (refusal) return refusal();
        if (isPolicyRead(url)) {
          await authorities[space]?.policyRead?.();
          if (authorities[space]?.outage === "policy")
            throw new DOMException("timed out", "TimeoutError");
          const policy = authorities[space]?.policy;
          if (!policy)
            return Response.json({ error: "RecordNotFound" }, { status: 400 });
          return publishedPolicy(request, space, policy);
        }
        const authority = authorities[space];
        const records = authority?.records;
        const repo = records && (await authorityRepo(space, records,
          authority.repoPolicy === undefined ? authority.policy : authority.repoPolicy));
        const other = records && authority.writer && await authorityRepo(space, authority.writerRecords ?? records, null, authority.writer, authority.writerRev);
        if (url.pathname.endsWith("listWriters")) {
          if (repo && authority.listing) return authority.listing(repo.entry, url.searchParams.get("cursor"));
          return Response.json({ repos: repo ? [repo.entry, ...(other ? [other.entry] : [])] : [] });
        }
        if (url.pathname.endsWith("getRepo") && repo) {
          await authorities[space]?.archiving?.();
          return other && url.searchParams.get("repo") === authority.writer ? other.archive(request) : repo.archive(request);
        }
        if (url.pathname.endsWith("getBlob")) return new Response(picture);
        return new Response("unexpected", { status: 500 });
      },
    },
    ...extra,
  } as never);
  const worker = restart();
  const env = { DB: db, SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey };
  const runtime = worker.integrated(env, {
    waitUntil() {},
  } as unknown as ExecutionContext);
  return { db, runtime, requests, worker, env, projection, restart };
}

/** A record (with a picture) in a Space's projection, as sync leaves it. */
async function seed(
  db: Awaited<ReturnType<typeof fixture>>["db"],
  projection: Awaited<ReturnType<typeof fixture>>["projection"],
  space: string,
  writer: string,
) {
  const uri = `${space}/${writer}/${collection}/one`;
  await db.batch([
    saveRepoStateStatement(db, {
      spaceUri: space,
      spaceGeneration: 1,
      repoDid: writer,
      pdsUrl: "https://pds.example",
      rev: "3kaaaaaaaaaaa",
      ltHash: new Uint8Array(4),
      commitHash: new Uint8Array(4),
    }),
  ]);
  const cid = rawCid(picture);
  await ingestRecords(
    db,
    [
      createIngestEvent({
        uri,
        did: writer,
        collection,
        rkey: "one",
        operation: "create",
        cid: "test-cid",
        value: {
          $type: collection,
          name: "Public group",
          picture: {
            $type: "blob",
            ref: { $link: cid },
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
  return { uri, cid };
}

const memberspaceOnly: SpaceTypeConfig = {
  collections: [collection],
  policy: { $type: "com.atproto.memberspace.policy" },
};
const eventsAndGroups = (
  authority = vi.fn(
    ({ host: origin, published }: AuthorityPolicyInput) =>
      origin === GROUP_HOST && published?.$type === "org.atgrp.policy",
  ),
): SpaceTypeConfig => ({ ...memberspaceOnly, authority });

describe("the policy is decided per Space", () => {
  it("decides a private event and a group calendar of one type differently", async () => {
    const authority = vi.fn(
      ({ host: origin, published }: AuthorityPolicyInput) =>
        origin === GROUP_HOST && published?.$type === "org.atgrp.policy",
    );
    const { db, runtime } = await fixture(
      { [type]: eventsAndGroups(authority) },
      {
        [eventSpace]: { policy: MEMBERSPACE },
        [groupSpace]: { policy: GROUP_POLICY },
      },
    );
    for (const space of [eventSpace, groupSpace])
      await runtime.authorizeSpace({
        userDid: reader,
        space,
        delegation: delegationFor(reader, space),
        wait: true,
      });
    expect(await getSpaceWatch(db, eventSpace)).toMatchObject({
      policy: "com.atproto.memberspace.policy",
      status: "active",
    });
    expect(await getSpaceWatch(db, groupSpace)).toMatchObject({
      policy: "authority",
      status: "active",
    });
    // Asked only about the Space that published no baseline policy.
    expect(authority).toHaveBeenCalledTimes(2); // connection + its first pass
    expect(authority.mock.calls.every(([input]) => input.space === groupSpace)).toBe(
      true,
    );
    expect(authority.mock.calls[0][0]).toMatchObject({
      spaceType: type,
      authorityDid: group,
      host: GROUP_HOST,
      published: GROUP_POLICY,
    });
    // The private event keeps its member list; the group calendar has none.
    const ownerSession = {
      did: host,
      handle: async () =>
        Response.json({ members: [{ did: reader, read: true, write: false }] }),
    };
    await expect(
      runtime.listSpaceMembers({ session: ownerSession as never, space: eventSpace }),
    ).resolves.toMatchObject({ members: [{ did: reader }] });
    await expect(
      runtime.listSpaceMembers({
        session: { ...ownerSession, did: group } as never,
        space: groupSpace,
      }),
    ).rejects.toThrow("Only a memberspace has a member list");
  });

  it("never treats a Space as decided by its authority without the application's opt-in", async () => {
    const { db, runtime, requests } = await fixture(
      { [type]: memberspaceOnly },
      { [groupSpace]: { policy: GROUP_POLICY } },
    );
    await expect(
      runtime.authorizeSpace({
        userDid: reader,
        space: groupSpace,
        delegation: delegationFor(reader, groupSpace),
      }),
    ).rejects.toMatchObject({ code: "PolicyMismatch", outcome: "refused" });
    expect(await getSpaceWatch(db, groupSpace)).toBeNull();
    expect(requests.some(({ url }) => isPolicyRead(url))).toBe(true);
  });

  it("never asks the hook about a baseline policy, and keeps the memberspace check", async () => {
    const authority = vi.fn(() => true);
    const { runtime } = await fixture(
      { [type]: eventsAndGroups(authority) },
      {
        // A memberspace that does not match configuration (public read).
        [eventSpace]: { policy: { ...MEMBERSPACE, publicRead: true } },
        // A memberspace that does not publish its policy.
        [`${eventSpace}2`]: { policy: { ...MEMBERSPACE, publishPolicy: false } },
        // A personal space.
        [`${eventSpace}3`]: {
          policy: { $type: "com.atproto.personalspace.policy" },
        },
        // Nothing published at all.
        [`${eventSpace}4`]: { policy: null },
      },
    );
    for (const [space, code] of [
      [eventSpace, "PolicyMismatch"],
      [`${eventSpace}2`, "PolicyMismatch"],
      [`${eventSpace}3`, "PolicyMismatch"],
      [`${eventSpace}4`, "PolicyNotPublished"],
    ] as const) {
      await expect(
        runtime.authorizeSpace({
          userDid: reader,
          space,
          delegation: delegationFor(reader, space),
        }),
      ).rejects.toMatchObject({ code });
    }
    expect(authority).not.toHaveBeenCalled();
  });

  it("refuses a Space whose host the hook does not trust", async () => {
    const authority = vi.fn(() => false);
    const { runtime } = await fixture(
      { [type]: eventsAndGroups(authority) },
      { [groupSpace]: { policy: GROUP_POLICY } },
    );
    await expect(
      runtime.authorizeSpace({
        userDid: reader,
        space: groupSpace,
        delegation: delegationFor(reader, groupSpace),
      }),
    ).rejects.toMatchObject({ code: "PolicyMismatch" });
    expect(authority).toHaveBeenCalledTimes(1);
  });

  it("pauses a Space whose published policy changes kind, and never switches it silently", async () => {
    const authorities: Record<string, Authority> = {
      [eventSpace]: { policy: MEMBERSPACE },
    };
    const { db, runtime } = await fixture(
      { [type]: eventsAndGroups(vi.fn(() => true)) },
      authorities,
    );
    await runtime.authorizeSpace({
      userDid: reader,
      space: eventSpace,
      delegation: delegationFor(reader, eventSpace),
      wait: true,
    });
    authorities[eventSpace].policy = GROUP_POLICY;
    await expect(
      runtime.syncSpace({ userDid: host, space: eventSpace, wait: true }),
    ).rejects.toMatchObject({ code: "PolicyChanged", outcome: "refused" });
    expect(await getSpaceWatch(db, eventSpace)).toMatchObject({
      status: "paused",
      policy: "com.atproto.memberspace.policy",
    });
    // A new authorization does not switch it either.
    await expect(
      runtime.authorizeSpace({
        userDid: reader,
        space: eventSpace,
        delegation: delegationFor(reader, eventSpace),
      }),
    ).rejects.toMatchObject({ code: "PolicyChanged" });
  });

  it("refuses a published member list the type rules out: at connection, and later by pausing", async () => {
    const listed = { ...MEMBERSPACE, publishMembers: true };
    const authorities: Record<string, Authority> = { [eventSpace]: { policy: listed } };
    const { db, runtime } = await fixture(
      {
        [type]: {
          ...memberspaceOnly,
          policy: { $type: "com.atproto.memberspace.policy", publishMembers: false },
        },
      },
      authorities,
    );
    const connect = () =>
      runtime.authorizeSpace({
        userDid: reader,
        space: eventSpace,
        delegation: delegationFor(reader, eventSpace),
        wait: true,
      });
    // At connection the Space is refused before it is watched.
    await expect(connect()).rejects.toMatchObject({
      code: "PolicyMismatch",
      outcome: "refused",
    });
    expect(await getSpaceWatch(db, eventSpace)).toBeNull();
    // Once watched, a Space that starts publishing its list is paused.
    authorities[eventSpace].policy = MEMBERSPACE;
    await connect();
    authorities[eventSpace].policy = listed;
    await expect(
      runtime.syncSpace({ userDid: host, space: eventSpace, wait: true }),
    ).rejects.toMatchObject({ code: "PolicyMismatch", outcome: "refused" });
    expect(await getSpaceWatch(db, eventSpace)).toMatchObject({ status: "paused" });
  });

  it("rejects a Space type with neither a policy nor an authority hook", () => {
    expect(() =>
      createSpacesWorker({
        projection: resolveConfig({
          namespace: "x.y.z",
          profiles: [],
          collections: { event: { collection, validate: true } },
        }),
        lexicons,
        service: { endpoint: "https://events.example", audience },
        spaceTypes: { [type]: { collections: [collection] } },
      }),
    ).toThrow("requires an explicit supported policy or an authority hook");
    // The old configuration marker is no wire policy and no longer accepted.
    expect(isSyncedSpacePolicy({ $type: "authority" })).toBe(false);
    expect(() =>
      createSpacesWorker({
        projection: resolveConfig({
          namespace: "x.y.z",
          profiles: [],
          collections: { event: { collection, validate: true } },
        }),
        lexicons,
        service: { endpoint: "https://events.example", audience },
        spaceTypes: {
          [type]: { collections: [collection], policy: { $type: "authority" } as never },
        },
      }),
    ).toThrow("requires an explicit supported policy");
  });

  it("still requires managed Spaces to be managed by this service", () => {
    expect(() =>
      createSpacesWorker({
        projection: resolveConfig({
          namespace: "x.y.z",
          profiles: [],
          collections: { event: { collection, validate: true } },
        }),
        lexicons,
        service: { endpoint: "https://events.example", audience },
        spaceTypes: {
          [type]: {
            collections: [collection],
            policy: {
              $type: "com.atproto.managedspace.policy",
              managingApp: "did:web:host.example#group_host",
            },
          },
        },
      }),
    ).toThrow("must be managed by this service");
  });
});

describe("durable public watches", () => {
  const follow = {
    space: groupSpace,
    mode: "public",
    refreshMs: 300_000,
    maxAgeMs: 600_000,
  } as const;
  const uri = `${groupSpace}/${group}/${collection}/one`;
  const read = {
    space: groupSpace,
    uris: [uri, `${groupSpace}/${group}/${collection}/missing`],
  };
  const setup = async (extra = {}, others: Record<string, Authority> = {}) => {
    const authority: Authority = {
      anonymous: true,
      policy: { ...GROUP_POLICY, publicRead: true },
      records: { one: { $type: collection, name: "Garden" } },
    };
    const f = await fixture(
      { [type]: eventsAndGroups() },
      { ...others, [groupSpace]: authority },
      extra,
    );
    const tick = async () => {
      const tasks: Promise<unknown>[] = [];
      await f.restart().scheduled!({} as ScheduledController, f.env, {
        waitUntil(task: Promise<unknown>) {
          tasks.push(task);
        },
      } as ExecutionContext);
      await Promise.all(tasks);
    };
    const snapshot = () =>
      f
        .restart()
        .integrated(f.env, {} as ExecutionContext)
        .getPublicSnapshot(read);
    const due = () =>
      f.db.prepare("UPDATE spaces_public_watches SET due_at = 0").run();
    return { ...f, tick, authority, snapshot, due };
  };

  const member = () => ({
    space: groupSpace,
    userDid: reader,
    delegation: delegationFor(reader, groupSpace),
    wait: true,
  });

  it("renews exact private evidence without replaying writers and fences a higher advertised revision", async () => {
    const authority: Authority = {
      spaceRev: "3kaaaaaaaaaaa", policy: GROUP_POLICY,
      records: { one: { $type: collection, name: "Garden" } },
    };
    const { runtime, requests, db } = await fixture(
      { [type]: { ...eventsAndGroups(), checkLeases: true } }, { [groupSpace]: authority },
    );
    const renew = () => runtime.authorizeSpace(member());
    const credential = () => db.prepare("SELECT * FROM spaces_credentials").first();
    await runtime.authorizeSpace(member());
    const original = await credential();
    requests.length = 0;
    await renew();
    expect(await credential()).toEqual(original);
    expect(requests.some(r => r.url.pathname.endsWith("authorizeSpaceSync"))).toBe(true);
    expect(requests.some(r => r.url.pathname.endsWith("listWriters"))).toBe(false);
    const fresh = () => runtime.getSpaceFreshness({ space: groupSpace, userDid: group });
    expect((await fresh()).authoritySyncedAt).toBeTruthy();
    authority.spaceRev = "3kbbbbbbbbbbb";
    await renew();
    expect(requests.some(r => r.url.pathname.endsWith("listWriters"))).toBe(true);
    // The issued revision is ahead of the actual listing: still fenced.
    expect((await fresh()).authoritySyncedAt).toBeUndefined();
    expect(await credential()).toEqual(original);
  });

  it("only reports writer verification for authenticated, waiting opt-ins", async () => {
    const { runtime, authority, requests } = await setup();
    authority.spaceRev = "3kaaaaaaaaaaa";
    const listings = () => requests.filter(({ url }) => url.pathname.endsWith("listWriters"));
    const ordinary = await runtime.authorizeSpace(member());
    expect(ordinary).not.toHaveProperty("writersVerified");
    expect(listings()).toHaveLength(1);
    expect(await runtime.authorizeSpace(member())).not.toHaveProperty("writersVerified");
    expect(await runtime.authorizeSpace({ ...member(), wait: false, verifyWriters: true }))
      .not.toHaveProperty("writersVerified");
    expect(listings()).toHaveLength(1);
    expect((await runtime.authorizeSpace({ ...member(), verifyWriters: true })).writersVerified).toBe(true);
    expect(listings()).toHaveLength(2);
    expect(listings()[1].url.searchParams.has("cursor")).toBe(false);
    expect(await runtime.authorizeSpace({ space: groupSpace, wait: true, verifyWriters: true }))
      .not.toHaveProperty("writersVerified");
  });

  it.each([undefined, "2222222222221"])("requires a valid issued revision (%s) only for verification", async spaceRev => {
    const { runtime, authority } = await setup();
    authority.spaceRev = spaceRev;
    expect(await runtime.authorizeSpace(member())).not.toHaveProperty("writersVerified");
    expect((await runtime.authorizeSpace({ ...member(), verifyWriters: true })).writersVerified).toBe(false);
  });

  it.each([
    { spaceRev: "zaaaaaaaaaaaa" },
    { spaceRev: 123 },
    { repoRev: "not-a-tid" },
  ])("rejects malformed listing revisions even before a valid entry (%j)", async invalid => {
    const { runtime, authority, db } = await setup();
    authority.spaceRev = "3kaaaaaaaaaaa";
    authority.listing = entry => Response.json({ repos: [{ ...entry, ...invalid }, entry] });
    expect((await runtime.authorizeSpace({ ...member(), verifyWriters: true })).writersVerified).toBe(false);
    expect((await getSpaceWatch(db, groupSpace))?.spaceRev).toBeNull();
  });

  it("cannot bind an in-flight authorization to a rediscovered generation", async () => {
    const { db, runtime, authority } = await setup();
    authority.spaceRev = "3kaaaaaaaaaaa";
    await runtime.authorizeSpace(member());
    authority.policyRead = async () => {
      delete authority.policyRead;
      await hideDeletedSpace(db, (await getSpaceWatch(db, groupSpace))!);
      await runtime.authorizeSpace({
        ...member(), rediscover: true, userDid: host, delegation: delegationFor(host, groupSpace),
      });
    };
    await expect(runtime.authorizeSpace({ ...member(), verifyWriters: true })).rejects.toMatchObject({
      outcome: "unavailable",
    });
    const current = { spaceUri: groupSpace, generation: 2 };
    expect((await storage.loadCredential(db, { ...current, encryptionKey }))?.viewerDid).toBe(host);
    expect(await storage.loadAccessLease(db, { ...current, userDid: reader })).toBeNull();
  });

  it.each(["write", "remove"])("ignores a delayed writer %s after rediscovery", async mode => {
    const { db, runtime, authority, requests } = await setup();
    authority.spaceRev = "3kaaaaaaaaaaa";
    await runtime.authorizeSpace(member());
    authority.listing = async entry => {
      delete authority.listing;
      await hideDeletedSpace(db, (await getSpaceWatch(db, groupSpace))!);
      await runtime.authorizeSpace({ ...member(), rediscover: true });
      requests.length = 0;
      const delayed = mode === "remove"
        ? { $type: "com.atproto.space.defs#repoRemoved", repo: group, spaceRev: entry.spaceRev }
        : { ...entry, repo: host };
      return Response.json({ repos: [delayed] });
    };
    expect((await runtime.authorizeSpace({ ...member(), verifyWriters: true })).writersVerified).toBe(false);
    expect(requests.some(({ url }) => url.pathname.endsWith("getRepo"))).toBe(false);
    expect(await runtime.getSpaceState(member())).toMatchObject({ writers: [group], failedWriters: [] });
  });

  it("does not certify an empty listing or one behind the issued revision", async () => {
    const { runtime, authority } = await setup();
    const verify = () => runtime.authorizeSpace({ ...member(), verifyWriters: true });
    authority.spaceRev = "3kaaaaaaaaaaa";
    expect((await verify()).writersVerified).toBe(true);
    authority.listing = () => Response.json({ repos: [] });
    expect((await verify()).writersVerified).toBe(false);
    delete authority.listing;
    authority.spaceRev = "3kbbbbbbbbbbb";
    expect((await verify()).writersVerified).toBe(false);
  });

  it.each(["empty full", "old full", "empty ordinary", "behind target"])(
    "does not refresh old authority evidence or shortcut the next visit: %s", async mode => {
      const { runtime, authority, requests } = await setup();
      authority.spaceRev = "3kaaaaaaaaaaa";
      await runtime.authorizeSpace(member());
      const state = () => runtime.getSpaceState(member());
      const before = await state();
      expect(before.authoritySyncedAt).toBeDefined();
      await new Promise(resolve => setTimeout(resolve, 5));
      authority.spaceRev = "3kbbbbbbbbbbb";
      if (mode.startsWith("empty")) authority.listing = () => Response.json({ repos: [] });
      if (mode === "behind target") authority.listing = entry => Response.json({
        repos: [{ ...entry, spaceRev: authority.spaceRev, repoRev: authority.spaceRev }],
      });
      const checked = mode.endsWith("full");
      const result = await runtime.authorizeSpace({ ...member(), verifyWriters: checked });
      if (checked) expect(result.writersVerified).toBe(false);
      expect(await state()).toMatchObject({ authoritySyncedAt: before.authoritySyncedAt, spaceRev: before.spaceRev });
      requests.length = 0;
      await runtime.authorizeSpace(member());
      expect(requests.some(({ url }) => url.pathname.endsWith("listWriters"))).toBe(true);
      expect((await state()).authoritySyncedAt).toBe(before.authoritySyncedAt);
    },
  );

  it("can extend a certified authority at an empty incremental cursor", async () => {
    const { runtime, authority } = await setup();
    authority.spaceRev = "3kaaaaaaaaaaa";
    await runtime.authorizeSpace(member());
    const before = await runtime.getSpaceState(member());
    authority.listing = (_, cursor) => {
      expect(cursor).toBe(before.spaceRev);
      return Response.json({ repos: [] });
    };
    await new Promise(resolve => setTimeout(resolve, 5));
    await runtime.syncSpace({ userDid: reader, space: groupSpace, wait: true });
    expect((await runtime.getSpaceState(member())).authoritySyncedAt! > before.authoritySyncedAt!).toBe(true);
  });

  it.each(["busy", "deadline"])("does not certify previously synced writers on an incomplete %s pass", async mode => {
    const { db, runtime, authority } = await setup();
    authority.policy = GROUP_POLICY;
    authority.spaceRev = "3kaaaaaaaaaaa";
    const verify = () => runtime.authorizeSpace({ ...member(), verifyWriters: true });
    const first = await verify();
    expect(first.writersVerified).toBe(true);
    // The local checkpoint alone looks current, but the listing now names a
    // different commit. Neither a busy lease nor the budget is a writer error.
    authority.records = { one: { $type: collection, name: "Changed" } };
    const lease = { spaceUri: groupSpace, generation: first.generation, repoDid: group, owner: "other" };
    const clock = vi.spyOn(Date, "now");
    try {
      if (mode === "busy") expect(await storage.acquireSyncLease(db, lease)).toBe(true);
      else authority.listing = entry => {
        clock.mockReturnValue(Date.now() + 26_000);
        return Response.json({ repos: [entry] });
      };
      expect((await verify()).writersVerified).toBe(false);
      expect(await runtime.getSpaceState(member())).toMatchObject({ writers: [group], failedWriters: [] });
    } finally {
      clock.mockRestore();
      if (mode === "busy") await storage.releaseSyncLease(db, lease);
    }
  });

  it.each(["busy", "deadline", "backed off"])(
    "says the authority's repo was synced only for a pass that read it to the end (%s)",
    async mode => {
      const { db, runtime, authority } = await setup();
      authority.policy = GROUP_POLICY;
      authority.spaceRev = "3kaaaaaaaaaaa";
      const first = await runtime.authorizeSpace(member());
      const state = () => runtime.getSpaceState(member());
      const pass = () => runtime.syncSpace({ userDid: reader, space: groupSpace, wait: true });
      const before = (await state()).authoritySyncedAt;
      expect(before).toBeDefined();
      await new Promise(resolve => setTimeout(resolve, 5));
      // The authority wrote again; no pass below gets to read it.
      authority.records = { one: { $type: collection, name: "Changed" } };
      const scope = { spaceUri: groupSpace, generation: first.generation };
      const lease = { ...scope, repoDid: group, owner: "other" };
      const clock = vi.spyOn(Date, "now");
      try {
        if (mode === "busy") expect(await storage.acquireSyncLease(db, lease)).toBe(true);
        else if (mode === "deadline") authority.listing = entry => {
          clock.mockReturnValue(Date.now() + 26_000);
          return Response.json({ repos: [entry] });
        };
        else await storage.recordRepoFailure(db, scope, group, { error: "host down", retryInMs: 3_600_000 });
        for (let attempt = 0; attempt < 3; attempt++) {
          await pass().catch(() => {});
          const now = await state();
          // The pass itself is on record; the authority's repo is not.
          expect(now.authoritySyncedAt).toBe(mode === "backed off" ? undefined : before);
          expect(Date.parse(now.lastSyncedAt!)).toBeGreaterThan(Date.parse(before!));
        }
      } finally {
        clock.mockRestore();
        delete authority.listing;
        if (mode === "busy") await storage.releaseSyncLease(db, lease);
        if (mode === "backed off") await storage.clearRepoFailure(db, scope, group);
      }
      await pass();
      expect(Date.parse((await state()).authoritySyncedAt!)).toBeGreaterThan(Date.parse(before!));
    },
  );

  it("keeps independent authority progress when another writer is backed off", async () => {
    const { db, runtime, authority } = await setup();
    authority.spaceRev = "3kaaaaaaaaaaa";
    await runtime.authorizeSpace(member());
    const before = await runtime.getSpaceState(member());
    authority.writer = reader;
    await storage.recordRepoFailure(db, { spaceUri: groupSpace, generation: before.generation }, reader,
      { error: "unavailable", retryInMs: 60_000 });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect((await runtime.authorizeSpace({ ...member(), verifyWriters: true })).writersVerified).toBe(false);
    const after = await runtime.getSpaceState(member());
    expect(after.failedWriters).toEqual([reader]);
    expect(after.authoritySyncedAt! > before.authoritySyncedAt!).toBe(true);
  });

  it("counts a slow exchange against the personal lease", async () => {
    const { runtime, authority } = await setup({ accessLeaseMs: 120_000 });
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      authority.deciding = async () => { clock.mockReturnValue(start + 30_000); };
      const result = await runtime.authorizeSpace(member());
      expect(Date.parse(result.accessExpiresAt)).toBe(start + 120_000);
    } finally {
      clock.mockRestore();
    }
  });

  it("counts an authorization that found nothing new as the authority's repo synced", async () => {
    const { runtime, authority, requests } = await setup();
    authority.policy = GROUP_POLICY;
    authority.spaceRev = "3kaaaaaaaaaaa";
    await runtime.authorizeSpace(member());
    const before = (await runtime.getSpaceState(member())).authoritySyncedAt!;
    await new Promise(resolve => setTimeout(resolve, 5));
    requests.length = 0;
    await runtime.authorizeSpace(member());
    // The credential's revision is the one already processed: no pass runs.
    expect(requests.some(({ url }) => url.pathname.endsWith("listWriters"))).toBe(false);
    expect(Date.parse((await runtime.getSpaceState(member())).authoritySyncedAt!)).toBeGreaterThan(Date.parse(before));
  });

  it.each(["private", "missing", "ordinary"])(
    "requires the exact published policy in the authority commit (%s)",
    async (mode) => {
      const { runtime, authority, tick, snapshot, requests, db } =
        await setup();
      // getRecord still returns the earlier public edition. The STAR now
      // contains a newer private record and private (or absent) policy.
      authority.repoPolicy = mode === "missing" ? null : GROUP_POLICY;
      authority.records = { one: { $type: collection, name: "Private B" } };
      if (mode === "ordinary") await runtime.authorizeSpace(member());
      await runtime.follow(follow);
      await tick();
      expect(await snapshot()).toBeNull();
      expect(
        await db.prepare("SELECT rev FROM spaces_repo_state").first(),
      ).not.toBeNull();
      expect(
        requests.filter((r) => r.url.pathname.endsWith("getRepo")),
      ).toHaveLength(1);
      if (mode === "ordinary")
        expect((await runtime.getAccess(member())).read).toBe(true);
    },
  );

  it("matches only rows in the selected Space, generation, collection and writer", async () => {
    const { db, runtime, authority, projection } = await setup();
    authority.writer = reader;
    await runtime.authorizeSpace(member());
    const base = { space: groupSpace, collection, userDid: reader };
    const other = `${groupSpace}/${reader}/${collection}/one`;
    const { uri: foreign } = await seed(
      db,
      projection,
      `${groupSpace}2`,
      group,
    );
    const uris = [other, foreign, uri, other, `${uri}missing`];
    const filterIn = {
      field: "name",
      values: ["Public group", "Garden", "Garden"],
    };
    const rows = await runtime.getSpaceRecords({ ...base, uris });
    expect(rows.records.map((r) => r?.uri ?? null)).toEqual([
      other,
      null,
      uri,
      other,
      null,
    ]);
    expect(rows.records[2]).toEqual(
      (await runtime.getSpaceRecord({ ...base, uri })).record,
    );
    const search = { ...base, filterIn };
    expect((await runtime.listSpaceRecords(search)).records).toHaveLength(2);
    expect(
      (await runtime.listSpaceRecords({ ...search, did: group })).records,
    ).toEqual([rows.records[2]]);
    expect(
      (await runtime.getSpaceRecords({ ...base, uris: [] })).records,
    ).toEqual([]);
    expect(
      (
        await runtime.listSpaceRecords({
          ...base,
          filterIn: { field: "name", values: [] },
        })
      ).records,
    ).toEqual([]);
    const denied = { ...base, space: `${groupSpace}2` };
    await expect(
      runtime.getSpaceRecords({ ...denied, uris: [] }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    await expect(
      runtime.listSpaceRecords({ ...denied, filterIn }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    await db.batch(
      deleteIsolatedWriterStatements(
        db,
        projection,
        { kind: "isolated", key: spaceProjectionKey(groupSpace, 1) },
        reader,
      ),
    );
    expect(
      (await runtime.getSpaceRecords({ ...base, uris: [other] })).records,
    ).toEqual([null]);
    expect((await runtime.listSpaceRecords(search)).records).toEqual([
      rows.records[2],
    ]);
    await db.prepare("UPDATE spaces_watches SET generation = 2").run();
    await expect(
      runtime.getSpaceRecords({ ...base, uris }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    expect(
      (await runtime.getSpaceRecords({ ...base, userDid: group, uris: [uri] }))
        .records,
    ).toEqual([null]);
    expect(
      (await runtime.listSpaceRecords({ ...search, userDid: group })).records,
    ).toEqual([]);
  });

  it("rejects oversized batches, malformed values, invalid writers and unindexed fields", async () => {
    const { runtime } = await setup();
    await runtime.authorizeSpace(member());
    const base = { space: groupSpace, collection, userDid: reader };
    for (const values of [
      Array(81).fill(uri),
      [null],
      Array(2),
      ["x".repeat(8193)],
    ]) {
      await expect(
        runtime.getSpaceRecords({ ...base, uris: values }),
      ).rejects.toMatchObject({ code: "InvalidRequest" });
      await expect(
        runtime.listSpaceRecords({
          ...base,
          filterIn: { field: "name", values },
        }),
      ).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    for (const field of ["", "constructor", "picture", "name') OR 1=1 --"]) {
      await expect(
        runtime.listSpaceRecords({
          ...base,
          filterIn: { field, values: [uri] },
        }),
      ).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    const filterIn = { field: "name", values: ["Garden"] };
    for (const extra of [
      { did: "" },
      { limit: 201 },
      { search: "text" },
      { filters: { name: "Garden" } },
    ]) {
      await expect(
        runtime.listSpaceRecords({ ...base, filterIn, ...extra }),
      ).rejects.toMatchObject({ code: "InvalidRequest" });
    }
  });

  it.each(["exact", "filtered"])(
    "withholds a named %s batch when the lease expires during the final lookup",
    async (kind) => {
      const { db, runtime } = await setup();
      const grant = await runtime.authorizeSpace(member());
      const expiry = Date.parse(grant.accessExpiresAt);
      const clock = vi.spyOn(Date, "now").mockReturnValue(expiry - 1);
      const prepare = db.prepare.bind(db);
      let lookups = 0;
      const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (sql.includes("FROM spaces_access_leases") && ++lookups === 2) {
          // After binding the still-valid timestamp, before the await resumes.
          queueMicrotask(() => clock.mockReturnValue(expiry));
        }
        return prepare(sql);
      });
      try {
        const base = { space: groupSpace, collection, userDid: reader };
        const result = kind === "exact"
          ? runtime.getSpaceRecords({ ...base, uris: [uri] })
          : runtime.listSpaceRecords({
              ...base,
              filterIn: { field: "name", values: ["Garden"] },
            });
        await expect(result).rejects.toMatchObject({ code: "Forbidden" });
        expect(lookups).toBe(2);
      } finally {
        spy.mockRestore();
        clock.mockRestore();
      }
    },
  );

  it.each(["edition", "expiry", "generation", "revocation"] as const)(
    "withholds both batches on an in-flight %s change",
    async (race) => {
      for (const exact of [true, false]) {
        const { db, runtime } = await setup();
        const personal = race === "revocation" || race === "generation";
        await runtime.authorizeSpace(
          personal ? member() : { space: groupSpace, wait: true },
        );
        const base = {
          space: groupSpace,
          collection,
          userDid: personal ? reader : undefined,
        };
        const changes = {
          edition: "UPDATE spaces_direct_grants SET edition = 'replacement'",
          expiry: "UPDATE spaces_direct_grants SET expires_at = 0",
          generation: "UPDATE spaces_watches SET generation = 2",
          revocation: "DELETE FROM spaces_access_leases",
        };
        // node:sqlite executes run synchronously, between approval and row selection.
        const prepare = db.prepare.bind(db);
        let changed = false;
        vi.spyOn(db, "prepare").mockImplementation((sql) => {
          if (sql.includes("FROM isolated_records_event r")) {
            changed = true;
            void prepare(changes[race]).run();
          }
          return prepare(sql);
        });
        const result = exact
          ? runtime.getSpaceRecords({ ...base, uris: [uri] })
          : runtime.listSpaceRecords({
              ...base,
              filterIn: { field: "name", values: ["Garden"] },
            });
        await expect(result).rejects.toMatchObject({ code: "Forbidden" });
        expect(changed).toBe(true);
      }
    },
  );

  it("a direct anonymous grant cannot serve an authority checkpoint with a different policy", async () => {
    const { runtime, authority } = await setup();
    authority.repoPolicy = GROUP_POLICY;
    await runtime.authorizeSpace({ space: groupSpace, wait: true });
    expect((await runtime.getAccess({ space: groupSpace })).read).toBe(false);
    await expect(
      runtime.getSpaceRecord({ space: groupSpace, collection, uri }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("a scheduled refusal fences a direct anonymous authorization already in flight", async () => {
    const { runtime, authority, tick, snapshot, due } = await setup();
    await runtime.follow(follow);
    await tick();
    await due();
    authority.deciding = async () => {
      delete authority.deciding;
      authority.anonymous = false;
      await tick();
      authority.anonymous = true;
    };
    await expect(
      runtime.authorizeSpace({ space: groupSpace, wait: true }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    expect(await snapshot()).toBeNull();
    expect((await runtime.getAccess({ space: groupSpace })).read).toBe(false);
  });

  it.each(["private", "mismatch", "revoked"])(
    "a delegated policy decision fences both paths even on failed authorization (%s)",
    async (mode) => {
      const { runtime, authority, tick, snapshot, due } = await setup();
      await runtime.authorizeSpace({ space: groupSpace, wait: true });
      await runtime.follow(follow);
      await tick();
      expect(await snapshot()).not.toBeNull();
      await due();
      let answer: unknown;
      authority.deciding = async () => {
        delete authority.deciding;
        const previous = authority.policy;
        authority.policy =
          mode === "mismatch"
            ? { $type: "example.unsupported.policy" }
            : GROUP_POLICY;
        if (mode === "revoked")
          authority.deciding = async () => {
            await runtime.revokeAccess(member());
          };
        answer = await runtime.authorizeSpace(member()).catch((e) => e);
        authority.policy = previous;
      };
      await tick();
      if (mode === "private") expect(answer).toMatchObject({ generation: 1 });
      else
        expect(answer).toMatchObject({
          code: mode === "mismatch" ? "PolicyMismatch" : "Forbidden",
        });
      expect((await runtime.getAccess({ space: groupSpace })).read).toBe(false);
      expect(await snapshot()).toBeNull();
    },
  );

  it("a confirmed deletion before first connection fences a concurrent public connect", async () => {
    const { runtime, authority, tick, snapshot, db } = await setup();
    await runtime.follow(follow);
    authority.deciding = async () => {
      delete authority.deciding;
      authority.refuse = () =>
        Response.json({ error: "SpaceDeleted" }, { status: 400 });
      await runtime
        .authorizeSpace({ space: groupSpace })
        .catch(() => undefined);
      delete authority.refuse;
    };
    await tick();
    expect(await snapshot()).toBeNull();
    expect(await getSpaceWatch(db, groupSpace)).toBeNull();
    expect(
      await db.prepare("SELECT 1 FROM spaces_public_watches").first(),
    ).toBeNull();
  });

  it.each(["anonymous", "person"])(
    "only revocation of the current anonymous credential fences anonymous grants (%s)",
    async (mode) => {
      const { runtime, authority, tick, snapshot } = await setup();
      await runtime.authorizeSpace({ space: groupSpace, wait: true });
      if (mode === "person") await runtime.authorizeSpace(member());
      await runtime.follow(follow);
      await tick();
      expect(await snapshot()).not.toBeNull();
      authority.refuse = () =>
        Response.json({ error: "CredentialRevoked" }, { status: 403 });
      await runtime
        .syncSpace({ space: groupSpace, userDid: group, wait: true })
        .catch(() => undefined);
      expect(Boolean(await snapshot())).toBe(mode === "person");
      expect((await runtime.getAccess({ space: groupSpace })).read).toBe(
        mode === "person",
      );
    },
  );

  it.each(["SpaceDeleted", "CredentialRevoked", "RecordNotFound"])(
    "503 %s cannot withdraw access or purge mixed-sponsor data",
    async (code) => {
      const { runtime, authority, tick, snapshot, due, db } = await setup();
      await runtime.authorizeSpace(member());
      await runtime.authorizeSpace({ space: groupSpace, wait: true });
      await runtime.follow(follow);
      await tick();
      const edition = await snapshot();
      expect(edition).not.toBeNull();
      authority.refuse = () => Response.json({ error: code }, { status: 503 });
      await due();
      await tick();
      await expect(
        runtime.authorizeSpace({ space: groupSpace }),
      ).rejects.toMatchObject({ outcome: "unavailable" });
      await runtime
        .syncSpace({ space: groupSpace, userDid: reader, wait: true })
        .catch(() => undefined);
      expect(await snapshot()).toEqual(edition);
      expect((await runtime.getAccess(member())).read).toBe(true);
      expect((await runtime.getAccess({ space: groupSpace })).read).toBe(true);
      expect(
        await db.prepare("SELECT 1 FROM spaces_credentials").first(),
      ).not.toBeNull();
    },
  );

  it.each([400, 503])(
    "a deletion probe distinguishes anonymous refusal from outage (%i)",
    async (status) => {
      const { runtime, authority, tick, snapshot, db } = await setup();
      await runtime.authorizeSpace(member());
      await runtime.authorizeSpace({ space: groupSpace, wait: true });
      await runtime.follow(follow);
      await tick();
      expect(await snapshot()).not.toBeNull();
      authority.refuse = () =>
        Response.json({ error: "SpaceNotFound" }, { status });
      expect(await runtime.confirmSpaceDeleted({ space: groupSpace })).toEqual({
        deleted: false,
      });
      expect((await runtime.getAccess({ space: groupSpace })).read).toBe(
        status === 503,
      );
      expect(Boolean(await snapshot())).toBe(status === 503);
      expect((await runtime.getAccess(member())).read).toBe(true);
      expect((await getSpaceWatch(db, groupSpace))?.status).toBe("active");
    },
  );

  it.each(["unfollow", "reconfigure"])(
    "a late refusal outlives the scheduled attempt (%s)",
    async (action) => {
      const { runtime, authority, tick, snapshot, db } = await setup();
      await runtime.authorizeSpace(member());
      await runtime.authorizeSpace({ space: groupSpace, wait: true });
      await runtime.follow(follow);
      expect((await runtime.getAccess({ space: groupSpace })).read).toBe(true);
      authority.deciding = async () => {
        if (action === "unfollow")
          await runtime.unfollow({ space: groupSpace });
        else await runtime.follow({ ...follow, refreshMs: 120_000 });
        authority.anonymous = false;
      };
      await tick();
      expect((await runtime.getAccess({ space: groupSpace })).read).toBe(false);
      expect(await snapshot()).toBeNull();
      expect((await runtime.getAccess(member())).read).toBe(true);
      const desired = await db
        .prepare("SELECT failures FROM spaces_public_watches")
        .first();
      expect(desired).toEqual(action === "unfollow" ? null : { failures: 0 });
    },
  );

  it.each(["advancing", "repeated"])(
    "does not complete or prune at an empty page with a %s cursor",
    async (mode) => {
      const { runtime, authority, tick, snapshot, due, db } = await setup();
      authority.writer = reader;
      await runtime.follow(follow);
      await tick();
      expect(await snapshot()).not.toBeNull();
      await db.prepare("UPDATE spaces_public_watches SET checked_at = 1").run();
      const extra = await authorityRepo(
        groupSpace,
        authority.records!,
        null,
        reader,
      );
      const visited: Array<string | null> = [];
      authority.listing = (entry, cursor) => {
        visited.push(cursor);
        if (!cursor) return Response.json({ repos: [entry], cursor: "next" });
        if (cursor === "last") return Response.json({ repos: [extra.entry] });
        return Response.json({
          repos: [],
          cursor: mode === "advancing" ? "last" : "next",
        });
      };
      await due();
      await tick();
      expect(visited).toEqual(
        mode === "advancing" ? [null, "next", "last"] : [null, "next"],
      );
      expect(Boolean(await snapshot())).toBe(mode === "advancing");
      expect(
        (await db.prepare("SELECT 1 FROM spaces_repo_state").all()).results,
      ).toHaveLength(2);
    },
  );

  it.each([false, true])(
    "repairs orphan writers after an interrupted first pass, refollow=%s",
    async (refollow) => {
      const { runtime, authority, tick, snapshot, due, db } = await setup();
      authority.writer = reader;
      const extra = await authorityRepo(
        groupSpace,
        authority.records!,
        null,
        reader,
      );
      authority.listing = (entry, cursor) => {
        if (cursor) throw new TypeError("interrupted");
        return Response.json({ repos: [entry, extra.entry], cursor: "next" });
      };
      await runtime.follow(follow);
      await tick();
      expect(await snapshot()).toBeNull();
      const states = async () =>
        (await db.prepare("SELECT repo_did FROM spaces_repo_state").all())
          .results;
      expect(await states()).toHaveLength(2);
      expect(
        (await getSpaceWatch(db, groupSpace))?.lastReconciledAt,
      ).toBeNull();
      delete authority.listing;
      delete authority.writer;
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 73 * 3_600_000);
      try {
        if (refollow) {
          await runtime.unfollow({ space: groupSpace });
          await runtime.follow(follow);
        }
        await due();
        await tick();
        expect(await snapshot()).not.toBeNull();
        expect(await states()).toEqual([{ repo_did: group }]);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["public", "private"])(
    "unchecked member advances invalidate direct reads even with a live lease (%s)",
    async (mode) => {
      const { runtime, authority, requests } = await setup();
      authority.writer = reader;
      authority.records = {};
      authority.writerRecords = { one: { $type: collection, name: "Before" } };
      await runtime.authorizeSpace(member());
      await runtime.authorizeSpace({ space: groupSpace, wait: true });
      const record = {
        space: groupSpace,
        collection,
        uri: `${groupSpace}/${reader}/${collection}/one`,
      };
      expect((await runtime.getSpaceRecord(record)).record.value).toMatchObject(
        { name: "Before" },
      );
      if (mode === "private") {
        authority.anonymous = false;
        authority.policy = GROUP_POLICY;
      }
      authority.writerRecords = { one: { $type: collection, name: "After" } };
      authority.writerRev = "3kbbbbbbbbbbb";
      requests.length = 0;
      await runtime.syncSpace({
        space: groupSpace,
        userDid: reader,
        repo: reader,
        wait: true,
      });
      expect(
        requests.some(
          (r) => isPolicyRead(r.url) || r.url.pathname.endsWith("listWriters"),
        ),
      ).toBe(false);
      expect(
        (await runtime.getSpaceRecord({ ...record, userDid: reader })).record
          .value,
      ).toMatchObject({ name: "After" });
      expect((await runtime.getAccess({ space: groupSpace })).read).toBe(false);
      await expect(runtime.getSpaceRecord(record)).rejects.toMatchObject({
        code: "Forbidden",
      });
      await expect(
        runtime.listSpaceRecords({ space: groupSpace, collection }),
      ).rejects.toMatchObject({ code: "Forbidden" });
      if (mode === "public") {
        await runtime.authorizeSpace({ space: groupSpace, wait: true });
        expect(
          (await runtime.getSpaceRecord(record)).record.value,
        ).toMatchObject({ name: "After" });
      } else {
        await expect(
          runtime.authorizeSpace({ space: groupSpace, wait: true }),
        ).rejects.toMatchObject({ code: "Forbidden" });
        expect((await runtime.getAccess(member())).read).toBe(true);
      }
    },
  );

  it("does not bless a commit when the public policy changes during writer sync", async () => {
    const { runtime, authority } = await setup();
    authority.writer = reader;
    authority.writerRecords = { one: { $type: collection, name: "Private" } };
    let archives = 0;
    authority.archiving = async () => {
      if (++archives === 2) authority.policy = GROUP_POLICY;
    };
    await runtime.authorizeSpace({ space: groupSpace, wait: true });
    expect(archives).toBe(2);
    expect((await runtime.getAccess({ space: groupSpace })).read).toBe(false);
  });

  it("cannot approve a writer update racing the final direct policy check", async () => {
    const { runtime, authority } = await setup();
    authority.writer = reader;
    await runtime.authorizeSpace(member());
    let checks = 0;
    authority.policyRead = async () => {
      if (++checks !== 3) return;
      authority.writerRecords = { one: { $type: collection, name: "Racing" } };
      authority.writerRev = "3kbbbbbbbbbbb";
      await runtime.syncSpace({
        space: groupSpace,
        userDid: reader,
        repo: reader,
        wait: true,
      });
    };
    await runtime.authorizeSpace({ space: groupSpace, wait: true });
    expect(checks).toBe(3);
    expect((await runtime.getAccess({ space: groupSpace })).read).toBe(false);
    expect((await runtime.getAccess(member())).read).toBe(true);
  });

  function gate() {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { pending, release };
  }

  it("never extends an old direct edition during blocked and failed renewals at a newer space revision", async () => {
    const { runtime, authority, snapshot, tick } = await setup({
      accessLeaseMs: 120_000,
    });
    const space = groupSpace;
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const entered = gate(),
      blocked = gate();
    const unavailable = () =>
      Response.json({ error: "Unavailable" }, { status: 503 });
    const record = {
      space,
      collection,
      uri: `${space}/${reader}/${collection}/one`,
    };
    const assertClosed = async () => {
      expect(await runtime.getAccess({ space })).toEqual({ read: false });
      await expect(runtime.getSpaceRecord(record)).rejects.toMatchObject({
        code: "Forbidden",
      });
      await expect(
        runtime.listSpaceRecords({ space, collection }),
      ).rejects.toMatchObject({ code: "Forbidden" });
      await expect(
        runtime.getSpaceBlob({ ...record, cid: rawCid(picture) }),
      ).rejects.toMatchObject({ code: "Forbidden" });
    };
    try {
      authority.writer = reader;
      authority.spaceRev = "3kaaaaaaaaaaa";
      await runtime.authorizeSpace({ space, wait: true });
      const original = await runtime.getAccess({ space });
      expect(original).toEqual({
        read: true,
        expiresAt: new Date(start + 120_000).toISOString(),
      });
      clock.mockReturnValue(start + 60_000);
      await runtime.authorizeSpace(member());
      await runtime.follow(follow);
      await tick();
      const edition = await snapshot();
      expect(edition).not.toBeNull();
      delete authority.writer;
      authority.spaceRev = "3kbbbbbbbbbbb";
      authority.listing = async () => {
        entered.release();
        await blocked.pending;
        return unavailable();
      };
      const renewal = runtime.authorizeSpace({ space, wait: true });
      await entered.pending;
      expect(await runtime.getAccess({ space })).toEqual(original);
      clock.mockReturnValue(start + 120_000);
      await assertClosed();
      blocked.release();
      await expect(renewal).rejects.toMatchObject({ outcome: "unavailable" });
      authority.listing = unavailable;
      for (const elapsed of [121_000, 131_000]) {
        clock.mockReturnValue(start + elapsed);
        await expect(
          runtime.authorizeSpace({ space, wait: true }),
        ).rejects.toMatchObject({ outcome: "unavailable" });
        await assertClosed();
      }
      expect(await snapshot()).toEqual(edition);
      expect((await runtime.getAccess(member())).read).toBe(true);
      authority.listing = (entry) =>
        Response.json({
          repos: [
            entry,
            {
              $type: "com.atproto.space.defs#repoRemoved",
              repo: reader,
              spaceRev: authority.spaceRev,
            },
          ],
        });
      const retry = await runtime.authorizeSpace({ space, wait: true });
      expect(await runtime.getAccess({ space })).toEqual({
        read: true,
        expiresAt: retry.accessExpiresAt,
      });
      await expect(runtime.getSpaceRecord(record)).rejects.toMatchObject({
        code: "RecordNotFound",
      });
      expect(
        (await runtime.listSpaceRecords({ space, collection })).records,
      ).toHaveLength(1);
    } finally {
      blocked.release();
      clock.mockRestore();
    }
  });

  it.each(["older-first", "newer-first", "newer-fails"])(
    "keeps competing direct approvals and their expiries separate (%s)",
    async (order) => {
      const { runtime, authority } = await setup({ accessLeaseMs: 120_000 });
      const space = groupSpace;
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const first = gate(),
        second = gate(),
        entered = gate(),
        both = gate();
      let count = 0;
      authority.listing = async (entry) => {
        if (++count === 1) {
          entered.release();
          await first.pending;
        } else {
          both.release();
          await second.pending;
          if (order === "newer-fails")
            return Response.json({ error: "Unavailable" }, { status: 503 });
        }
        return Response.json({ repos: [entry] });
      };
      try {
        // Prepopulate verified checkpoints so neither pass has to mutate the
        // writer set; only the authorization-attempt fence can distinguish them.
        const listing = authority.listing;
        delete authority.listing;
        await runtime.authorizeSpace(member());
        authority.listing = listing;
        const older = runtime.authorizeSpace({ space, wait: true });
        await entered.pending;
        clock.mockReturnValue(start + 10_000);
        const newer = runtime.authorizeSpace({ space, wait: true });
        await both.pending;
        if (order === "older-first") {
          first.release();
          await older;
          expect(await runtime.getAccess({ space })).toEqual({ read: false });
        }
        second.release();
        if (order === "newer-fails")
          await expect(newer).rejects.toMatchObject({ outcome: "unavailable" });
        else await newer;
        first.release();
        await older;
        const expected =
          order === "newer-fails"
            ? { read: false }
            : {
                read: true,
                expiresAt: new Date(start + 130_000).toISOString(),
              };
        expect(await runtime.getAccess({ space })).toEqual(expected);
        clock.mockReturnValue(start + 125_000);
        expect(await runtime.getAccess({ space })).toEqual(expected);
        clock.mockReturnValue(start + 130_000);
        expect(await runtime.getAccess({ space })).toEqual({ read: false });
      } finally {
        first.release();
        second.release();
        clock.mockRestore();
      }
    },
  );

  it("ignores legacy approval rows and publishes a wait:false renewal only after its own successful check", async () => {
    const { runtime, authority, db, env, restart } = await setup();
    const space = groupSpace;
    await runtime.authorizeSpace({ space, wait: true });
    await db.batch([
      db
        .prepare("UPDATE spaces_watches SET public_until = ?")
        .bind(Date.now() + 300_000),
      db.prepare("UPDATE spaces_anonymous SET direct_cid = policy_cid"),
      db.prepare("UPDATE spaces_writer_clock SET approved_epoch = 0"),
      db.prepare("DROP TABLE spaces_direct_grants"),
    ]);
    const tasks: Promise<unknown>[] = [];
    const upgraded = restart().integrated(env, {
      waitUntil(task: Promise<unknown>) {
        tasks.push(task);
      },
    } as ExecutionContext);
    expect(await upgraded.getAccess({ space })).toEqual({ read: false });
    const blocked = gate(),
      entered = gate();
    authority.listing = async (entry) => {
      entered.release();
      await blocked.pending;
      return Response.json({ repos: [entry] });
    };
    const pending = await upgraded.authorizeSpace({ space, wait: false });
    await entered.pending;
    expect(await upgraded.getAccess({ space })).toEqual({ read: false });
    blocked.release();
    await Promise.all(tasks);
    expect(await upgraded.getAccess({ space })).toEqual({
      read: true,
      expiresAt: pending.accessExpiresAt,
    });
  });

  it("upgrades an unchanged ordinary projection with an unprojected policy-only authority and a member", async () => {
    const { runtime, authority, requests, restart, env, db } = await setup();
    authority.spaceRev = "3kaaaaaaaaaaa";
    authority.records = {};
    authority.writer = reader;
    authority.writerRecords = { one: { $type: collection, name: "Member" } };
    await runtime.authorizeSpace(member());
    // Keep real projected rows, active partitions, encrypted credential,
    // ordinary checkpoints and an unexpired lease; remove new evidence tables.
    await db.batch([
      db
        .prepare("UPDATE spaces_watches SET public_until = ?")
        .bind(Date.now() + 300_000),
      db.prepare("DROP TABLE spaces_anonymous"),
      db.prepare("DROP TABLE spaces_writer_clock"),
      db.prepare("DROP TABLE spaces_public_watches"),
    ]);
    const upgraded = restart().integrated(env, {} as ExecutionContext);
    expect((await upgraded.getAccess({ space: groupSpace })).read).toBe(false);
    expect((await upgraded.getAccess(member())).read).toBe(true);
    expect(await getSpaceWatch(db, groupSpace)).toMatchObject({
      spaceRev: authority.spaceRev,
    });
    requests.length = 0;
    await upgraded.authorizeSpace({ space: groupSpace, wait: true });
    expect(
      requests
        .filter((r) => r.url.pathname.endsWith("getRepo"))
        .map((r) => r.url.searchParams.get("repo")),
    ).toEqual([group]);
    const uri = `${groupSpace}/${reader}/${collection}/one`;
    expect(
      (await upgraded.getSpaceRecord({ space: groupSpace, collection, uri }))
        .record.value,
    ).toMatchObject({ name: "Member" });
    expect(
      (await upgraded.listSpaceRecords({ space: groupSpace, collection }))
        .records,
    ).toMatchObject([{ uri, value: { name: "Member" } }]);
  });

  it.each(["malformed", "repeated", "interrupted", "complete"])(
    "handles writer pagination and invalidates incomplete editions (%s)",
    async (mode) => {
      const { runtime, authority, tick, snapshot, due } = await setup();
      await runtime.follow(follow);
      await tick();
      expect(await snapshot()).not.toBeNull();
      authority.listing = (entry, cursor) => {
        if (mode === "malformed")
          return Response.json({
            repos: [{ ...entry, repoRev: "3kbbbbbbbbbbb" }, {}],
          });
        if (cursor && mode === "interrupted")
          throw new TypeError("network reset");
        if (cursor && mode === "complete") return Response.json({ repos: [] });
        return Response.json({ repos: [entry], cursor: "next" });
      };
      await due();
      await tick();
      expect(Boolean(await snapshot())).toBe(mode === "complete");
    },
  );

  it("repairs a public-only writer set after GC without advancing ordinary reconciliation", async () => {
    const { runtime, authority, tick, snapshot, due, db } = await setup();
    authority.writer = reader;
    await runtime.follow(follow);
    await tick();
    expect(await snapshot()).not.toBeNull();
    const states = () =>
      db.prepare("SELECT repo_did FROM spaces_repo_state").all();
    expect((await states()).results).toHaveLength(2);
    delete authority.writer;
    await db.prepare("UPDATE spaces_public_watches SET checked_at = 1").run();
    await due();
    await tick();
    expect(await snapshot()).not.toBeNull();
    expect((await states()).results).toHaveLength(1);
    expect(await getSpaceWatch(db, groupSpace)).toMatchObject({
      lastReconciledAt: null,
      spaceRev: null,
    });
  });

  it.each(["paused", "idle", "active"] as const)(
    "an incomplete public pass cannot resume or pause a %s sponsor",
    async (status) => {
      const { runtime, authority, tick, snapshot, db } = await setup();
      await runtime.authorizeSpace(member());
      await updateWatch(db, groupSpace, {
        status,
        nextReconcileAt: Date.now() + 600_000,
      });
      authority.listing = () => Response.json({ repos: [{}] });
      await runtime.follow(follow);
      await tick();
      expect(await snapshot()).toBeNull();
      expect((await getSpaceWatch(db, groupSpace))?.status).toBe(status);
      expect((await runtime.getAccess(member())).read).toBe(
        status !== "paused",
      );
    },
  );

  it("rejects unknown scheduled modes rather than falling back to mixed", async () => {
    await expect(setup({ scheduledReconcileMode: "public" })).rejects.toThrow(
      "scheduledReconcileMode",
    );
  });

  it("skips the entire ordinary backlog on overlapping public-only ticks, not on queue delivery", async () => {
    const renewCredential = vi.fn(async () => null);
    const privateSpaces = [eventSpace, `${eventSpace}2`, `${eventSpace}3`];
    const { runtime, db, requests, worker, env, tick, snapshot, authority } = await setup(
      { scheduledReconcileMode: "public-only", scheduledReconcileLimit: 1, renewCredential },
      Object.fromEntries(privateSpaces.map((space) => [space, { policy: MEMBERSPACE }])),
    );
    for (const [i, space] of privateSpaces.entries()) {
      await runtime.authorizeSpace({
        ...member(), space, delegation: delegationFor(reader, space),
      });
      await updateWatch(db, space, {
        status: (["active", "paused", "idle"] as const)[i], nextReconcileAt: 1,
      });
    }
    // A public writer arrives after the ordinary sponsor's last pass.
    const records = authority.records;
    delete authority.records;
    await runtime.authorizeSpace(member());
    authority.records = records;
    await updateWatch(db, groupSpace, { nextReconcileAt: 1 });
    const backlog = () => Promise.all(privateSpaces.map((space) => getSpaceWatch(db, space)));
    const before = await backlog();
    await runtime.follow(follow);
    renewCredential.mockClear();
    requests.length = 0;
    const list = vi.spyOn(storage, "listDueWatches");
    const claim = vi.spyOn(storage, "acquireSyncLease");
    try {
      await Promise.all([tick(), tick()]);
      await tick(); // Nothing public due: do not fill spare capacity.
      expect(await snapshot()).not.toBeNull();
      expect(list).not.toHaveBeenCalled();
      expect(claim).toHaveBeenCalled();
      expect(claim.mock.calls.every(([, job]) => job.spaceUri === groupSpace)).toBe(true);
      expect(renewCredential).not.toHaveBeenCalled();
      expect(requests.every(({ url }) => url.origin === GROUP_HOST)).toBe(true);
      expect(requests.filter(({ url }) => url.pathname.endsWith("authorizeSpaceSync"))).toHaveLength(1);
      expect(await backlog()).toEqual(before);
      expect((await getSpaceWatch(db, groupSpace))?.nextReconcileAt).toBe(1);
    } finally {
      list.mockRestore();
      claim.mockRestore();
    }
    const ack = vi.fn();
    await worker.queue!({
      messages: [{ body: { kind: "reconcile", space: eventSpace }, ack, retry: vi.fn() }],
    } as never, env, {} as ExecutionContext);
    expect(ack).toHaveBeenCalledOnce();
    expect((await getSpaceWatch(db, eventSpace))!.nextReconcileAt).toBeGreaterThan(1);
  });

  it("shares a limit-one run with ordinary work, claims once and recovers from a lost worker", async () => {
    const { runtime, requests, tick, snapshot, db } = await setup({
      scheduledReconcileLimit: 1,
    });
    await runtime.authorizeSpace(member());
    await updateWatch(db, groupSpace, { nextReconcileAt: 1 });
    await runtime.follow(follow);
    await tick();
    expect(await snapshot()).toBeNull();
    expect(
      (await getSpaceWatch(db, groupSpace))!.nextReconcileAt,
    ).toBeGreaterThan(1);
    const [job] = await duePublic(db, Date.now(), 1);
    const claims = await Promise.all([
      claimPublic(db, job),
      claimPublic(db, job),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await tick();
    expect(await snapshot()).toBeNull();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 91_000);
    try {
      await Promise.all([tick(), tick()]);
      expect(await snapshot()).not.toBeNull();
      expect(
        requests.filter(
          (r) => !r.delegation && r.url.pathname.endsWith("authorizeSpaceSync"),
        ),
      ).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["mixed", "public-only"])("%s: backs off failures, renews anonymously across restarts and respects expiry", async (scheduledReconcileMode) => {
    const { runtime, snapshot, tick, authority, requests, db, due } =
      await setup({ scheduledReconcileMode });
    await runtime.follow(follow);
    await runtime.follow(follow);
    expect(await snapshot()).toBeNull();
    expect(requests).toHaveLength(0);
    authority.outage = "authorize";
    await tick();
    expect(await getSpaceWatch(db, groupSpace)).toBeNull();
    const failed = requests.length;
    delete authority.outage;
    await runtime.follow(follow);
    await tick();
    expect(requests).toHaveLength(failed);
    await due();
    await tick();
    const count = requests.length;
    const result = await snapshot();
    expect(result).toMatchObject({
      generation: 1,
      records: [{ uri, value: { name: "Garden" } }, null],
    });
    expect(requests).toHaveLength(count);
    expect(await runtime.getAccess({ space: groupSpace })).toMatchObject({
      read: false,
    });
    expect(
      await db.prepare("SELECT * FROM spaces_credentials").first(),
    ).toBeNull();
    const clock = vi.spyOn(Date, "now");
    try {
      const now = Date.now();
      clock.mockReturnValue(now + 301_000);
      await tick();
      const renewed = await snapshot();
      expect(Date.parse(renewed!.expiresAt)).toBeGreaterThan(
        Date.parse(result!.expiresAt),
      );
      expect(requests.every((r) => !r.delegation)).toBe(true);
      authority.outage = "policy";
      clock.mockReturnValue(now + 602_000);
      await tick();
      // A missed renewal no longer extends a public edition past five minutes.
      expect(await snapshot()).toBeNull();
      clock.mockReturnValue(Date.parse(renewed!.expiresAt));
      expect(await snapshot()).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("requires the authority checkpoint and rejects private policies and out-of-scope requests", async () => {
    const { runtime, snapshot, tick, authority, due } = await setup();
    await runtime.follow(follow);
    const records = authority.records;
    delete authority.records;
    await tick();
    expect(await snapshot()).toBeNull();
    authority.records = records;
    await due();
    await tick();
    expect(await snapshot()).not.toBeNull();
    await expect(
      runtime.getPublicSnapshot({
        ...read,
        uris: [`${groupSpace}/${reader}/${collection}/one`],
      }),
    ).rejects.toMatchObject({ code: "InvalidRequest" });
    await expect(
      runtime.getPublicSnapshot({
        ...read,
        uris: [uri.replace(groupSpace, eventSpace)],
      }),
    ).rejects.toMatchObject({ code: "InvalidRequest" });
    authority.policy = GROUP_POLICY;
    await due();
    await tick();
    expect(await snapshot()).toBeNull();
  });

  it("fails closed on partial refresh and stale authority checkpoints", async () => {
    const { runtime, snapshot, tick, authority, due, db } = await setup();
    await runtime.follow(follow);
    await tick();
    expect(await snapshot()).not.toBeNull();
    delete authority.records;
    await due();
    await tick();
    expect(await snapshot()).toBeNull();
    // Missing from the listing is not deletion. Restore and verify again.
    authority.records = { one: { $type: collection, name: "Garden" } };
    await due();
    await tick();
    expect(await snapshot()).not.toBeNull();
    await db
      .prepare("UPDATE spaces_repo_state SET rev = '3kbbbbbbbbbbb'")
      .run();
    expect(await snapshot()).toBeNull();
  });

  it("checks expiry again after reading records and honors the shorter lease", async () => {
    const { runtime, snapshot, tick } = await setup({ accessLeaseMs: 120_000 });
    await runtime.follow(follow);
    await tick();
    const result = await snapshot();
    const expiry = Date.parse(result!.expiresAt);
    expect(expiry - Date.parse(result!.checkedAt)).toBe(120_000);
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(expiry - 1)
      .mockReturnValue(expiry);
    try {
      expect(await runtime.getPublicSnapshot(read)).toBeNull();
      expect(clock.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("honors a Space type's own lease over the application's", async () => {
    const { runtime, snapshot, tick } = await setup({
      accessLeaseMs: 300_000,
      spaceTypes: { [type]: { ...eventsAndGroups(), accessLeaseMs: 120_000 } },
    });
    await runtime.follow(follow);
    await tick();
    const result = await snapshot();
    expect(Date.parse(result!.expiresAt) - Date.parse(result!.checkedAt)).toBe(120_000);
  });

  it("does not revive a first attempt after unfollow and immediate refollow", async () => {
    const { runtime, snapshot, tick, authority, db } = await setup();
    await runtime.follow(follow);
    authority.deciding = async () => {
      delete authority.deciding;
      await runtime.unfollow({ space: groupSpace });
      await runtime.follow(follow);
    };
    await tick();
    expect(await snapshot()).toBeNull();
    expect(await getSpaceWatch(db, groupSpace)).toBeNull();
    await tick();
    expect(await snapshot()).not.toBeNull();
  });

  it("fences an in-flight writer checkpoint and retry state after unfollow", async () => {
    const { runtime, snapshot, tick, authority, db } = await setup();
    await runtime.follow(follow);
    authority.archiving = async () => runtime.unfollow({ space: groupSpace });
    await tick();
    expect(await snapshot()).toBeNull();
    expect(
      await db.prepare("SELECT * FROM spaces_repo_state").first(),
    ).toBeNull();
    expect(
      await db.prepare("SELECT * FROM spaces_repo_failures").first(),
    ).toBeNull();
    delete authority.archiving;
    await runtime.follow(follow);
    await tick();
    expect(await snapshot()).not.toBeNull();
  });

  it.each(["unfollow", "denial", "delete"])(
    "fences late renewal after %s",
    async (action) => {
      const { runtime, snapshot, tick, authority, due, db, requests } =
        await setup();
      await runtime.follow(follow);
      await tick();
      expect(await snapshot()).not.toBeNull();
      await due();
      authority.deciding = async () => {
        delete authority.deciding;
        if (action === "unfollow")
          await runtime.unfollow({ space: groupSpace });
        if (action === "delete")
          await hideDeletedSpace(db, (await getSpaceWatch(db, groupSpace))!);
        if (action === "denial") {
          authority.anonymous = false;
          await expect(
            runtime.authorizeSpace({ space: groupSpace }),
          ).rejects.toMatchObject({ code: "Forbidden" });
          authority.anonymous = true;
        }
      };
      await tick();
      expect(await snapshot()).toBeNull();
      const count = requests.length;
      await tick();
      expect(requests).toHaveLength(count);
    },
  );

  it.each(["mixed", "public-only"])("%s: limits public jobs and backs off refusals without blocking other watches", async (scheduledReconcileMode) => {
    const { runtime, tick, requests, authority, snapshot, due } = await setup({
      scheduledReconcileMode,
      scheduledReconcileLimit: 1,
    });
    await runtime.follow({ ...follow, space: eventSpace });
    await runtime.follow(follow);
    await tick();
    expect(
      requests.filter((r) => r.url.pathname.endsWith("authorizeSpaceSync")),
    ).toHaveLength(1);
    await tick();
    expect(await snapshot()).not.toBeNull();
    authority.anonymous = false;
    await due();
    await tick();
    await tick();
    expect(await snapshot()).toBeNull();
  });
});

describe("reads of a public Space without a person", () => {
  const publicGroup = { ...GROUP_POLICY, publicRead: true };

  it("syncs and serves records and blobs of a public group with no person", async () => {
    const cid = rawCid(picture);
    const { db, runtime, requests } = await fixture(
      { [type]: eventsAndGroups() },
      { [groupSpace]: { policy: publicGroup, anonymous: true, records: {
        one: { $type: collection, name: "Public group", picture: { $type: "blob", ref: { $link: cid }, mimeType: "image/png", size: picture.byteLength } },
      } } },
    );
    const granted = await runtime.authorizeSpace({ space: groupSpace, wait: true });
    expect(Date.parse(granted.accessExpiresAt)).toBeGreaterThan(Date.now());
    // No delegation was sent.
    expect(
      requests.filter(({ url }) => url.pathname.endsWith("authorizeSpaceSync")),
    ).toEqual([expect.objectContaining({ delegation: undefined })]);
    expect(await getSpaceWatch(db, groupSpace)).toMatchObject({
      policy: "authority",
      publicRead: true,
    });
    const uri = `${groupSpace}/${group}/${collection}/one`;
    expect(await runtime.getAccess({ space: groupSpace })).toMatchObject({
      read: true,
    });
    const { record } = await runtime.getSpaceRecord<{ value: { name: string } }>({
      space: groupSpace,
      collection,
      uri,
    });
    expect(record.value.name).toBe("Public group");
    expect(
      (await runtime.listSpaceRecords({ space: groupSpace, collection })).records,
    ).toHaveLength(1);
    const blob = await runtime.getSpaceBlob({ space: groupSpace, uri, cid });
    expect(blob.mimeType).toBe("image/png");
    // A person without a grant is not let in by the public grant.
    await expect(
      runtime.listSpaceRecords({ userDid: reader, space: groupSpace, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("works for a public memberspace too, and not for a managed one", async () => {
    const { runtime } = await fixture(
      {
        [type]: {
          collections: [collection],
          policy: [
            { $type: "com.atproto.memberspace.policy", publicRead: true },
            { $type: "com.atproto.managedspace.policy", managingApp: audience },
          ],
        },
      },
      {
        [eventSpace]: {
          policy: { ...MEMBERSPACE, publicRead: true },
          anonymous: true,
        },
        [`${eventSpace}m`]: {
          policy: {
            $type: "com.atproto.managedspace.policy",
            managingApp: audience,
            publishPolicy: true,
          },
          anonymous: true,
        },
      },
      { authorization: { authorize: () => true } },
    );
    await expect(
      runtime.authorizeSpace({ space: eventSpace, wait: true }),
    ).resolves.toMatchObject({ space: eventSpace });
    await expect(
      runtime.authorizeSpace({ space: `${eventSpace}m` }),
    ).rejects.toMatchObject({ code: "Forbidden", status: 403 });
    // Even where the app's own authorizer would say yes to anyone.
    await runtime.authorizeSpace({
      userDid: reader,
      space: `${eventSpace}m`,
      delegation: delegationFor(reader, `${eventSpace}m`),
    });
    expect((await runtime.getAccess({ space: `${eventSpace}m` })).read).toBe(false);
    await expect(
      runtime.listSpaceRecords({ space: `${eventSpace}m`, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("refuses a Space that is not public with one answer, and changes nothing", async () => {
    const { db, runtime } = await fixture(
      { [type]: eventsAndGroups() },
      {
        // The host would not issue a credential without a delegation.
        [eventSpace]: { policy: MEMBERSPACE },
        // A host that issues one anyway, but the policy is not public.
        [groupSpace]: { policy: GROUP_POLICY, anonymous: true },
      },
    );
    // A Space this service syncs for a person, not public.
    await runtime.authorizeSpace({
      userDid: reader,
      space: eventSpace,
      delegation: delegationFor(reader, eventSpace),
      wait: true,
    });
    const before = await getSpaceWatch(db, eventSpace);
    const answers = [];
    for (const space of [
      eventSpace,
      groupSpace,
      `at:space/${host}/${type}/nothing-here`,
    ]) {
      answers.push(
        await runtime.authorizeSpace({ space }).then(
          () => null,
          (error: { code: string; status: number; message: string }) => [
            error.code,
            error.status,
            error.message,
          ],
        ),
      );
    }
    expect(answers).toEqual([
      ["Forbidden", 403, "Space access denied"],
      ["Forbidden", 403, "Space access denied"],
      ["Forbidden", 403, "Space access denied"],
    ]);
    // Nothing paused, nothing new connected, no public grant.
    expect(await getSpaceWatch(db, eventSpace)).toEqual(before);
    expect(await getSpaceWatch(db, groupSpace)).toBeNull();
    expect((await runtime.getAccess({ space: eventSpace })).read).toBe(false);
    await expect(
      runtime.listSpaceRecords({ space: eventSpace, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    // The person's grant still stands.
    expect(
      (await runtime.getAccess({ userDid: reader, space: eventSpace })).read,
    ).toBe(true);
  });

  it("stops reading without a person when the Space stops being public", async () => {
    const authorities: Record<string, Authority> = {
      [groupSpace]: { policy: { ...GROUP_POLICY, publicRead: true }, anonymous: true, records: {} },
    };
    const { runtime } = await fixture({ [type]: eventsAndGroups() }, authorities);
    await runtime.authorizeSpace({ space: groupSpace, wait: true });
    expect((await runtime.getAccess({ space: groupSpace })).read).toBe(true);
    // The group turns private: the next pass reads the policy again.
    authorities[groupSpace].policy = GROUP_POLICY;
    await runtime.syncSpace({ userDid: group, space: groupSpace, wait: true });
    expect((await runtime.getAccess({ space: groupSpace })).read).toBe(false);
    // And the host refuses an anonymous credential from now on.
    authorities[groupSpace].anonymous = false;
    await expect(
      runtime.authorizeSpace({ space: groupSpace }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });
});

describe("revocation and authorization in flight", () => {
  it("does not let an authorization that started before a revocation save a grant", async () => {
    const authorities: Record<string, Authority> = {
      [eventSpace]: { policy: MEMBERSPACE },
    };
    const { db, runtime } = await fixture({ [type]: memberspaceOnly }, authorities);
    await runtime.authorizeSpace({
      userDid: reader,
      space: eventSpace,
      delegation: delegationFor(reader, eventSpace),
      wait: true,
    });
    // The app removes the reader while a second authorization of theirs is
    // waiting for the authority, which still lets them in.
    authorities[eventSpace].deciding = () =>
      runtime.revokeAccess({ userDid: reader, space: eventSpace });
    await expect(
      runtime.authorizeSpace({
        userDid: reader,
        space: eventSpace,
        delegation: delegationFor(reader, eventSpace),
      }),
    ).rejects.toMatchObject({ code: "Forbidden", outcome: "refused" });
    expect(
      await hasAccessLease(db, { userDid: reader, spaceUri: eventSpace, generation: 1 }),
    ).toBe(false);
    expect((await runtime.getAccess({ userDid: reader, space: eventSpace })).read).toBe(
      false,
    );
    // An authorization that starts after the revocation is the authority's
    // to decide again.
    authorities[eventSpace].deciding = undefined;
    await runtime.authorizeSpace({
      userDid: reader,
      space: eventSpace,
      delegation: delegationFor(reader, eventSpace),
    });
    expect((await runtime.getAccess({ userDid: reader, space: eventSpace })).read).toBe(
      true,
    );
  });

  it("revokes only that person and that Space", async () => {
    const other = "did:plc:cccccccccccccccccccccccc";
    const { db, runtime } = await fixture(
      { [type]: memberspaceOnly },
      { [eventSpace]: { policy: MEMBERSPACE } },
    );
    for (const userDid of [reader, other])
      await runtime.authorizeSpace({
        userDid,
        space: eventSpace,
        delegation: delegationFor(userDid, eventSpace),
      });
    await runtime.revokeAccess({ userDid: reader, space: eventSpace });
    expect(
      await saveAccessLease(db, {
        userDid: other,
        spaceUri: eventSpace,
        generation: 1,
        expiresAt: Date.now() + 60_000,
        revocationsSeen: 0,
      }),
    ).toBe(true);
    expect((await runtime.getAccess({ userDid: other, space: eventSpace })).read).toBe(
      true,
    );
  });
});

describe("a Space nobody renewed", () => {
  async function quiet() {
    const authorities: Record<string, Authority> = {
      [eventSpace]: { policy: MEMBERSPACE },
    };
    const setup = await fixture({ [type]: memberspaceOnly }, authorities);
    await setup.runtime.authorizeSpace({
      userDid: reader,
      space: eventSpace,
      delegation: delegationFor(reader, eventSpace),
      wait: true,
    });
    await seed(setup.db, setup.projection, eventSpace, host);
    // The credential runs out and no renewCredential is configured.
    await setup.db
      .prepare(`UPDATE spaces_credentials SET expires_at = ?`)
      .bind(Date.now() - 1)
      .run();
    await expect(
      setup.runtime.syncSpace({ userDid: host, space: eventSpace, wait: true }),
    ).rejects.toMatchObject({ code: "CredentialMissing", outcome: "reauthorize" });
    return { ...setup, authorities };
  }

  it("goes idle, not paused, and keeps serving people with a live grant", async () => {
    const { db, runtime } = await quiet();
    expect(await getSpaceWatch(db, eventSpace)).toMatchObject({ status: "idle" });
    expect(
      (await runtime.listSpaceRecords({ userDid: reader, space: eventSpace, collection }))
        .records,
    ).toHaveLength(1);
    expect((await runtime.getAccess({ userDid: reader, space: eventSpace })).read).toBe(
      true,
    );
    expect((await runtime.listSpaces({ userDid: reader })).spaces).toEqual([
      { uri: eventSpace, authorityDid: host, type, read: true, status: "idle" },
    ]);
  });

  it("stays listed after the grant lapses, and the next authorization resumes it", async () => {
    const { db, runtime, requests } = await quiet();
    await db
      .prepare(`UPDATE spaces_access_leases SET expires_at = ?`)
      .bind(Date.now() - 1)
      .run();
    expect((await runtime.listSpaces({ userDid: reader })).spaces).toEqual([]);
    expect(
      (await runtime.listSpaces({ userDid: reader, includeLapsed: true })).spaces,
    ).toEqual([
      { uri: eventSpace, authorityDid: host, type, read: false, status: "idle" },
    ]);
    // A lapsed grant is no access.
    await expect(
      runtime.listSpaceRecords({ userDid: reader, space: eventSpace, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    requests.length = 0;
    await runtime.authorizeSpace({
      userDid: reader,
      space: eventSpace,
      delegation: delegationFor(reader, eventSpace),
      wait: true,
    });
    // No rediscovery: the same generation, its data kept.
    expect(await getSpaceWatch(db, eventSpace)).toMatchObject({
      status: "active",
      generation: 1,
    });
    expect(
      (await runtime.listSpaceRecords({ userDid: reader, space: eventSpace, collection }))
        .records,
    ).toHaveLength(1);
  });

  it("lists a paused Space only with includeLapsed, as not readable", async () => {
    const { db, runtime } = await quiet();
    await db.prepare(`UPDATE spaces_watches SET status = 'paused'`).run();
    expect((await runtime.listSpaces({ userDid: reader })).spaces).toEqual([]);
    expect(
      (await runtime.listSpaces({ userDid: reader, includeLapsed: true })).spaces,
    ).toEqual([
      { uri: eventSpace, authorityDid: host, type, read: false, status: "paused" },
    ]);
    await expect(
      runtime.listSpaceRecords({ userDid: reader, space: eventSpace, collection }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });
});

describe("every runtime error says what to do", () => {
  it("reports a connection failure as unavailable, with no upstream message", async () => {
    const { runtime } = await fixture(
      { [type]: eventsAndGroups() },
      {
        [eventSpace]: { policy: MEMBERSPACE, outage: "authorize" },
        [groupSpace]: {
          policy: { ...GROUP_POLICY, publicRead: true },
          anonymous: true,
          outage: "authorize",
        },
      },
    );
    for (const input of [
      { userDid: reader, space: eventSpace, delegation: delegationFor(reader, eventSpace) },
      { space: groupSpace },
    ]) {
      const error = await runtime.authorizeSpace(input).catch((cause: unknown) => cause);
      expect(error).toMatchObject({
        name: "SpacesRuntimeError",
        code: "Unavailable",
        status: 503,
        outcome: "unavailable",
      });
      expect((error as Error).message).not.toContain("reset");
    }
  });

  it("reports a policy read that times out on a public Space as an outage, not as closed", async () => {
    const { db, runtime } = await fixture(
      { [type]: eventsAndGroups() },
      {
        [groupSpace]: {
          policy: { ...GROUP_POLICY, publicRead: true },
          anonymous: true,
          outage: "policy",
        },
      },
    );
    await expect(runtime.authorizeSpace({ space: groupSpace })).rejects.toMatchObject({
      code: "Unavailable",
      outcome: "unavailable",
    });
    expect(await getSpaceWatch(db, groupSpace)).toBeNull();
  });

  it("gives answers about the request their own outcome", async () => {
    const { runtime, db } = await fixture(
      { [type]: memberspaceOnly },
      { [eventSpace]: { policy: MEMBERSPACE } },
    );
    await runtime.authorizeSpace({
      userDid: reader,
      space: eventSpace,
      delegation: delegationFor(reader, eventSpace),
      wait: true,
    });
    const outcomes = async (work: () => Promise<unknown>) =>
      work().then(
        () => null,
        (error: { name: string; code: string; outcome: string }) => [
          error.name,
          error.code,
          error.outcome,
        ],
      );
    expect(
      await outcomes(() =>
        runtime.getSpaceRecord({
          userDid: reader,
          space: eventSpace,
          collection,
          uri: `${eventSpace}/${host}/${collection}/missing`,
        }),
      ),
    ).toEqual(["SpacesRuntimeError", "RecordNotFound", "request"]);
    expect(
      await outcomes(() =>
        runtime.authorizeSpace({
          userDid: reader,
          space: `at:space/${host}/other.type.name/x`,
          delegation: delegationFor(reader, `at:space/${host}/other.type.name/x`),
        }),
      ),
    ).toEqual(["SpacesRuntimeError", "UnsupportedSpace", "request"]);
    expect(
      await outcomes(() => runtime.listSpaces({ userDid: reader, limit: 0 })),
    ).toEqual(["SpacesRuntimeError", "InvalidRequest", "request"]);
    expect(
      await outcomes(() => runtime.getAccess({ userDid: reader, space: "not a uri" })),
    ).toEqual(["SpacesRuntimeError", "InvalidRequest", "request"]);
    // A deleted Space that someone recreated: not a refusal, rediscover it.
    await db
      .prepare(`UPDATE spaces_watches SET status = 'hidden', generation = 2`)
      .run();
    expect(
      await outcomes(() =>
        runtime.authorizeSpace({
          userDid: reader,
          space: eventSpace,
          delegation: delegationFor(reader, eventSpace),
        }),
      ),
    ).toEqual(["SpacesRuntimeError", "RediscoveryRequired", "request"]);
  });
});

describe("member lists before a Space is connected", () => {
  it("lets the owner read a new memberspace's list with atmo's configuration", async () => {
    const { runtime, db } = await fixture(
      { [type]: eventsAndGroups() },
      { [eventSpace]: { policy: MEMBERSPACE } },
    );
    expect(await getSpaceWatch(db, eventSpace)).toBeNull();
    const ownerSession = {
      did: host,
      handle: async () =>
        Response.json({ members: [{ did: reader, read: true, write: true }] }),
    };
    await expect(
      runtime.listSpaceMembers({ session: ownerSession as never, space: eventSpace, maxAgeMs: 0 }),
    ).resolves.toMatchObject({ members: [{ did: reader, read: true }] });
  });

  it("still refuses a type that takes no memberspaces", async () => {
    const { runtime } = await fixture(
      {
        [type]: {
          collections: [collection],
          authority: () => true,
        },
      },
      {},
    );
    await expect(
      runtime.listSpaceMembers({
        session: { did: group, handle: async () => Response.json({ members: [] }) } as never,
        space: groupSpace,
      }),
    ).rejects.toMatchObject({ code: "InvalidRequest", outcome: "request" });
  });
});

describe("a group member losing access", () => {
  it("makes the calendar idle, not paused, and the next member resumes it", async () => {
    const other = "did:plc:cccccccccccccccccccccccc";
    const authorities: Record<string, Authority> = {
      [groupSpace]: { policy: GROUP_POLICY },
    };
    const { db, runtime } = await fixture({ [type]: eventsAndGroups() }, authorities);
    // A second viewer must not replace the first healthy transport.
    for (const userDid of [reader, other])
      await runtime.authorizeSpace({
        userDid,
        space: groupSpace,
        delegation: delegationFor(userDid, groupSpace),
        wait: true,
      });
    // The host revokes the sync credential bought with the reader's delegation.
    authorities[groupSpace].refuse = () =>
      Response.json({ error: "CredentialRevoked" }, { status: 401 });
    const revoked = await runtime
      .syncSpace({ userDid: other, space: groupSpace, wait: true })
      .catch((error: unknown) => error);
    expect(revoked).toMatchObject({ code: "CredentialRevoked" });
    expect(await getSpaceWatch(db, groupSpace)).toMatchObject({ status: "idle" });
    // The reader's grant went with the credential; the other member's stays.
    expect((await runtime.getAccess({ userDid: reader, space: groupSpace })).read).toBe(false);
    expect((await runtime.getAccess({ userDid: other, space: groupSpace })).read).toBe(true);
    expect((await runtime.listSpaces({ userDid: other })).spaces).toMatchObject([
      { uri: groupSpace, read: true, status: "idle" },
    ]);
    // The other member's next authorization buys a new credential and resumes it.
    authorities[groupSpace].refuse = undefined;
    await runtime.authorizeSpace({
      userDid: other,
      space: groupSpace,
      delegation: delegationFor(other, groupSpace),
      wait: true,
    });
    expect(await getSpaceWatch(db, groupSpace)).toMatchObject({ status: "active" });
  });

  it("still pauses on a refusal of the Space itself, and still purges on deletion", async () => {
    const authorities: Record<string, Authority> = {
      [eventSpace]: { policy: MEMBERSPACE },
      [`${eventSpace}2`]: { policy: MEMBERSPACE },
    };
    const { db, runtime } = await fixture({ [type]: memberspaceOnly }, authorities);
    for (const space of [eventSpace, `${eventSpace}2`])
      await runtime.authorizeSpace({
        userDid: reader,
        space,
        delegation: delegationFor(reader, space),
        wait: true,
      });
    authorities[eventSpace].refuse = () =>
      Response.json({ error: "SpaceNotFound" }, { status: 400 });
    authorities[`${eventSpace}2`].refuse = () =>
      Response.json({ error: "SpaceDeleted" }, { status: 400 });
    await expect(
      runtime.syncSpace({ userDid: host, space: eventSpace, wait: true }),
    ).rejects.toMatchObject({ code: "SpaceNotFound", outcome: "refused" });
    expect(await getSpaceWatch(db, eventSpace)).toMatchObject({ status: "paused" });
    await runtime.syncSpace({ userDid: host, space: `${eventSpace}2`, wait: true });
    expect(await getSpaceWatch(db, `${eventSpace}2`)).toMatchObject({ status: "hidden" });
  });
});

describe("a record cleaned before validation", () => {
  it("projects it without the part the hook removed, and serves only the blobs it still cites", async () => {
    const blob = (bytes: Uint8Array, mimeType: string) => ({
      $type: "blob",
      ref: { $link: rawCid(bytes) },
      mimeType,
      size: bytes.byteLength,
    });
    const notes = new TextEncoder().encode("not a picture");
    const { runtime, requests } = await fixture(
      { [type]: memberspaceOnly },
      {
        [eventSpace]: {
          policy: MEMBERSPACE,
          records: {
            one: { $type: collection, name: "Party", picture: blob(picture, "image/png") },
            two: { $type: collection, name: "Afterparty", picture: blob(notes, "text/plain") },
          },
        },
      },
      {
        prepareRecord: {
          // Keep an event without a picture its Lexicon would refuse.
          [collection]: (event: Record<string, unknown>) => {
            const { picture, ...rest } = event as { picture?: { mimeType: string } };
            return picture?.mimeType.startsWith("image/") ? event : rest;
          },
        },
      },
    );
    await runtime.authorizeSpace({
      userDid: reader,
      space: eventSpace,
      delegation: delegationFor(reader, eventSpace),
      wait: true,
    });
    const uri = (rkey: string) => `${eventSpace}/${host}/${collection}/${rkey}`;
    const { record } = await runtime.getSpaceRecord<{ value: object }>({
      userDid: reader,
      space: eventSpace,
      collection,
      uri: uri("two"),
    });
    expect(record.value).toEqual({ $type: collection, name: "Afterparty" });
    // The removed picture is not served, and no host is asked for it.
    await expect(
      runtime.getSpaceBlob({ userDid: reader, space: eventSpace, uri: uri("two"), cid: rawCid(notes) }),
    ).rejects.toMatchObject({ code: "BlobNotFound" });
    expect(requests.some(({ url }) => url.pathname.endsWith("getBlob"))).toBe(false);
    const kept = await runtime.getSpaceBlob({
      userDid: reader,
      space: eventSpace,
      uri: uri("one"),
      cid: rawCid(picture),
    });
    expect(Buffer.from(kept.bytes).equals(Buffer.from(picture))).toBe(true);
  });
});
