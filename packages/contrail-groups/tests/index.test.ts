// The groups index against a stand-in for the Spaces runtime: what is asked
// of the host, when, and what is served without it. The stand-in decides a
// read exactly as Spaces does (owner, live grant, then the `localAccess`
// hook), and its "host" answers from a roster the test controls. The real
// runtime and a real host are in `integration/`.
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import type {
  IntegratedSpacesRuntime,
  SpacesWorkerOptions,
} from "@atmo-dev/contrail-spaces";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupClient, PersonClient } from "@atmo-dev/groups";
import {
  createGroupsIndex,
  groupCollections,
  groupLexicons,
  withoutTakenDown,
} from "../src/index.js";
import { canRead, rolesOf, rulesOf } from "../src/rules.js";

const GROUP = "did:plc:group";
const ALICE = "did:plc:alice"; // admin
const BOB = "did:plc:bob"; // moderator
const CAROL = "did:plc:carol"; // member
const DAVE = "did:plc:dave"; // removed
const ERIN = "did:plc:erin"; // never a member
const MEMBERS = `at:space/${GROUP}/org.atgrp.members/self`;
const META = `at:space/${GROUP}/org.atgrp.meta/self`;
const FORUM = `at:space/${GROUP}/com.example.forum/self`;
const STAFF = `at:space/${GROUP}/com.example.forum/staff`;
const HOST = "https://groups.example";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Row = { uri: string; did: string; cid: string; value: Record<string, unknown> };
const failure = (code: string, outcome: string) =>
  Object.assign(new Error(code), { code, outcome });

/** A group host and the Spaces runtime in front of it. `source` is what the
 * host holds; `stored` is the synced copy, replaced from it on every sync. */
function network() {
  const source = new Map<string, Row[]>();
  const stored = new Map<string, Row[]>();
  const syncedAt = new Map<string, number>();
  const grants = new Map<string, number>();
  const open = new Set<string>();
  const exceptions = new Set<string>();
  const calls: string[] = [];
  /** Spaces where syncing the group's own repo fails: a pass still finishes. */
  const failing = new Set<string>();
  /** Spaces whose passes end unfinished (out of time, or the group's repo
   * busy): nothing new arrives, no writer is marked failed. */
  const stalled = new Set<string>();
  /** When a pass last ran to the end with the group's own repo read. */
  const completedAt = new Map<string, number>();
  let down = false;
  let gone = true;
  /** The sync credential was a removed member's: the next sync says so. */
  let revoked = false;
  let hooks: Pick<SpacesWorkerOptions, "localAccess" | "renewCredential"> = {};
  const put = (space: string, repo: string, collection: string, rkey: string, value: object) => {
    const uri = `${space}/${repo}/${collection}/${rkey}`;
    const rows = (source.get(space) ?? []).filter((row) => row.uri !== uri);
    rows.push({ uri, did: repo, cid: `cid-${Math.random()}`, value: { $type: collection, ...value } });
    source.set(space, rows);
  };
  const remove = (space: string, repo: string, collection: string, rkey: string) => {
    const uri = `${space}/${repo}/${collection}/${rkey}`;
    source.set(space, (source.get(space) ?? []).filter((row) => row.uri !== uri));
  };
  const record = (space: string, collection: string, rkey: string) =>
    source.get(space)?.find((row) => row.uri === `${space}/${GROUP}/${collection}/${rkey}`)?.value;
  /** The host's own decision, by the rules this package mirrors. */
  const hostAllows = (userDid: string | undefined, space: string) => {
    const rules = rulesOf(record(space, "com.atproto.space.policy", "self"));
    if (!rules) return false;
    if (userDid === GROUP || exceptions.has(`${userDid} ${space}`)) return true;
    return canRead(rules, userDid ? rolesOf(record(MEMBERS, "org.atgrp.membership", userDid)) : []);
  };
  const sync = (space: string) => {
    // A pass takes time: it ends later than it began, which is the time
    // that counts, and before whoever looks at the clock next.
    const began = Date.now() + 1;
    vi.setSystemTime(began + 1);
    if (stalled.has(space) && stored.has(space)) return void syncedAt.set(space, Date.now());
    if (!failing.has(space)) completedAt.set(space, began);
    const fresh = structuredClone(source.get(space) ?? []);
    stored.set(
      space,
      failing.has(space)
        ? [...(stored.get(space) ?? []).filter((row) => row.did === GROUP), ...fresh.filter((row) => row.did !== GROUP)]
        : fresh,
    );
    syncedAt.set(space, Date.now());
    // A sync reads the policy again: a Space turned private stops being public.
    if (!rulesOf(record(space, "com.atproto.space.policy", "self"))?.publicRead) open.delete(space);
  };
  const allowed = async (userDid: string | undefined, space: string) => {
    if (!stored.has(space)) return false;
    if (!userDid) return open.has(space);
    if (userDid === GROUP) return true;
    const hasLease = (grants.get(`${userDid} ${space}`) ?? 0) > Date.now();
    return (
      (await hooks.localAccess?.(
        { userDid, spaceUri: space, authorityDid: GROUP, spaceType: space.split("/")[2], hasLease },
        { env, db: env.DB as never },
      )) === true
    );
  };
  const must = async (userDid: string | undefined, space: string) => {
    if (!(await allowed(userDid, space))) throw failure("Forbidden", "refused");
  };
  const spaces = {
    async getAccess({ userDid, space }: { userDid?: string; space: string }) {
      const read = await allowed(userDid, space);
      const until = userDid ? grants.get(`${userDid} ${space}`) : undefined;
      return {
        read,
        ...(read && until && until > Date.now()
          ? { grantedAt: new Date(until - 5 * MINUTE).toISOString() }
          : {}),
      };
    },
    async authorizeSpace({ userDid, space, delegation }: { userDid?: string; space: string; delegation?: string }) {
      calls.push(`authorize ${userDid ?? "anyone"} ${space.split("/").slice(2).join("/")}`);
      if (down) throw failure("UpstreamFailure", "unavailable");
      if (userDid && delegation !== `token ${userDid} ${space}`)
        throw failure("InvalidToken", "reauthorize");
      if (!hostAllows(userDid, space)) {
        if (userDid) grants.delete(`${userDid} ${space}`);
        throw failure("NotAuthorized", "refused");
      }
      if (userDid) grants.set(`${userDid} ${space}`, Date.now() + 5 * MINUTE);
      else open.add(space);
      sync(space);
      return { space, generation: 1, accessExpiresAt: "" };
    },
    async syncSpace({ userDid, space }: { userDid: string; space: string }) {
      await must(userDid, space);
      calls.push(`sync ${space.split("/").slice(2).join("/")}`);
      if (down) throw failure("UpstreamFailure", "unavailable");
      if (revoked) {
        revoked = false;
        throw failure("CredentialRevoked", "refused");
      }
      sync(space);
      return { queued: false };
    },
    async getSpaceState({ userDid, space }: { userDid: string; space: string }) {
      await must(userDid, space);
      return {
        generation: 1,
        lastSyncedAt: new Date(syncedAt.get(space)!).toISOString(),
        ...(completedAt.has(space)
          ? { authoritySyncedAt: new Date(completedAt.get(space)!).toISOString() }
          : {}),
        writers: [],
        failedWriters: failing.has(space) ? [GROUP] : [],
      };
    },
    async getSpaceRecords({ userDid, space, uris }: { userDid?: string; space: string; uris: string[] }) {
      await must(userDid, space);
      const rows = stored.get(space)!;
      return { records: uris.map((uri) => rows.find((row) => row.uri === uri) ?? null) };
    },
    async listSpaceRecords({ userDid, space, collection, did, limit = 50, cursor }: { userDid?: string; space: string; collection: string; did?: string; limit?: number; cursor?: string }) {
      await must(userDid, space);
      const rows = stored
        .get(space)!
        .filter((row) => row.uri.split("/")[5] === collection && (!did || row.did === did));
      const from = Number(cursor ?? 0);
      return {
        records: rows.slice(from, from + limit),
        ...(from + limit < rows.length ? { cursor: String(from + limit) } : {}),
        references: {},
      };
    },
    async revokeAccess({ userDid, space }: { userDid: string; space: string }) {
      grants.delete(`${userDid} ${space}`);
    },
    async confirmSpaceDeleted() {
      return { deleted: gone };
    },
  } as unknown as IntegratedSpacesRuntime;
  const env = { DB: createSqliteDatabase(":memory:") } as Record<string, unknown>;
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (work: Promise<unknown>) => void pending.push(work),
  } as unknown as ExecutionContext;
  return {
    env,
    ctx,
    calls,
    grants,
    exceptions,
    source,
    failing,
    stalled,
    put,
    remove,
    sync,
    spaces,
    settled: () => Promise.all(pending.splice(0)),
    setDown: (value: boolean) => void (down = value),
    setGone: (value: boolean) => void (gone = value),
    revokeCredential: () => void (revoked = true),
    setHooks: (value: typeof hooks) => void (hooks = value),
  };
}

