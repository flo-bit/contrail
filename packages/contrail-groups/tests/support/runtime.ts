// The groups index over the real Spaces runtime and a real database. Only the
// host is a stand-in: `authorizeSpace` and `syncSpace` answer from what the
// test says the host holds, and write what a real exchange leaves (a grant,
// the time the group's repo was read to the end). Every read, every decision
// and every statement counted is the real one.
import { createIngestEvent, ingestRecords, resolveConfig } from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import type {
  IntegratedSpacesRuntime,
  SpacesWorkerOptions,
} from "@atmo-dev/contrail-spaces";
import { vi } from "vitest";
import { createGroupsIndex, type GroupsIndexOptions } from "../../src/index.js";
import { groupsStore } from "../../src/store.js";
import { recordCid } from "@atmo-dev/groups/space";

// The sibling package's sources, not its build: its storage is internal, and
// a test of the pair must not depend on a stale `dist`. Loaded by path so
// this package's compiler settings are not applied to them.
const sibling = (file: string) =>
  import(/* @vite-ignore */ new URL(`../../../contrail-spaces/src/${file}.ts`, import.meta.url).href);
const { createIsolatedProjection } = await sibling("isolated-projection");
const storage = await sibling("storage");
const { writerChanged } = await sibling("anonymous");
const { spaceProjectionKey } = await sibling("uri");
const { createSpacesWorker, SpacesRuntimeError } = await sibling("worker");

export const GROUP = "did:plc:gggggggggggggggggggggggg";
export const OTHER_GROUP = "did:plc:hhhhhhhhhhhhhhhhhhhhhhhh";
export const ALICE = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa"; // admin
export const BOB = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"; // member
export const CAROL = "did:plc:cccccccccccccccccccccccc"; // member, never opened anything
export const ERIN = "did:plc:eeeeeeeeeeeeeeeeeeeeeeee"; // never a member
export const HOST = "https://groups.example";
export const FORUM_TYPE = "com.example.forum";
export const POST = "com.example.post";
export const POLICY = "com.atproto.space.policy";
export const LABEL = "com.atproto.label.record";
export const MEMBERSHIP = "org.atgrp.membership";
export const ROLE = "org.atgrp.role";
export const spaceOf = (group: string, type: string, skey = "self") => `at:space/${group}/${type}/${skey}`;
export const MEMBERS = spaceOf(GROUP, "org.atgrp.members");
export const META = spaceOf(GROUP, "org.atgrp.meta");
export const FORUM = spaceOf(GROUP, FORUM_TYPE);
export const STAFF = spaceOf(GROUP, FORUM_TYPE, "staff");
export const MINUTE = 60_000;
export const token = (userDid: string) => async (space: string) => `token ${userDid} ${space}`;
export const policy = (roles: string[], publicRead = false) => ({
  policy: { $type: "org.atgrp.policy", publicRead, grants: roles.map((role) => ({ role, read: true })) },
});

export interface Count {
  /** Executed binding calls: one `first`, `all`, `run` or `batch`. */
  calls: number;
  batches: number;
  /** A batch of n statements is one call and n statements. */
  statements: number;
}

type Database = ReturnType<typeof createSqliteDatabase>;
type Trigger = { pattern: RegExp; skip: number; action: () => Promise<void> };

/** Counts what is executed (not what is prepared), and can run something
 * right after a chosen statement: a change that lands in the middle of a read. */