const policy = (grants: object[], publicRead = false) => ({
  policy: { $type: "org.atgrp.policy", publicRead, grants },
});
const token = (userDid: string) => async (space: string) => `token ${userDid} ${space}`;

function fixture(options: Partial<Parameters<typeof createGroupsIndex>[0]> = {}) {
  const net = network();
  const member = (did: string, roles: string[]) =>
    net.put(MEMBERS, GROUP, "org.atgrp.membership", did, { roles, createdAt: "2026-01-01T00:00:00Z" });
  net.put(MEMBERS, GROUP, "com.atproto.space.policy", "self", policy([{ role: "member", read: true }, { role: "moderator", read: true }, { role: "admin", read: true }]));
  net.put(MEMBERS, GROUP, "org.atgrp.role", "admin", { permissions: ["include:org.atgrp.authManageAdmin"] });
  net.put(MEMBERS, GROUP, "org.atgrp.role", "moderator", { permissions: ["include:org.atgrp.authModerate"] });
  net.put(MEMBERS, GROUP, "org.atgrp.role", "member", { default: true });
  member(ALICE, ["admin", "member"]);
  member(BOB, ["moderator", "member"]);
  member(CAROL, ["member"]);
  net.put(META, GROUP, "com.atproto.space.policy", "self", policy([{ role: "member", read: true }], true));
  net.put(META, GROUP, "org.atgrp.about", "self", { displayName: "Riders" });
  net.put(FORUM, GROUP, "com.atproto.space.policy", "self", policy([{ role: "member", read: true }]));
  net.put(STAFF, GROUP, "com.atproto.space.policy", "self", policy([{ role: "moderator", read: true }, { role: "admin", read: true }]));
  net.put(FORUM, CAROL, "com.example.post", "one", { text: "hello" });
  const index = createGroupsIndex({ hosts: [HOST], ...options });
  const extended = index.extend({
    projection: { namespace: "com.example", collections: {} },
    spaceTypes: { [FORUM.split("/")[2]]: index.contentType([]), [STAFF.split("/")[2]]: index.contentType([]) },
    service: { endpoint: "https://app.example", audience: "did:web:app.example#spaces" },
  } as unknown as SpacesWorkerOptions);
  net.setHooks(extended);
  index.attach({ integrated: () => net.spaces });
  return { ...net, member, index, extended, groups: index.integrated(net.env as never, net.ctx) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("opening a Space", () => {
  it("asks the host for membership and the exact Space, then reads locally", async () => {
    const { groups, calls, settled } = fixture();
    // First visit: the roster with the visitor's own delegation, then the
    // forum, which is not here yet.
    expect(await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).toEqual({
      read: true,
      as: CAROL,
      via: "host",
    });
    expect(calls).toEqual([
      `authorize ${CAROL} org.atgrp.members/self`,
      `authorize ${CAROL} com.example.forum/self`,
    ]);
    // A second person cannot borrow the first one's forum acceptance.
    calls.length = 0;
    expect(await groups.open({ userDid: BOB, space: FORUM, delegation: token(BOB) })).toEqual({
      read: true,
      as: BOB,
      via: "host",
    });
    expect(calls).toEqual([`authorize ${BOB} org.atgrp.members/self`, `authorize ${BOB} com.example.forum/self`]);
    await settled();
    // Warm: nothing is asked of anyone.
    calls.length = 0;
    for (const userDid of [BOB, CAROL])
      expect((await groups.open({ userDid, space: FORUM, delegation: token(userDid) })).read).toBe(true);
    await settled();
    expect(calls).toEqual([]);
  });

  it("requires both personal grants again even with a freshly synced roster and target", async () => {
    const { groups, calls, grants, sync, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    grants.clear();
    later(2 * MINUTE);
    sync(MEMBERS); // a background sync kept the roster fresh
    sync(FORUM);
    calls.length = 0;
    expect(await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).toEqual({
      read: true,
      as: CAROL,
      via: "host",
    });
    await settled();
    expect(calls).toEqual([`authorize ${CAROL} org.atgrp.members/self`, `authorize ${CAROL} com.example.forum/self`]);
  });

  it("refreshes a roster older than the window with the visitor's delegation before serving", async () => {
    const { groups, calls, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    later(6 * MINUTE);
    calls.length = 0;
    expect(await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).toMatchObject({
      read: true,
      via: "host",
    });
    expect(calls[0]).toBe(`authorize ${CAROL} org.atgrp.members/self`);
    // Both checks complete before release.
    await settled();
    expect(calls).toEqual([
      `authorize ${CAROL} org.atgrp.members/self`,
      `authorize ${CAROL} com.example.forum/self`,
    ]);
  });

  it("honours one setting for the roster window", async () => {
    const { groups, calls, settled } = fixture({ rosterMaxAgeMs: 30 * MINUTE });
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    later(2 * MINUTE);
    calls.length = 0;
    expect((await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).via).toBe("grant");
    await settled();
    expect(calls).toEqual([]);
  });

  it("serves nothing private while the roster is stale and the host cannot be reached", async () => {
    const { groups, setDown, settled, env, index } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    later(11 * MINUTE);
    setDown(true);
    expect(await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).toEqual({
      read: false,
      reason: "unavailable",
    });
    // Not a refusal: they are still known here once the host is back.
    expect(await index.integrated(env as never, {} as never).groups({ userDid: CAROL })).toEqual([GROUP]);
  });

  it("stops serving a removed member when the roster syncs, and forgets them when the host refuses", async () => {
    const { groups, member, remove, sync, calls, settled } = fixture();
    member(DAVE, ["member"]);
    expect((await groups.open({ userDid: DAVE, space: FORUM, delegation: token(DAVE) })).read).toBe(true);
    await settled();
    // Removed by another application. Until a sync they are served what is
    // stored: by the roster for its window, by the host's grant for as long.
    remove(MEMBERS, GROUP, "org.atgrp.membership", DAVE);
    expect((await groups.open({ userDid: DAVE, space: FORUM, delegation: token(DAVE) })).read).toBe(true);
    later(5 * MINUTE);
    sync(MEMBERS);
    calls.length = 0;
    expect(await groups.open({ userDid: DAVE, space: FORUM, delegation: token(DAVE) })).toEqual({
      read: false,
      reason: "refused",
    });
    expect(await groups.groups({ userDid: DAVE })).toEqual([]);
    expect(await groups.standing({ userDid: DAVE, group: GROUP })).toEqual({
      member: false,
      roles: [],
      actions: [],
      fresh: true,
    });
  });

  it("never computes a grant for someone who was never a member", async () => {
    const { groups, calls } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    calls.length = 0;
    expect(await groups.open({ userDid: ERIN, space: FORUM, delegation: token(ERIN) })).toEqual({
      read: false,
      reason: "refused",
    });
    // Each visit asks again: nothing local stands in for the host's no.
    expect(calls).toContain(`authorize ${ERIN} org.atgrp.members/self`);
    // No implicit anonymous fallback.
    calls.length = 0;
    expect((await groups.open({ userDid: ERIN, space: FORUM })).read).toBe(false);
    expect(calls).toEqual([]);
  });

  it("follows a role change at the next roster sync", async () => {
    const { groups, member, calls, settled } = fixture();
    await groups.open({ userDid: BOB, space: STAFF, delegation: token(BOB) });
    await groups.open({ userDid: CAROL, space: MEMBERS, delegation: token(CAROL) });
    await settled();
    calls.length = 0;
    // Carol's role does not read the staff Space: the roster cannot serve
    // it, so the host is asked, and says the same.
    expect(await groups.open({ userDid: CAROL, space: STAFF, delegation: token(CAROL) })).toEqual({
      read: false,
      reason: "refused",
    });
    member(CAROL, ["member", "moderator"]);
    await groups.changed({ group: GROUP });
    calls.length = 0;
    // A new combination needs its own exact acceptance.
    expect(await groups.open({ userDid: CAROL, space: STAFF, delegation: token(CAROL) })).toMatchObject({
      read: true,
      via: "host",
    });
    await settled();
    expect(calls).toContain(`authorize ${CAROL} com.example.forum/staff`);
    member(BOB, ["member"]);
    await groups.changed({ group: GROUP });
    later(6 * MINUTE); // past the host's own grant for the staff Space
    await groups.changed({ group: GROUP });
    expect((await groups.open({ userDid: BOB, space: STAFF, delegation: token(BOB) })).read).toBe(false);
  });

  it.each([false, true])("never joins a new role to a policy tightened earlier (known person: %s)", async known => {
    const { groups, put, member, sync, spaces } = fixture();
    await groups.open({ userDid: ALICE, space: STAFF, delegation: token(ALICE) });
    if (known) await groups.open({ userDid: CAROL, space: MEMBERS, delegation: token(CAROL) });
    put(STAFF, GROUP, "com.atproto.space.policy", "self", policy([{ role: "admin", read: true }]));
    member(CAROL, ["moderator"]);
    sync(MEMBERS);
    const input = { userDid: CAROL, space: STAFF };
    expect((await spaces.getAccess(input)).read).toBe(false);
    expect(await groups.open({ ...input, delegation: token(CAROL) })).toEqual({ read: false, reason: "refused" });
    expect((await spaces.getAccess(input)).read).toBe(false);
  });

  it("does not combine an old role with a newly permissive policy", async () => {
    const { groups, put, member, sync } = fixture();
    await groups.open({ userDid: CAROL, space: MEMBERS, delegation: token(CAROL) });
    await groups.open({ userDid: ALICE, space: STAFF, delegation: token(ALICE) });
    member(CAROL, ["other"]);
    put(STAFF, GROUP, "com.atproto.space.policy", "self", policy([{ role: "member", read: true }]));
    sync(STAFF);
    expect((await groups.open({ userDid: CAROL, space: STAFF })).read).toBe(false);
  });

  it("does not let a live grant outvote a synced removal or a dirty policy", async () => {
    const { groups, spaces, stalled, put, remove, sync, grants } = fixture();
    const input = { userDid: BOB, space: STAFF };
    await groups.open({ ...input, delegation: token(BOB) });
    expect(grants.has(`${BOB} ${STAFF}`)).toBe(true);
    remove(MEMBERS, GROUP, "org.atgrp.membership", BOB);
    sync(MEMBERS);
    expect((await spaces.getAccess(input)).read).toBe(false);
    await groups.open({ userDid: ALICE, space: STAFF, delegation: token(ALICE) });
    stalled.add(STAFF);
    put(STAFF, GROUP, "com.atproto.space.policy", "self", policy([]));
    await groups.changed({ group: GROUP, space: STAFF });
    expect((await spaces.getAccess({ userDid: ALICE, space: STAFF })).read).toBe(false);
  });

  it("retains imported exceptions only for their own exact live lease", async () => {
    const { groups, exceptions, grants } = fixture();
    await groups.open({ userDid: ALICE, space: MEMBERS, delegation: token(ALICE) });
    exceptions.add(`${ERIN} ${STAFF}`);
    const input = { userDid: ERIN, space: STAFF };
    expect((await groups.open({ ...input, delegation: token(ERIN) })).read).toBe(true);
    expect((await groups.open(input)).read).toBe(true);
    grants.clear();
    expect((await groups.open(input)).read).toBe(false);
  });

  it("retries an unfinished roster refresh despite a live members lease", async () => {
    const { groups, stalled, grants, calls } = fixture();
    const input = { userDid: CAROL, space: MEMBERS, delegation: token(CAROL) };
    await groups.open(input);
    later(6 * MINUTE);
    stalled.add(MEMBERS);
    expect((await groups.open(input)).read).toBe(false);
    expect(grants.get(`${CAROL} ${MEMBERS}`)).toBeGreaterThan(Date.now());
    stalled.clear();
    calls.length = 0;
    expect((await groups.open(input)).read).toBe(true);
    expect(calls).toEqual([`authorize ${CAROL} org.atgrp.members/self`]);
  });

  it("follows a policy switch between private and public", async () => {
    const { groups, put, settled, calls } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    expect(await groups.open({ space: FORUM })).toEqual({ read: false, reason: "refused" });
    put(FORUM, GROUP, "com.atproto.space.policy", "self", policy([{ role: "member", read: true }], true));
    await groups.changed({ group: GROUP, space: FORUM });
    expect(await groups.open({ space: FORUM })).toEqual({ read: true, via: "public" });
    // A signed-in stranger reads it too, as themself, by the host's word.
    expect(await groups.open({ userDid: ERIN, space: FORUM, delegation: token(ERIN) })).toMatchObject({
      read: true,
      via: "host",
    });
    // Private to moderators only: a member loses it at the sync.
    put(FORUM, GROUP, "com.atproto.space.policy", "self", policy([{ role: "moderator", read: true }]));
    await groups.changed({ group: GROUP, space: FORUM });
    later(6 * MINUTE);
    await groups.changed({ group: GROUP });
    calls.length = 0;
    expect((await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).read).toBe(false);
    expect((await groups.open({ userDid: BOB, space: FORUM, delegation: token(BOB) })).read).toBe(true);
  });

  it("drops everything at once when the application removes someone itself", async () => {
    const { groups, calls, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    await groups.removed({ userDid: CAROL, group: GROUP });
    calls.length = 0;
    expect((await groups.open({ userDid: CAROL, space: FORUM })).read).toBe(false);
    expect(await groups.groups({ userDid: CAROL })).toEqual([]);
  });

  it("does not count the roster fresh when a pass could not read the group's own repo", async () => {
    const { groups, member, remove, sync, failing, calls, settled } = fixture();
    member(DAVE, ["member"]);
    await groups.open({ userDid: DAVE, space: FORUM, delegation: token(DAVE) });
    await settled();
    remove(MEMBERS, GROUP, "org.atgrp.membership", DAVE);
    later(6 * MINUTE);
    failing.add(MEMBERS);
    // A scheduled pass finishes without the group's repo.
    sync(MEMBERS);
    expect((await groups.open({ userDid: DAVE, space: FORUM })).read).toBe(false);
    expect((await groups.standing({ userDid: DAVE, group: GROUP }))?.fresh).toBe(false);
    // So does a visit: the host accepts Alice, the roster does not arrive.
    expect(await groups.open({ userDid: ALICE, space: FORUM, delegation: token(ALICE) })).toMatchObject({
      read: false,
      reason: "unavailable",
    });
    await settled();
    expect((await groups.open({ userDid: DAVE, space: FORUM })).read).toBe(false);
    // Nor a sync after a write.
    await groups.changed({ group: GROUP });
    expect((await groups.open({ userDid: DAVE, space: FORUM })).read).toBe(false);
    calls.length = 0;
    expect(await groups.open({ userDid: DAVE, space: FORUM, delegation: token(DAVE) })).toEqual({
      read: false,
      reason: "refused",
    });
    expect(calls[0]).toBe(`authorize ${DAVE} org.atgrp.members/self`);
  });

  it.each(["out of time", "busy"])(
    "does not count the roster fresh after passes that ended unfinished (%s), however many",
    async () => {
      const { groups, member, remove, sync, stalled, settled } = fixture();
      member(DAVE, ["member"]);
      await groups.open({ userDid: DAVE, space: FORUM, delegation: token(DAVE) });
      await settled();
      remove(MEMBERS, GROUP, "org.atgrp.membership", DAVE);
      stalled.add(MEMBERS);
      for (let pass = 0; pass < 4; pass++) {
        later(6 * MINUTE);
        // A scheduled pass, a visit by someone else, a sync after a write:
        // each ends without the group's repo read to the end.
        sync(MEMBERS);
        expect((await groups.open({ userDid: DAVE, space: FORUM })).read).toBe(false);
        await groups.open({ userDid: ALICE, space: FORUM, delegation: token(ALICE) });
        await settled();
        expect((await groups.open({ userDid: DAVE, space: FORUM })).read).toBe(false);
        await groups.changed({ group: GROUP });
        expect((await groups.open({ userDid: DAVE, space: FORUM })).read).toBe(false);
        expect((await groups.standing({ userDid: DAVE, group: GROUP }))?.fresh).toBe(false);
      }
      // The pass that does finish is what counts.
      stalled.clear();
      await groups.changed({ group: GROUP });
      expect(await groups.standing({ userDid: DAVE, group: GROUP })).toMatchObject({
        member: false,
        fresh: true,
      });
    },
  );

  it("does not serve a stored policy as current after passes that ended unfinished", async () => {
    const { groups, put, stalled, calls, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    put(FORUM, GROUP, "com.atproto.space.policy", "self", policy([{ role: "moderator", read: true }]));
    stalled.add(FORUM);
    later(6 * MINUTE);
    await groups.changed({ group: GROUP, space: FORUM });
    await groups.changed({ group: GROUP });
    calls.length = 0;
    // The forum never counted as checked: the host is asked behind the page.
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    expect(calls).toContain(`authorize ${CAROL} com.example.forum/self`);
    expect((await groups.open({ userDid: CAROL, space: FORUM })).read).toBe(false);
  });

  it("remembers a refusal on a visit where the host was asked directly", async () => {
    const { groups, put, stalled, failing, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    put(FORUM, GROUP, "com.atproto.space.policy", "self", policy([{ role: "moderator", read: true }]));
    later(6 * MINUTE);
    // A new role requires the host to decide the forum again. The forum
    // itself cannot be synced for now.
    put(MEMBERS, GROUP, "org.atgrp.membership", CAROL, { roles: ["member", "other"] });
    failing.add(FORUM);
    expect(await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).toEqual({
      read: false,
      reason: "refused",
    });
    // The roster is back, the stored policy still the old one.
    stalled.clear();
    await groups.changed({ group: GROUP });
    expect((await groups.standing({ userDid: CAROL, group: GROUP }))?.fresh).toBe(true);
    expect((await groups.open({ userDid: CAROL, space: FORUM })).read).toBe(false);
    expect((await groups.open({ userDid: CAROL, space: MEMBERS })).read).toBe(true);
  });

  it("withholds a stale Space when the visitor's delegation cannot be minted", async () => {
    const { groups, sync, grants, calls, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    later(6 * MINUTE);
    grants.clear();
    sync(MEMBERS);
    calls.length = 0;
    expect(
      await groups.open({
        userDid: CAROL,
        space: FORUM,
        delegation: async () => {
          throw Object.assign(new Error("expired"), { status: 401 });
        },
      }),
    ).toMatchObject({ read: false, reason: "reauthorize" });
    await settled();
    expect(calls).toEqual([]);
  });

  it("stops serving a Space to someone its host refused, and keeps them in the group", async () => {
    const { groups, put, failing, calls, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await groups.open({ userDid: BOB, space: FORUM, delegation: token(BOB) });
    await settled();
    // Tightened elsewhere; the stored policy still lets members read.
    put(FORUM, GROUP, "com.atproto.space.policy", "self", policy([{ role: "moderator", read: true }]));
    later(6 * MINUTE);
    failing.add(FORUM); // and the forum cannot be synced for now
    expect((await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).read).toBe(false);
    await settled();
    // The host refused her before release: the group tries to sync it.
    expect(calls).toContain("sync com.example.forum/self");
    for (let visit = 0; visit < 2; visit++)
      expect(await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).toEqual({
        read: false,
        reason: "refused",
      });
    expect((await groups.open({ userDid: CAROL, space: FORUM })).read).toBe(false);
    // Still a member: no second proof needed for the rest of the group.
    expect(await groups.groups({ userDid: CAROL })).toEqual([GROUP]);
    calls.length = 0;
    expect((await groups.open({ userDid: CAROL, space: MEMBERS, delegation: token(CAROL) })).read).toBe(true);
    expect(calls).toEqual([]);
    // Loosened again: a verified refresh and the host's yes lift it.
    failing.clear();
    put(FORUM, GROUP, "com.atproto.space.policy", "self", policy([{ role: "member", read: true }]));
    expect((await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) })).via).toBe("host");
    await settled();
    later(6 * MINUTE);
    await groups.changed({ group: GROUP });
    expect((await groups.open({ userDid: CAROL, space: FORUM })).read).toBe(false);
  });

  it("syncs a tightened Space as soon as its host refuses someone", async () => {
    const { groups, member, put, settled } = fixture();
    member(DAVE, ["member"]);
    for (const userDid of [CAROL, DAVE])
      await groups.open({ userDid, space: FORUM, delegation: token(userDid) });
    await settled();
    put(FORUM, GROUP, "com.atproto.space.policy", "self", policy([{ role: "moderator", read: true }]));
    later(6 * MINUTE);
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    // The new policy is here: the roster says no to every other member too.
    expect((await groups.standing({ userDid: DAVE, group: GROUP }))?.fresh).toBe(true);
    expect((await groups.open({ userDid: DAVE, space: FORUM })).read).toBe(false);
  });

  it("never substitutes a public grant for missing personal consent", async () => {
    const { groups, settled } = fixture();
    await groups.open({ userDid: ALICE, space: FORUM, delegation: token(ALICE) });
    await groups.open({ space: META });
    await settled();
    const broken = (error: unknown) => async () => {
      throw error;
    };
    const expired = Object.assign(new Error("ScopeMissing"), { status: 403 });
    expect(await groups.open({ userDid: CAROL, space: META, delegation: broken(expired) })).toEqual({
      read: false,
      reason: "reauthorize",
    });
    expect(await groups.open({ userDid: CAROL, space: FORUM, delegation: broken(expired) })).toEqual({
      read: false,
      reason: "reauthorize",
    });
    expect(await groups.open({ userDid: CAROL, space: FORUM, delegation: broken(new TypeError("fetch failed")) })).toEqual({
      read: false,
      reason: "unavailable",
    });
    expect(
      await groups.open({ userDid: CAROL, space: FORUM, delegation: broken(Object.assign(new Error("Busy"), { status: 503 })) }),
    ).toEqual({ read: false, reason: "unavailable" });
  });

  it("writes a visit down only once access is granted, and only for a group's Space", async () => {
    const made = fixture({ delegation: async ({ did, space }) => `token ${did} ${space}` });
    const own = vi.fn(async () => ({ userDid: ERIN, delegation: "own" }));
    const renew = (space: string) =>
      made.extended.renewCredential!({ space, authorityDid: GROUP }, { env: made.env as never });
    await made.groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await made.settled();
    later(23 * HOUR);
    // Someone the host refuses, and nobody at all, do not keep it warm.
    expect((await made.groups.open({ userDid: ERIN, space: FORUM, delegation: token(ERIN) })).read).toBe(false);
    expect((await made.groups.open({ space: FORUM })).read).toBe(false);
    later(2 * HOUR);
    expect(await renew(FORUM)).toBeNull();
    // A Space that is no group's stays the application's own to renew.
    const circle = "at:space/did:plc:erin/com.example.circle/self";
    const index = createGroupsIndex({ hosts: [HOST], delegation: async () => "token" });
    const extended = index.extend({
      projection: { namespace: "com.example", collections: {} },
      spaceTypes: {},
      service: { endpoint: "https://app.example", audience: "did:web:app.example#spaces" },
      renewCredential: own,
    } as unknown as SpacesWorkerOptions);
    index.attach({ integrated: () => made.spaces });
    expect((await index.integrated(made.env as never, made.ctx).open({ userDid: ERIN, space: circle })).read).toBe(false);
    expect(
      await extended.renewCredential!({ space: circle, authorityDid: ERIN }, { env: made.env as never }),
    ).toEqual({ userDid: ERIN, delegation: "own" });
  });
});

describe("local views", () => {
  it("gives each person the standing the host would", async () => {
    const { groups } = fixture();
    expect(await groups.standing({ userDid: ALICE, group: GROUP })).toBeNull();
    await groups.open({ userDid: ALICE, space: MEMBERS, delegation: token(ALICE) });
    expect(await groups.standing({ userDid: ALICE, group: GROUP })).toEqual({
      member: true,
      roles: ["admin", "member"],
      actions: ["admit", "eject", "group.configure", "invite", "mod.read", "mod.resolve", "role.assign"],
      fresh: true,
    });
    expect(await groups.standing({ userDid: BOB, group: GROUP })).toMatchObject({
      roles: ["moderator", "member"],
      actions: ["eject", "mod.read", "mod.resolve"],
    });
    expect(await groups.standing({ userDid: ERIN, group: GROUP })).toMatchObject({ member: false });
    later(6 * MINUTE);
    expect(await groups.standing({ userDid: CAROL, group: GROUP })).toMatchObject({
      member: true,
      fresh: false,
    });
  });

  it("reads info and the roster as the visitor, and not for a stranger", async () => {
    const { groups, put, source } = fixture();
    put(MEMBERS, BOB, "org.atgrp.confirmation", "self", { createdAt: "2026-01-01T00:00:00Z" });
    // Even a row returned by the group filter must name the group as writer in its URI.
    put(MEMBERS, BOB, "org.atgrp.membership", ERIN, { roles: ["admin"], createdAt: "2026-01-01T00:00:00Z" });
    source.get(MEMBERS)!.at(-1)!.did = GROUP;
    await groups.open({ userDid: ALICE, space: MEMBERS, delegation: token(ALICE) });
    await groups.open({ userDid: ALICE, space: META, delegation: token(ALICE) });
    expect(await groups.info({ userDid: ALICE, group: GROUP })).toMatchObject({
      did: GROUP,
      name: "Riders",
      publicRead: true,
    });
    const roster = await groups.roster({ userDid: ALICE, group: GROUP });
    expect(roster?.members.map((member) => member.did).sort()).toEqual([ALICE, BOB, CAROL]);
    expect(roster?.members.filter((member) => member.confirmed).map((member) => member.did)).toEqual([BOB]);
    expect(roster?.roles.map((role) => role.id).sort()).toEqual(["admin", "member", "moderator"]);
    expect(await groups.roster({ userDid: ERIN, group: GROUP })).toBeNull();
    expect(await groups.info({ userDid: ERIN, group: GROUP })).toBeNull();
    // The meta Space is public: anyone, once the host said so.
    expect((await groups.open({ space: META })).via).toBe("public");
    expect((await groups.info({ group: GROUP }))?.name).toBe("Riders");
  });

  it("hides what the group took down, and shows it again when the label goes", async () => {
    const { groups, put, remove, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    const post = { uri: `${FORUM}/${CAROL}/com.example.post/one`, did: CAROL, cid: "cid-1" };
    const other = { uri: `${FORUM}/${BOB}/com.example.post/two`, did: BOB, cid: "cid-2" };
    expect(withoutTakenDown([post, other], await groups.takedowns({ space: FORUM }))).toHaveLength(2);
    put(FORUM, GROUP, "com.atproto.label.record", "l1", { uri: post.uri, val: "!takedown", cts: "2026-12-14T00:00:00Z" });
    await groups.changed({ group: GROUP, space: FORUM });
    expect(withoutTakenDown([post, other], await groups.takedowns({ space: FORUM }))).toEqual([other]);
    // An account taken down in the members Space is gone from every Space.
    put(MEMBERS, GROUP, "com.atproto.label.record", "l2", { uri: BOB, val: "!takedown", cts: "2026-12-14T00:00:00Z" });
    await groups.changed({ group: GROUP });
    expect(withoutTakenDown([post, other], await groups.takedowns({ space: FORUM }))).toEqual([]);
    remove(FORUM, GROUP, "com.atproto.label.record", "l1");
    remove(MEMBERS, GROUP, "com.atproto.label.record", "l2");
    await groups.changed({ group: GROUP });
    await groups.changed({ group: GROUP, space: FORUM });
    expect(withoutTakenDown([post, other], await groups.takedowns({ space: FORUM }))).toHaveLength(2);
  });

  it.each([false, true])("hides everything on a label failure (later page: %s)", async laterPage => {
    const { groups, spaces } = fixture();
    await groups.open({ userDid: BOB, space: FORUM, delegation: token(BOB) });
    const list = spaces.listSpaceRecords;
    spaces.listSpaceRecords = async input => {
      if (input.space !== MEMBERS) return list(input);
      if (laterPage && !input.cursor) return { records: [], references: {}, cursor: "next" };
      throw failure("Storage", "unavailable");
    };
    expect((await groups.takedowns({ space: FORUM })).hidesAccount(BOB)).toBe(true);
    expect((await groups.takedowns({ space: FORUM, signedOut: true })).empty).toBe(true);
  });

  it("reads every label, and hides everything rather than miss one", async () => {
    const { groups, put, source, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    const post = { uri: `${FORUM}/${CAROL}/com.example.post/one`, did: CAROL, cid: "cid-1" };
    const other = { uri: `${FORUM}/${BOB}/com.example.post/two`, did: BOB, cid: "cid-2" };
    const label = (rkey: string, value: object): Row => ({
      uri: `${FORUM}/${GROUP}/com.atproto.label.record/${rkey}`,
      did: GROUP,
      cid: rkey,
      value: { $type: "com.atproto.label.record", cts: "2026-12-14T00:00:00Z", ...value },
    });
    const rows = source.get(FORUM)!;
    for (let i = 0; i < 1200; i++) rows.push(label(`h${i}`, { uri: other.uri, val: "!hide" }));
    put(FORUM, GROUP, "com.atproto.label.record", "last", { uri: post.uri, val: "!takedown", cts: "2026-12-14T00:00:00Z" });
    await groups.changed({ group: GROUP, space: FORUM });
    expect(withoutTakenDown([post, other], await groups.takedowns({ space: FORUM }))).toEqual([other]);
    // More labels than are ever read: nothing is shown.
    for (let i = 0; i < 9000; i++) source.get(FORUM)!.push(label(`x${i}`, { uri: other.uri, val: "!hide" }));
    await groups.changed({ group: GROUP, space: FORUM });
    const taken = await groups.takedowns({ space: FORUM });
    expect(taken.empty).toBe(false);
    expect(taken.hidesAccount(BOB)).toBe(true);
    expect(withoutTakenDown([post, other], taken)).toEqual([]);
  });
});

describe("writes nudge the index", () => {
  it("fences an authorization completing after local removal", async () => {
    const { groups, spaces } = fixture();
    const authorize = spaces.authorizeSpace;
    spaces.authorizeSpace = async input => {
      const result = await authorize(input);
      if (input.space === MEMBERS) await groups.removed({ userDid: CAROL, group: GROUP });
      return result;
    };
    expect((await groups.open({ userDid: CAROL, space: MEMBERS, delegation: token(CAROL) })).read).toBe(false);
    expect(await groups.groups({ userDid: CAROL })).toEqual([]);
  });

  it("surfaces accepted removal with failed revocation and denies even without a new roster", async () => {
    const { groups, spaces, remove, stalled, grants } = fixture();
    const input = { userDid: BOB, space: STAFF };
    await groups.open({ ...input, delegation: token(BOB) });
    stalled.add(MEMBERS);
    spaces.revokeAccess = async () => { throw failure("Storage", "unavailable"); };
    const wrapped = groups.group({ did: GROUP, async removeMember() {
      remove(MEMBERS, GROUP, "org.atgrp.membership", BOB);
    } } as unknown as GroupClient);
    await expect(wrapped.removeMember(BOB)).rejects.toMatchObject({ writeAccepted: true });
    await groups.changed({ group: GROUP });
    expect(grants.has(`${BOB} ${STAFF}`)).toBe(true);
    expect((await spaces.getAccess(input)).read).toBe(false);
    expect((await groups.open(input)).read).toBe(false);
    expect((await groups.standing({ userDid: BOB, group: GROUP }))?.fresh).toBe(false);
  });

  it("syncs the members Space after a group write and forgets a removed member", async () => {
    const { groups, calls, member, remove, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    const client = groups.group({
      did: GROUP,
      async setMemberRoles(did: string, roles: string[]) {
        member(did, roles);
        return { did, roles, createdAt: "" };
      },
      async removeMember(did: string) {
        remove(MEMBERS, GROUP, "org.atgrp.membership", did);
      },
      async listInvites() {
        return { invites: [], cutOff: false };
      },
    } as unknown as GroupClient);
    calls.length = 0;
    await client.listInvites();
    expect(calls).toEqual([]);
    await client.setMemberRoles(CAROL, ["member", "moderator"]);
    expect(calls).toEqual(["sync org.atgrp.members/self"]);
    expect(await groups.standing({ userDid: CAROL, group: GROUP })).toMatchObject({
      roles: ["member", "moderator"],
    });
    await client.removeMember(CAROL);
    expect((await groups.open({ userDid: CAROL, space: FORUM })).read).toBe(false);
  });

  it("drops the host's own grants when a role is taken away", async () => {
    const { groups, member, setDown, settled } = fixture();
    const client = groups.group({
      did: GROUP,
      async setMemberRoles(did: string, roles: string[]) {
        member(did, roles);
        return { did, roles, createdAt: "" };
      },
    } as unknown as GroupClient);
    for (const userDid of [BOB, ALICE]) {
      await groups.open({ userDid, space: STAFF, delegation: token(userDid) });
      await groups.open({ userDid, space: FORUM, delegation: token(userDid) });
    }
    await settled();
    await client.setMemberRoles(BOB, ["member"]);
    expect((await groups.open({ userDid: BOB, space: STAFF })).read).toBe(false);
    // Re-establish the exact combination, even on a Space he still reads.
    expect((await groups.open({ userDid: BOB, space: FORUM })).read).toBe(false);
    expect((await groups.open({ userDid: BOB, space: FORUM, delegation: token(BOB) })).read).toBe(true);
    // The roster could not be synced after the write: what is stored is
    // from before it, and nothing is computed from that.
    setDown(true);
    await client.setMemberRoles(ALICE, ["member"]);
    expect((await groups.open({ userDid: ALICE, space: STAFF })).read).toBe(false);
    expect((await groups.standing({ userDid: ALICE, group: GROUP }))?.fresh).toBe(false);
  });

  it("does not compute a demoted person back in when the sync after the write ended unfinished", async () => {
    const { groups, member, stalled, settled } = fixture();
    const client = groups.group({
      did: GROUP,
      async setMemberRoles(did: string, roles: string[]) {
        member(did, roles);
        return { did, roles, createdAt: "" };
      },
    } as unknown as GroupClient);
    await groups.open({ userDid: BOB, space: STAFF, delegation: token(BOB) });
    await settled();
    stalled.add(MEMBERS);
    await client.setMemberRoles(BOB, ["member"]);
    expect((await groups.open({ userDid: BOB, space: STAFF })).read).toBe(false);
    expect((await groups.standing({ userDid: BOB, group: GROUP }))?.fresh).toBe(false);
    // Proving himself again does not bring the old roles back either.
    for (let visit = 0; visit < 2; visit++)
      expect(await groups.open({ userDid: BOB, space: STAFF, delegation: token(BOB) })).toEqual({
        read: false,
        reason: "unavailable",
      });
    expect((await groups.open({ userDid: BOB, space: STAFF })).read).toBe(false);
  });

  it("syncs again when the credential was the removed member's", async () => {
    const { groups, remove, revokeCredential, calls, settled } = fixture();
    await groups.open({ userDid: BOB, space: FORUM, delegation: token(BOB) });
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    const client = groups.group({
      did: GROUP,
      async removeMember(did: string) {
        remove(MEMBERS, GROUP, "org.atgrp.membership", did);
        revokeCredential();
      },
    } as unknown as GroupClient);
    calls.length = 0;
    await client.removeMember(CAROL);
    expect(calls).toEqual(["sync org.atgrp.members/self", "sync org.atgrp.members/self"]);
    expect(await groups.standing({ userDid: CAROL, group: GROUP })).toMatchObject({ member: false, fresh: true });
    expect((await groups.open({ userDid: BOB, space: FORUM })).read).toBe(true);
  });

  it("does the same for a person leaving, and never fails the write", async () => {
    const { groups, remove, setDown, settled } = fixture();
    await groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    await settled();
    const client = groups.person({
      did: CAROL,
      async leaveGroup() {
        remove(MEMBERS, GROUP, "org.atgrp.membership", CAROL);
        return "left";
      },
    } as unknown as PersonClient);
    setDown(true);
    expect(await client.leaveGroup(GROUP)).toBe("left");
    expect(await groups.groups({ userDid: CAROL })).toEqual([]);
    expect((await groups.open({ userDid: CAROL, space: FORUM })).read).toBe(false);
  });
});

describe("renewing a sync credential", () => {
  const setup = async (sessions: string[]) => {
    const made = fixture({
      delegation: async ({ did, space }) => {
        if (did === "did:plc:broken") throw new Error("session store down");
        return sessions.includes(did) ? `token ${did} ${space}` : null;
      },
    });
    for (const userDid of [CAROL, BOB, ALICE])
      await made.groups.open({ userDid, space: FORUM, delegation: token(userDid) });
    await made.groups.open({ userDid: BOB, space: STAFF, delegation: token(BOB) });
    await made.settled();
    const renew = (space: string, refused?: string[]) =>
      made.extended.renewCredential!(
        { space, authorityDid: GROUP, ...(refused ? { refused } : {}) },
        { env: made.env as never },
      );
    return { ...made, renew };
  };

  it("prefers the group's own session, then admins, then anyone whose role reads the Space", async () => {
    let { renew } = await setup([GROUP, ALICE, BOB, CAROL]);
    expect(await renew(FORUM)).toEqual({ userDid: GROUP, delegation: `token ${GROUP} ${FORUM}` });
    ({ renew } = await setup([ALICE, BOB, CAROL]));
    expect((await renew(FORUM))?.userDid).toBe(ALICE);
    ({ renew } = await setup([BOB, CAROL]));
    // Carol opened the forum first and Bob last: an admin would come first,
    // members after that in the order they were last proven.
    expect([BOB, CAROL]).toContain((await renew(FORUM))?.userDid);
    // Only a role that reads the staff Space is asked to pay for it.
    expect((await renew(STAFF))?.userDid).toBe(BOB);
    ({ renew } = await setup([CAROL]));
    expect(await renew(STAFF)).toBeNull();
    expect((await renew(FORUM))?.userDid).toBe(CAROL);
  });

  it("skips sessions that cannot be restored and returns null when none can", async () => {
    const { renew } = await setup([]);
    expect(await renew(FORUM)).toBeNull();
  });

  it("stops computing a Space for a sponsor its host refused, and tries the next", async () => {
    const { renew, groups, grants, sync } = await setup([ALICE, BOB, CAROL]);
    expect((await renew(FORUM))?.userDid).toBe(ALICE);
    const next = await renew(FORUM, [ALICE]);
    expect([BOB, CAROL]).toContain(next?.userDid);
    // With the host's grant gone too (Spaces drops it), the roster alone no
    // longer serves her that Space. The roster grant is independent.
    grants.delete(`${ALICE} ${FORUM}`);
    sync(MEMBERS);
    expect((await groups.open({ userDid: ALICE, space: FORUM })).read).toBe(false);
    expect((await groups.open({ userDid: ALICE, space: MEMBERS })).read).toBe(true);
    expect(await groups.groups({ userDid: ALICE })).toEqual([GROUP]);
    // Nor is she asked to pay for it again.
    expect([BOB, CAROL]).toContain((await renew(FORUM))?.userDid);
    expect(await renew(FORUM, [ALICE, BOB, CAROL, DAVE])).toBeNull();
    // Refused for the roster itself: no longer known here at all.
    await renew(MEMBERS, [BOB]);
    expect(await groups.groups({ userDid: BOB })).toEqual([]);
  });

  it("forgets what someone was refused when they are removed, and a Space only once it is gone", async () => {
    const { renew, groups, setGone } = await setup([CAROL]);
    expect(await renew(FORUM, [CAROL])).toBeNull();
    expect(await renew(FORUM)).toBeNull();
    await groups.removed({ userDid: CAROL, group: GROUP });
    await groups.open({ userDid: CAROL, space: MEMBERS, delegation: token(CAROL) });
    expect((await renew(FORUM))?.userDid).toBe(CAROL);
    const client = groups.group({ did: GROUP, async deleteSpace() {} } as unknown as GroupClient);
    setGone(false);
    await client.deleteSpace(FORUM);
    expect((await renew(FORUM))?.userDid).toBe(CAROL);
    setGone(true);
    await client.deleteSpace(FORUM);
    expect(await renew(FORUM)).toBeNull(); // no application hook: not a Space known here
  });

  it("leaves a refused group session alone for a day", async () => {
    const { renew } = await setup([GROUP, ALICE]);
    expect((await renew(MEMBERS))?.userDid).toBe(GROUP);
    expect((await renew(MEMBERS, [GROUP]))?.userDid).toBe(ALICE);
    expect((await renew(MEMBERS))?.userDid).toBe(ALICE);
    expect((await renew(META))?.userDid).toBe(GROUP);
    later(25 * HOUR);
    expect((await renew(MEMBERS))?.userDid).toBe(GROUP);
  });

  it("lets a content Space go idle a day after it was last opened, the roster after a week", async () => {
    const { renew } = await setup([ALICE]);
    later(23 * HOUR);
    expect((await renew(FORUM))?.userDid).toBe(ALICE);
    later(2 * HOUR);
    expect(await renew(FORUM)).toBeNull();
    expect((await renew(MEMBERS))?.userDid).toBe(ALICE);
    expect((await renew(META))?.userDid).toBe(ALICE);
    later(7 * 24 * HOUR);
    expect(await renew(MEMBERS)).toBeNull();
  });

  it("takes the warm limits from settings and wakes a Space when it is opened again", async () => {
    const made = fixture({
      contentWarmMs: HOUR,
      membersWarmMs: 2 * HOUR,
      delegation: async ({ did, space }) => `token ${did} ${space}`,
    });
    const renew = (space: string) =>
      made.extended.renewCredential!({ space, authorityDid: GROUP }, { env: made.env as never });
    await made.groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    later(90 * MINUTE);
    expect(await renew(FORUM)).toBeNull();
    expect(await renew(MEMBERS)).not.toBeNull();
    await made.groups.open({ userDid: CAROL, space: FORUM, delegation: token(CAROL) });
    expect(await renew(FORUM)).not.toBeNull();
  });

  it("leaves a Space it never opened to the application's own hook", async () => {
    const net = network();
    const own = vi.fn(async () => ({ userDid: ERIN, delegation: "own" }));
    const index = createGroupsIndex({ hosts: [HOST] });
    const extended = index.extend({
      projection: { namespace: "com.example", collections: {} },
      spaceTypes: {},
      service: { endpoint: "https://app.example", audience: "did:web:app.example#spaces" },
      renewCredential: own,
    } as unknown as SpacesWorkerOptions);
    index.attach({ integrated: () => net.spaces });
    expect(
      await extended.renewCredential!(
        { space: "at:space/did:plc:erin/com.example.circle/self", authorityDid: ERIN },
        { env: net.env as never },
      ),
    ).toEqual({ userDid: ERIN, delegation: "own" });
  });
});

describe("what is added to the application's Spaces options", () => {
  it("merges collections, schemas and Space types, and bounds the read grant of group Spaces only", () => {
    const { extended, index } = fixture({
      rosterMaxAgeMs: 2 * MINUTE,
      delegation: async () => null,
    });
    expect(Object.keys(extended.projection.collections)).toContain("groupMembership");
    expect(Object.keys(extended.spaceTypes).sort()).toEqual(["com.example.forum", "org.atgrp.members", "org.atgrp.meta"]);
    // The application's own Spaces keep the application's grant length.
    expect(extended.accessLeaseMs).toBeUndefined();
    for (const type of [...Object.values(extended.spaceTypes), index.contentType(["com.example.post"])])
      expect(type.accessLeaseMs).toBe(2 * MINUTE);
    expect(extended.renewCredentialAttempts).toBe(5);
    expect(index.contentType(["com.example.post"]).collections).toEqual([
      "com.example.post",
      "com.atproto.space.policy",
      "com.atproto.label.record",
    ]);
    const base = {
      projection: { namespace: "com.example", collections: {} },
      spaceTypes: {},
      service: { endpoint: "https://app.example", audience: "did:web:app.example#spaces" },
    } as unknown as SpacesWorkerOptions;
    expect(index.extend({ ...base, accessLeaseMs: 15 * MINUTE }).accessLeaseMs).toBe(15 * MINUTE);
  });

  it("adds no renewal when the application can restore no session", () => {
    const { extended } = fixture();
    expect(extended.renewCredential).toBeUndefined();
    expect(extended.renewCredentialAttempts).toBeUndefined();
  });

  it("takes no more sponsors than Spaces lets one renewal try", () => {
    expect(() => createGroupsIndex({ hosts: [HOST], maxSponsors: 20 })).toThrow("maxSponsors");
    expect(createGroupsIndex({ hosts: [HOST], maxSponsors: 19, delegation: async () => null }).extend({
      projection: { namespace: "com.example", collections: {} },
      spaceTypes: {},
      service: { endpoint: "https://app.example", audience: "did:web:app.example#spaces" },
    } as unknown as SpacesWorkerOptions).renewCredentialAttempts).toBe(20);
  });

  it("ships every schema its records refer to", () => {
    const ids = new Set(groupLexicons.map((lexicon) => (lexicon as { id: string }).id));
    const missing = new Set<string>();
    const walk = (value: unknown) => {
      if (Array.isArray(value)) return value.forEach(walk);
      if (!value || typeof value !== "object") return;
      for (const [key, inner] of Object.entries(value)) {
        const refs = key === "ref" ? [inner] : key === "refs" ? (inner as unknown[]) : [];
        for (const ref of refs) {
          const id = String(ref).split("#")[0];
          if (id && !ids.has(id)) missing.add(id);
        }
        walk(inner);
      }
    };
    walk(groupLexicons);
    expect([...missing]).toEqual([]);
    // Every projected collection has its schema.
    for (const { collection } of Object.values(groupCollections)) expect(ids).toContain(collection);
  });

  it("quarantines the entire group after a move between approved origins", async () => {
    const other = "https://other.example";
    const { index, env } = fixture({ hosts: [HOST, other] });
    const db = env.DB as never;
    const members = index.spaceTypes["org.atgrp.members"];
    const staff = index.contentType([]);
    expect(await members.allowHost!(GROUP, HOST, db)).toBe(true);
    expect(await staff.allowStored!(GROUP, STAFF, db, false)).toBe(true);
    expect(await staff.allowHost!(GROUP, other, db)).toBe(false);
    expect(await members.allowStored!(GROUP, MEMBERS, db, false)).toBe(false);
    expect(await staff.allowStored!(GROUP, STAFF, db, true)).toBe(false);
    expect(await members.allowHost!(GROUP, HOST, db)).toBe(false);
  });

  it("never delegates a group denial to an app fallback", async () => {
    const { index, extended, env } = fixture();
    const fallback = vi.fn(() => true);
    const options: SpacesWorkerOptions = index.extend({ ...extended, localAccess: fallback });
    const input = { userDid: ERIN, spaceUri: STAFF, spaceType: "com.example.forum", authorityDid: GROUP };
    const context = { env: env as never, db: env.DB as never };
    expect(await options.localAccess!(input, context)).toBe(false);
    expect(fallback).not.toHaveBeenCalled();
    expect(await options.localAccess!({ ...input, spaceType: "com.app.other" }, context)).toBe(true);
  });

  it("lets only approved hosts decide, and only for a group policy", async () => {
    const { index } = fixture();
    const authority = index.spaceTypes["org.atgrp.members"].authority!;
    const input = { space: MEMBERS, spaceType: "org.atgrp.members", authorityDid: GROUP };
    expect(await authority({ ...input, host: HOST, published: { $type: "org.atgrp.policy" } })).toBe(true);
    expect(await authority({ ...input, host: "https://other.example", published: { $type: "org.atgrp.policy" } })).toBe(false);
    expect(await authority({ ...input, host: HOST, published: null })).toBe(false);
  });
});