function metered(raw: Database) {
  let count: Count | null = null;
  let trigger: Trigger | null = null;
  const inner = new WeakMap<object, unknown>();
  const texts = new WeakMap<object, string>();
  const hit = (statements: number, batch = false) => {
    if (!count) return;
    count.calls++;
    if (batch) count.batches++;
    count.statements += statements;
  };
  const after = async (sql: string) => {
    if (!trigger || !trigger.pattern.test(sql) || trigger.skip-- > 0) return;
    const { action } = trigger;
    trigger = null;
    await action();
  };
  const wrap = (statement: any, sql: string): any => {
    const wrapped: any = { bind: (...values: unknown[]) => wrap(statement.bind(...values), sql) };
    for (const method of ["first", "all", "run"])
      wrapped[method] = async (...args: unknown[]) => {
        hit(1);
        const result = await statement[method](...args);
        await after(sql);
        return result;
      };
    inner.set(wrapped, statement);
    texts.set(wrapped, sql);
    return wrapped;
  };
  /** A database object of its own, as a new isolate has: the same counters. */
  const open = () =>
    ({
      ...raw,
      prepare: (sql: string) => wrap(raw.prepare(sql), sql),
      batch: (statements: object[]) => {
        hit(statements.length, true);
        return raw.batch(statements.map((statement) => inner.get(statement)) as never);
      },
      // A snapshot: one read transaction, counted by its statements. What is
      // made to land "after" one of them lands after the whole transaction,
      // which is the earliest another writer's commit can be seen.
      ...(raw.readBatch && {
        readBatch: async (statements: object[]) => {
          for (const _ of statements) hit(1);
          const results = await raw.readBatch!(statements.map((statement) => inner.get(statement)) as never);
          for (const statement of statements) await after(texts.get(statement) ?? "");
          return results;
        },
      }),
    }) as Database;
  return {
    open,
    async measure<T>(work: () => Promise<T>): Promise<Count & { result: T }> {
      count = { calls: 0, batches: 0, statements: 0 };
      try {
        const result = await work();
        return { ...count, result };
      } finally {
        count = null;
      }
    },
    /** Run `action` once, right after the statement matching `pattern` (the
     * `skip + 1`th one) has been answered. */
    during(pattern: RegExp, action: () => Promise<unknown>, skip = 0) {
      trigger = { pattern, skip, action: async () => void (await action()) };
    },
    idle: () => trigger === null,
  };
}

/** The statement that reads records of one collection from the projection. */
export const reads = (short: string) => new RegExp(`FROM isolated_records_${short}\\b`, "i");

export async function world(options: Partial<GroupsIndexOptions> = {}, fixture?: {
  path: string;
  collections: Record<string, string>;
  types: Record<string, string[]>;
  orders?: SpacesWorkerOptions["orders"];
}) {
  const raw = createSqliteDatabase(fixture?.path ?? ":memory:");
  const extra = Object.fromEntries(Object.entries(fixture?.collections ?? {}).map(
    ([short, collection]) => [short, { collection, validate: true }],
  ));
  const meter = metered(raw);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => void pending.push(work) } as unknown as ExecutionContext;
  const calls: string[] = [];
  /** What the host holds: who has which roles, and who it refuses or lets
   * in regardless. The stored records are written separately (`put`). */
  const host = {
    down: false,
    /** Resolve these DIDs through real Spaces authorization and reconciliation. */
    pds: new Map<string, string>(),
    /** Spaces the host fails to answer for, the rest being well. */
    failing: new Set<string>(),
    /** Spaces the host says yes to, though what it leaves says no. */
    hollow: new Set<string>(),
    roles: new Map<string, string[]>(),
    readers: new Map<string, string[]>(),
    exceptions: new Set<string>(),
    refuses: new Set<string>(),
  };
  const hostAllows = (userDid: string | undefined, space: string) => {
    const key = `${userDid} ${space}`;
    if (host.refuses.has(key)) return false;
    if (userDid && (userDid === parseGroup(space) || host.exceptions.has(key))) return true;
    const allowed = host.readers.get(space);
    if (!allowed) return false;
    if (allowed.includes("*")) return true;
    if (!userDid) return false;
    return (host.roles.get(`${parseGroup(space)} ${userDid}`) ?? []).some((role) => allowed.includes(role));
  };
  const parseGroup = (space: string) => space.split("/")[1];

  const make = (database: Database, hosts = options.hosts ?? [HOST]) => {
    const index = createGroupsIndex({ ...options, hosts });
    const extended = index.extend({
      orders: fixture?.orders,
      projection: {
        namespace: "com.example.private",
        profiles: [],
        collections: { post: { collection: POST, validate: true }, ...extra },
      },
      lexicons: [
        ...Object.values(extra).map(({ collection }) => ({
          lexicon: 1, id: collection,
          defs: { main: { type: "record", key: "any", record: { type: "object", properties: {} } } },
        })),
        {
          lexicon: 1,
          id: POST,
          defs: {
            main: {
              type: "record",
              key: "any",
              record: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
            },
          },
        },
      ],
      protocol: {
        async fetch(input: URL | Request | string) {
          const url = new URL(input instanceof Request ? input.url : input);
          const id = decodeURIComponent(url.pathname.slice(1));
          const serviceEndpoint = host.pds.get(id);
          if (url.hostname === "plc.directory" && serviceEndpoint) return Response.json({
            id, service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint }],
          });
          if (url.origin === HOST && url.pathname.endsWith(".listWriters")) {
            calls.push(`writers ${url.searchParams.get("space")}`);
            return Response.json({ repos: [] });
          }
          throw new Error(`unexpected host request: ${url.pathname}`);
        },
      },
      spaceTypes: {
        [FORUM_TYPE]: index.contentType([POST]),
        ...Object.fromEntries(Object.entries(fixture?.types ?? {}).map(
          ([type, collections]) => [type, index.contentType(collections)],
        )),
      },
    } as unknown as SpacesWorkerOptions);
    const worker = createSpacesWorker(extended);
    const env = { DB: database, SPACES_CREDENTIAL_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };
    /** A pass that read the group's own repo to the end, as a sync leaves it. */
    const synced = async (space: string) => {
      const began = Date.now() + 1;
      vi.setSystemTime(began + 1);
      const watch = await storage.ensureSpaceWatch(raw, { spaceUri: space, policy: "authority" });
      await raw.batch([
        raw.prepare("UPDATE spaces_watches SET space_rev = '3kaaaaaaaaaaa' WHERE space_uri = ?").bind(space),
        raw.prepare(`INSERT INTO spaces_repo_state(space_uri,space_generation,repo_did,pds_url,rev,lt_hash,commit_hash,incomplete,updated_at)
          VALUES (?,?,?,'https://host.example','3kaaaaaaaaaaa',?,?,0,?)
          ON CONFLICT(space_uri,space_generation,repo_did) DO UPDATE SET rev=excluded.rev,commit_hash=excluded.commit_hash`)
          .bind(space, watch.generation, watch.authorityDid, new Uint8Array(4), new Uint8Array(4), began),
      ]);
      await storage.markAuthoritySynced(raw, watch, began, "3kaaaaaaaaaaa", {
        rev: "3kaaaaaaaaaaa",
        commitHash: new Uint8Array(4),
      });
      // A served Space has a writer clock, which a snapshot read needs.
      await raw
        .prepare("INSERT INTO spaces_writer_clock (space_uri, generation, token) VALUES (?, ?, 'clock') ON CONFLICT(space_uri, generation) DO NOTHING")
        .bind(space, watch.generation)
        .run();
      return watch;
    };
    /** What an authorization without a person leaves once the host has said
     * the Space is public: an approved edition for reads that name nobody. */
    const approved = async (space: string) => {
      const watch = await synced(space);
      const hash = new Uint8Array(4);
      await raw.batch([
        raw.prepare("UPDATE spaces_watches SET public_read = 1 WHERE space_uri = ?").bind(space),
        raw
          .prepare(
            `INSERT INTO spaces_anonymous (space_uri, generation, epoch, repo_rev, repo_hash, policy_cid)
             VALUES (?, ?, 0, '3kaaaaaaaaaaa', ?, 'policy') ON CONFLICT(space_uri, generation) DO NOTHING`,
          )
          .bind(space, watch.generation, hash),
        raw
          .prepare(
            `INSERT INTO spaces_direct_grants (space_uri, generation, attempt, edition, expires_at, writer_token, epoch, policy_cid)
             VALUES (?, ?, 'attempt', ?, ?, 'clock', 0, 'policy')
             ON CONFLICT(space_uri, generation) DO UPDATE SET edition = excluded.edition, expires_at = excluded.expires_at,
               epoch = excluded.epoch, writer_token = excluded.writer_token, policy_cid = excluded.policy_cid`,
          )
          .bind(space, watch.generation, crypto.randomUUID(), Date.now() + (options.rosterMaxAgeMs ?? 5 * MINUTE)),
        raw
          .prepare(
            `INSERT INTO spaces_writer_clock (space_uri, generation, token) VALUES (?, ?, 'clock')
             ON CONFLICT(space_uri, generation) DO NOTHING`,
          )
          .bind(space, watch.generation),
      ]);
      return watch;
    };
    const integrated = (): IntegratedSpacesRuntime => {
      const real: IntegratedSpacesRuntime = worker.integrated(env, ctx);
      return {
        ...real,
        async authorizeSpace({ userDid, space, delegation }) {
          calls.push(`authorize ${userDid ?? "anyone"} ${space.split("/").slice(2).join("/")}`);
          if (host.pds.has(parseGroup(space))) return real.authorizeSpace({ userDid, space, delegation, wait: true });
          if (host.down || host.failing.has(space)) throw new SpacesRuntimeError("UpstreamFailure", 503);
          if (userDid && delegation !== `token ${userDid} ${space}`)
            throw new SpacesRuntimeError("InvalidToken", 401);
          if (!hostAllows(userDid, space)) {
            if (userDid) await storage.revokeAccessLeases(raw, { userDid, spaceUri: space });
            throw new SpacesRuntimeError("NotAuthorized", 403);
          }
          if (!userDid && host.hollow.has(space)) return { space, generation: 1, accessExpiresAt: "" };
          if (!userDid) {
            const watch = await approved(space);
            return { space, generation: watch.generation, accessExpiresAt: "" };
          }
          const watch = await synced(space);
          await storage.saveAccessLease(raw, {
            userDid,
            spaceUri: space,
            generation: watch.generation,
            expiresAt: Date.now() + (options.rosterMaxAgeMs ?? 5 * MINUTE),
          });
          return { space, generation: watch.generation, accessExpiresAt: "" };
        },
        async syncSpace(input) {
          const { userDid, space } = input;
          if (host.pds.has(parseGroup(space))) {
            vi.setSystemTime(Date.now() + 1); // the write fence has committed
            return real.syncSpace(input);
          }
          await real.getAccess({ userDid, space }).then(({ read }) => {
            if (!read) throw new SpacesRuntimeError("Forbidden", 403);
          });
          calls.push(`sync ${space.split("/").slice(2).join("/")}`);
          if (host.down) throw new SpacesRuntimeError("UpstreamFailure", 503);
          await synced(space);
          return { queued: false };
        },
      };
    };
    index.attach({ integrated });
    return { index, spaces: integrated(), groups: index.integrated(env as never, ctx), env, synced };
  };
  let db = meter.open();
  let made = make(db);

  const loose = resolveConfig({
    namespace: "com.example.private",
    profiles: [],
    collections: Object.fromEntries(
      Object.entries({
        ...(await import("../../src/schema.js")).groupCollections,
        post: { collection: POST },
        ...extra,
      }).map(([short, config]) => [short, { ...config, validate: false }]),
    ),
    validation: { verifyCid: false },
  } as never);
  let serial = 0;
  /** Write a record into the stored copy, as a sync would. */
  const write = async (
    operation: "create" | "delete",
    space: string,
    repo: string,
    collection: string,
    rkey: string,
    value?: object,
    generation = 1,
  ) => {
    serial++;
    const cid = fixture && operation === "create"
      ? await recordCid({ $type: collection, ...value })
      : `cid-${serial}`;
    await ingestRecords(
      raw,
      [
        createIngestEvent({
          uri: `${space}/${repo}/${collection}/${rkey}`,
          did: repo,
          collection,
          rkey,
          operation,
          ...(operation === "delete" ? {} : { cid, value: { $type: collection, ...value } }),
          timeUs: 1_000_000 + serial,
        } as never),
      ],
      loose,
      {
        projection: createIsolatedProjection({ kind: "isolated", key: spaceProjectionKey(space, generation) }, fixture?.orders),
        ...(fixture ? { trailingStatements: [writerChanged(raw, space, generation)] } : {}),
        skipDiagnostics: true,
      } as never,
    );
    return cid;
  };
  const put = (space: string, repo: string, collection: string, rkey: string, value: object, generation?: number) =>
    write("create", space, repo, collection, rkey, value, generation);
  const remove = (space: string, repo: string, collection: string, rkey: string) =>
    write("delete", space, repo, collection, rkey);

  /** A member at the host and in the stored roster (or gone from both). */
  const member = async (userDid: string, roles: string[] | null, group = GROUP) => {
    const members = spaceOf(group, "org.atgrp.members");
    if (roles) {
      host.roles.set(`${group} ${userDid}`, roles);
      await put(members, group, MEMBERSHIP, userDid, { roles, createdAt: "2026-01-01T00:00:00Z" });
    } else {
      host.roles.delete(`${group} ${userDid}`);
      await remove(members, group, MEMBERSHIP, userDid);
    }
  };
  /** A Space's policy at the host and in the stored copy. */
  const publish = async (space: string, roles: string[], publicRead = false) => {
    host.readers.set(space, publicRead ? ["*"] : roles);
    return put(space, parseGroup(space), POLICY, "self", policy(roles, publicRead));
  };

  // One group as its host and a finished first sync left it.
  await made.spaces.getAccess({ space: MEMBERS }); // creates the schema
  for (const space of [MEMBERS, META, FORUM, STAFF, ...Object.keys(fixture?.types ?? {}).map(type => spaceOf(GROUP, type))]) {
    await storage.ensureSpaceWatch(raw, { spaceUri: space, policy: "authority" });
    await raw.batch([
      storage.saveRepoStateStatement(raw, {
        spaceUri: space,
        spaceGeneration: 1,
        repoDid: GROUP,
        pdsUrl: HOST,
        rev: "3kaaaaaaaaaaa",
        ltHash: new Uint8Array(4),
        commitHash: new Uint8Array(4),
      }),
    ]);
  }
  await groupsStore(raw).pin(GROUP, HOST, true);
  await publish(MEMBERS, ["member", "admin"]);
  await publish(META, ["member"]);
  await publish(FORUM, ["member"]);
  await publish(STAFF, ["admin"]);
  await put(MEMBERS, GROUP, ROLE, "admin", { permissions: ["include:org.atgrp.authManageAdmin"] });
  await put(MEMBERS, GROUP, ROLE, "member", { default: true });
  await member(ALICE, ["admin", "member"]);
  await member(BOB, ["member"]);
  await member(CAROL, ["member"]);
  await put(META, GROUP, "org.atgrp.about", "self", { displayName: "Riders" });
  for (const rkey of ["p1", "p2", "p3"]) await put(FORUM, BOB, POST, rkey, { text: `post ${rkey}` });
  await put(STAFF, ALICE, POST, "s1", { text: "staff only" });

  return {
    raw,
    get db() {
      return db;
    },
    get spaces() {
      return made.spaces;
    },
    get groups() {
      return made.groups;
    },
    get index() {
      return made.index;
    },
    store: groupsStore(raw),
    storage,
    /** The same application on another database (a D1 binding). */
    on: (database: unknown, hosts?: readonly string[]) => make(database as Database, hosts),
    ctx,
    calls,
    host,
    put,
    remove,
    member,
    publish,
    synced: (space: string) => made.synced(space),
    /** The two transactions a recovery too large for one commits around its
     * chunks: the durable incomplete marker, and the checkpoint that ends it. */
    rewrite: {
      begin: (space: string, repo: string) =>
        raw.batch([
          ...storage.beginRepoRebuildStatements(raw, { spaceUri: space, generation: 1, }, repo, HOST),
          writerChanged(raw, space, 1),
        ]),
      finish: (space: string, repo: string) =>
        raw.batch([
          storage.saveRepoStateStatement(raw, {
            spaceUri: space,
            spaceGeneration: 1,
            repoDid: repo,
            pdsUrl: HOST,
            rev: "3kaaaaaaaaaab",
            ltHash: new Uint8Array(4),
            commitHash: new Uint8Array(4),
          }),
          writerChanged(raw, space, 1),
        ]),
    },
    settled: () => Promise.all(pending.splice(0)),
    /** What `work` executes, with what it left running behind the answer. */
    measure: <T>(work: () => Promise<T>) =>
      meter.measure(async () => {
        const result = await work();
        await Promise.all(pending.splice(0));
        return result;
      }),
    during: (pattern: RegExp, action: () => Promise<unknown>, skip?: number) =>
      meter.during(pattern, action, skip),
    idle: () => meter.idle(),
    /** A new isolate on the same database: nothing in memory carries over. */
    restart() {
      db = meter.open();
      made = make(db);
    },
    /** A person's first visit: the host is asked for the roster and the Space. */
    async visit(userDid: string, space: string) {
      const opened = await made.groups.open({ userDid, space, delegation: token(userDid) });
      await Promise.all(pending.splice(0));
      return opened;
    },
  };
}

export type World = Awaited<ReturnType<typeof world>>;
