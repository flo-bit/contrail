// Reads over the real Spaces runtime: one authorization for several reads,
// and nothing released unless the same authorization holds again afterwards.
// Each change below lands in the middle of a read, after the first check and
// after records were already read, which is the only place a session could
// leak. `index.test.ts` keeps the rules themselves, against a stand-in.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALICE,
  BOB,
  CAROL,
  ERIN,
  FORUM,
  GROUP,
  HOST,
  MEMBERS,
  META,
  MINUTE,
  OTHER_GROUP,
  POLICY,
  POST,
  ROLE,
  STAFF,
  policy,
  reads,
  spaceOf,
  token,
  world,
  type World,
} from "./support/runtime.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

const forbidden = { code: "Forbidden", status: 403, outcome: "refused" };
const posts = `${FORUM}/${BOB}/${POST}`;

async function warm(options?: Parameters<typeof world>[0]) {
  const w = await world(options);
  for (const userDid of [ALICE, BOB]) expect((await w.visit(userDid, FORUM)).read).toBe(true);
  expect((await w.visit(ALICE, META)).read).toBe(true);
  expect((await w.visit(ALICE, STAFF)).read).toBe(true);
  w.calls.length = 0;
  return w;
}

/** Everything that takes a member's read away, or changes what it rests
 * on, while they are still allowed by something else. */
const changes: [name: string, change: (w: World, userDid: string, space: string) => Promise<unknown>, options?: Parameters<typeof world>[0]][] = [
  ["the application removes them", (w, userDid) => w.groups.removed({ userDid, group: GROUP })],
  ["their proof of membership is dropped", (w, userDid) => w.store.unprove(userDid, GROUP)],
  ["the host refuses them for the Space", (w, userDid, space) => w.store.refuse(userDid, space, Date.now())],
  ["their membership is removed from the roster", (w, userDid) => w.member(userDid, null)],
  // Still a member, still let in by the policy: other grounds all the same.
  ["their roles change", (w, userDid) => w.member(userDid, ["member", "guide"])],
  ["the Space's policy is replaced by one that still lets them in", (w, _userDid, space) => w.publish(space, ["member", "admin", "guide"])],
  ["the Space's policy stops letting them in", (w, _userDid, space) => w.publish(space, ["nobody"])],
  ["the Space's policy is no longer a group's", (w, _userDid, space) => w.put(space, GROUP, POLICY, "self", { policy: { $type: "com.atproto.memberspace.policy" } })],
  ["the application writes to the Space", (w, _userDid, space) => w.store.wrote(space, GROUP, Date.now())],
  ["the application writes to the roster", (w) => w.store.wrote(MEMBERS, GROUP, Date.now())],
  ["the Space is rediscovered into a new generation", (w, _userDid, space) => w.raw.prepare("UPDATE spaces_watches SET generation = generation + 1 WHERE space_uri = ?").bind(space).run()],
  ["the roster is rediscovered into a new generation", (w) => w.raw.prepare("UPDATE spaces_watches SET generation = generation + 1 WHERE space_uri = ?").bind(MEMBERS).run()],
  ["the Space is paused", (w, _userDid, space) => w.storage.updateWatch(w.raw, space, { status: "paused" })],
  ["the roster is paused", (w) => w.storage.updateWatch(w.raw, MEMBERS, { status: "paused" })],
  ["the group moves to a host that is not approved", (w) => w.store.pin(GROUP, "https://elsewhere.example", false)],
  ["the group moves to another approved host", (w) => w.store.pin(GROUP, "https://second.example", true)],
  ["the roster goes stale", async () => void vi.setSystemTime(Date.now() + 21_000), { rosterMaxAgeMs: 20_000 }],
  ["their proof grows older than the group is kept warm", async () => void vi.setSystemTime(Date.now() + 25_000), { rosterMaxAgeMs: MINUTE, membersWarmMs: 20_000 }],
];

describe("a session over a group Space", () => {
  it("serves a member several reads on one decision and nobody else any", async () => {
    const w = await warm();
    const read = await w.spaces.readSpace({ userDid: ALICE, space: FORUM }, async (reader) => ({
      listed: (await reader.listRecords<{ uri: string }>({ collection: POST })).records.map((row) => row.uri).sort(),
      exact: (await reader.getRecords<{ uri: string }>({ collection: POST, uris: [`${posts}/p2`] })).records[0]?.uri,
      policy: (await reader.getRecords<{ value: unknown }>({ collection: POLICY, uris: [`${FORUM}/${GROUP}/${POLICY}/self`] })).records[0]?.value,
      granted: reader.grantedAt,
    }));
    expect(read).toEqual({
      listed: [`${posts}/p1`, `${posts}/p2`, `${posts}/p3`],
      exact: `${posts}/p2`,
      policy: expect.objectContaining(policy(["member"])),
      granted: expect.any(String),
    });
    const seen = vi.fn(async () => "private");
    // Never opened it here: the roster alone is not this person's acceptance.
    await expect(w.spaces.readSpace({ userDid: CAROL, space: FORUM }, seen)).rejects.toMatchObject(forbidden);
    await expect(w.spaces.readSpace({ userDid: ERIN, space: FORUM }, seen)).rejects.toMatchObject(forbidden);
    await expect(w.spaces.readSpace({ space: FORUM }, seen)).rejects.toMatchObject(forbidden);
    // A member whose role does not read the staff Space, whatever they hold elsewhere.
    await expect(w.spaces.readSpace({ userDid: BOB, space: STAFF }, seen)).rejects.toMatchObject(forbidden);
    expect(seen).not.toHaveBeenCalled();
    expect(w.calls).toEqual([]);
  });

  for (const [name, change, options] of changes) {
    it(`releases nothing when ${name} while reading`, async () => {
      const w = await warm(options);
      let seen: string[] = [];
      const session = () =>
        w.spaces.readSpace({ userDid: ALICE, space: FORUM }, async (reader) => {
          seen = (await reader.listRecords<{ uri: string }>({ collection: POST })).records.map((row) => row.uri);
          await change(w, ALICE, FORUM);
          // Later reads of the same session are not what gives it away.
          await reader.getRecords({ collection: POST, uris: [`${posts}/p1`] }).catch(() => undefined);
          return seen;
        });
      await expect(session()).rejects.toMatchObject(forbidden);
      // The records were in hand: only the closing check kept them in.
      expect(seen).toHaveLength(3);
      // No host was asked on the way out, and nothing was written for them.
      expect(w.calls).toEqual([]);
    });
  }

  it("discards an in-flight read on direct revocation even when the roster still grants access", async () => {
    const w = await warm();
    const principal = { userDid: ALICE, space: FORUM };
    // First with a lease, then on local evidence alone. A new decision may
    // still be positive, but the result from before the revoke must not escape.
    for (const leased of [true, false]) {
      await expect(w.spaces.readSpace(principal, async (reader) => {
        expect(Boolean(reader.grantedAt)).toBe(leased);
        const page = await reader.listRecords({ collection: POST });
        await w.spaces.revokeAccess(principal);
        return page;
      })).rejects.toMatchObject(forbidden);
      expect((await w.spaces.getAccess(principal)).read).toBe(true);
    }
  });

  it("releases nothing when the host accepted them again on other evidence while reading", async () => {
    const w = await warm();
    const session = (change: () => Promise<unknown>) =>
      w.spaces.readSpace({ userDid: ALICE, space: FORUM }, async (reader) => {
        const page = await reader.listRecords({ collection: POST });
        await change();
        return page.records.length;
      });
    // Her roles changed and, in another tab, the host let her in again: she
    // may read at the end as she might at the start, on different grounds.
    await expect(
      session(async () => {
        await w.member(ALICE, ["member", "guide"]);
        expect((await w.visit(ALICE, FORUM)).read).toBe(true);
      }),
    ).rejects.toMatchObject(forbidden);
    expect(w.calls).toEqual([`authorize ${ALICE} org.atgrp.members/self`, `authorize ${ALICE} com.example.forum/self`]);
    // The same for a new policy she was accepted on meanwhile.
    await expect(
      session(async () => {
        await w.publish(FORUM, ["member", "guide"]);
        expect((await w.visit(ALICE, FORUM)).read).toBe(true);
      }),
    ).rejects.toMatchObject(forbidden);
    // Removed and let back in: a new epoch, though roster and policy read the same.
    await expect(
      session(async () => {
        await w.groups.removed({ userDid: ALICE, group: GROUP });
        expect((await w.visit(ALICE, FORUM)).read).toBe(true);
      }),
    ).rejects.toMatchObject(forbidden);
    // Accepted again on exactly what she was read on: nothing changed.
    await expect(session(async () => void (await w.visit(ALICE, FORUM)))).resolves.toBe(3);
  });

  it("is not disturbed by what does not touch this person's access", async () => {
    const w = await warm();
    const read = await w.spaces.readSpace({ userDid: ALICE, space: FORUM }, async (reader) => {
      const page = await reader.listRecords({ collection: POST });
      await w.member(CAROL, ["member", "guide"]);
      await w.groups.removed({ userDid: BOB, group: GROUP });
      await w.put(FORUM, BOB, POST, "p4", { text: "written meanwhile" });
      await w.store.refuse(BOB, FORUM, Date.now());
      return page.records.length;
    });
    expect(read).toBe(3);
  });

  it("holds each person and each group to their own evidence", async () => {
    const w = await warm();
    // A second group on the same host and in the same database.
    const members = spaceOf(OTHER_GROUP, "org.atgrp.members");
    const forum = spaceOf(OTHER_GROUP, "com.example.forum");
    await w.store.pin(OTHER_GROUP, HOST, true);
    await w.publish(members, ["member"]);
    await w.publish(forum, ["member"]);
    await w.put(members, OTHER_GROUP, ROLE, "member", { default: true });
    await w.member(ERIN, ["member"], OTHER_GROUP);
    await w.put(forum, ERIN, POST, "x1", { text: "the other group's" });
    expect((await w.visit(ERIN, forum)).read).toBe(true);
    const count = (userDid: string, space: string) =>
      w.spaces.readSpace({ userDid, space }, async (reader) => (await reader.listRecords({ collection: POST })).records.length);
    await expect(count(ERIN, forum)).resolves.toBe(1);
    await expect(count(ALICE, forum)).rejects.toMatchObject(forbidden);
    await expect(count(ERIN, FORUM)).rejects.toMatchObject(forbidden);
    // Removing one group's member, or quarantining one group, leaves the other.
    await w.groups.removed({ userDid: ALICE, group: GROUP });
    await w.store.pin(GROUP, "https://elsewhere.example", false);
    await expect(count(ERIN, forum)).resolves.toBe(1);
    await expect(count(BOB, FORUM)).rejects.toMatchObject(forbidden);
    // A quarantined group's own reads stop too.
    await expect(count(GROUP, FORUM)).rejects.toMatchObject(forbidden);
  });

  it("does not let a live grant stand in for the roster and the policy", async () => {
    const w = await warm();
    const count = () =>
      w.spaces.readSpace({ userDid: BOB, space: FORUM }, async (reader) => (await reader.listRecords({ collection: POST })).records.length);
    await expect(count()).resolves.toBe(3);
    // Removed at the host and in the synced roster; the grant it issued five
    // minutes ago is still live.
    await w.member(BOB, null);
    expect((await w.raw.prepare("SELECT COUNT(*) AS n FROM spaces_access_leases WHERE user_did = ? AND expires_at > ?").bind(BOB, Date.now()).first<{ n: number }>())?.n).toBeGreaterThan(0);
    await expect(count()).rejects.toMatchObject(forbidden);
    expect(await w.spaces.getAccess({ userDid: BOB, space: FORUM })).toEqual({ read: false });
  });

  it("serves an exception the host imported only while that person's own grant is live", async () => {
    const w = await warm();
    // Erin is in no roster; the host lets her into the forum all the same.
    w.host.exceptions.add(`${ERIN} ${FORUM}`);
    expect(await w.visit(ERIN, FORUM)).toMatchObject({ read: true, as: ERIN, via: "host" });
    const count = () =>
      w.spaces.readSpace({ userDid: ERIN, space: FORUM }, async (reader) => (await reader.listRecords({ collection: POST })).records.length);
    await expect(count()).resolves.toBe(3);
    // The grant lapses in the middle: an exception is never computed.
    await expect(
      w.spaces.readSpace({ userDid: ERIN, space: FORUM }, async (reader) => {
        const page = await reader.listRecords({ collection: POST });
        await w.raw.prepare("UPDATE spaces_access_leases SET expires_at = ? WHERE user_did = ?").bind(Date.now() - 1, ERIN).run();
        return page;
      }),
    ).rejects.toMatchObject(forbidden);
    await expect(count()).rejects.toMatchObject(forbidden);
  });
});

describe("a session without a person", () => {
  async function open() {
    const w = await warm();
    await w.publish(META, ["member"], true);
    expect(await w.groups.open({ space: META })).toEqual({ read: true, via: "public" });
    const anyone = (change?: () => Promise<unknown>) =>
      w.spaces.readSpace({ space: META }, async (reader) => {
        const page = await reader.listRecords({ collection: "org.atgrp.about" });
        await change?.();
        return page.records.length;
      });
    await expect(anyone()).resolves.toBe(1);
    return { w, anyone };
  }

  it("is released only while nothing the application wrote is waiting for a sync", async () => {
    const { w, anyone } = await open();
    // The stored copy is not the Space now, for anyone, until a sync that
    // started after the write has finished.
    await expect(anyone(() => w.store.wrote(META, GROUP, Date.now()))).rejects.toMatchObject(forbidden);
    await expect(anyone()).rejects.toMatchObject(forbidden);
    await w.groups.changed({ group: GROUP, space: META });
    await expect(anyone()).resolves.toBe(1);
  });

  it("is released only on the approved public edition it began with", async () => {
    const { w, anyone } = await open();
    await expect(
      anyone(() => w.raw.prepare("UPDATE spaces_direct_grants SET edition = 'another'").run()),
    ).rejects.toMatchObject(forbidden);
    // The replacement is an approved edition of its own.
    await expect(anyone()).resolves.toBe(1);
    await expect(anyone(() => w.storage.updateWatch(w.raw, META, { status: "paused" }))).rejects.toMatchObject(forbidden);
    await expect(anyone()).rejects.toMatchObject(forbidden);
  });

  it("is not released for a group quarantined while it was read", async () => {
    const { w, anyone } = await open();
    await expect(anyone(() => w.store.pin(GROUP, "https://elsewhere.example", false))).rejects.toMatchObject(forbidden);
    await expect(anyone()).rejects.toMatchObject(forbidden);
    expect(await w.groups.info({ group: GROUP })).toBeNull();
  });
});

describe("the group views, each one session", () => {
  const views: [name: string, statement: RegExp, read: (w: World) => Promise<unknown>][] = [
    ["roster", reads("groupMembership"), (w) => w.groups.roster({ userDid: ALICE, group: GROUP })],
    ["info", reads("groupAbout"), (w) => w.groups.info({ userDid: ALICE, group: GROUP })],
    ["exact records", reads("post"), (w) => w.spaces.getSpaceRecords({ userDid: ALICE, space: FORUM, collection: POST, uris: [`${posts}/p1`] }).catch((error: { code?: string }) => (error.code === "Forbidden" ? null : Promise.reject(error)))],
  ];
  const targets: Record<string, string> = { roster: MEMBERS, info: META, "exact records": FORUM };

  for (const [view, statement, read] of views) {
    it(`${view}: answers a member`, async () => {
      const w = await warm();
      expect(await read(w)).toBeTruthy();
      expect(w.calls).toEqual([]);
    });
    for (const [name, change, options] of changes) {
      it(`${view}: nothing when ${name} while reading`, async () => {
        const w = await warm(options);
        // Right after the first records of the view were read.
        w.during(statement, () => change(w, ALICE, targets[view]));
        expect(await read(w)).toBeNull();
        expect(w.idle()).toBe(true);
        expect(w.calls).toEqual([]);
      });
    }
  }

  it("roster and roles: what the members Space holds, for a member only", async () => {
    const w = await warm();
    const roster = await w.groups.roster({ userDid: ALICE, group: GROUP });
    expect(roster?.members.map((member) => member.did).sort()).toEqual([ALICE, BOB, CAROL]);
    expect(roster?.cutOff).toBe(false);
    const roles = await w.groups.roles({ userDid: ALICE, group: GROUP });
    expect(roles).toEqual(roster?.roles);
    expect(roles?.map((role) => role.id).sort()).toEqual(["admin", "member"]);
    for (const userDid of [ERIN, CAROL, undefined]) {
      expect(await w.groups.roster({ userDid, group: GROUP })).toBeNull();
      expect(await w.groups.roles({ userDid, group: GROUP })).toBeNull();
    }
    await w.groups.removed({ userDid: ALICE, group: GROUP });
    expect(await w.groups.roles({ userDid: ALICE, group: GROUP })).toBeNull();
  });

  it("standing: the group's own reads of its roster under one check", async () => {
    const w = await warm();
    expect(await w.groups.standing({ userDid: ALICE, group: GROUP })).toEqual({
      member: true,
      roles: ["admin", "member"],
      actions: expect.arrayContaining(["group.configure"]),
      fresh: true,
    });
    expect(await w.groups.standing({ userDid: ERIN, group: GROUP })).toMatchObject({ member: false, fresh: true });
    // Removed here: in the stored roster still, and not to be believed.
    await w.groups.removed({ userDid: BOB, group: GROUP });
    expect(await w.groups.standing({ userDid: BOB, group: GROUP })).toMatchObject({ member: true, fresh: false });
    // The roster replaced under the read: no answer rather than a mixed one.
    w.during(reads("groupRole"), () =>
      w.raw.prepare("UPDATE spaces_watches SET generation = generation + 1 WHERE space_uri = ?").bind(MEMBERS).run(),
    );
    expect(await w.groups.standing({ userDid: ALICE, group: GROUP })).toBeNull();
    await w.raw.prepare("UPDATE spaces_watches SET generation = 1 WHERE space_uri = ?").bind(MEMBERS).run();
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    expect(await w.groups.standing({ userDid: ALICE, group: GROUP })).toMatchObject({ member: true, fresh: false });
    expect(await w.groups.standing({ userDid: ALICE, group: OTHER_GROUP })).toBeNull();
  });
});

describe("open with its policy", () => {
  const forumPolicy = expect.objectContaining(policy(["member"]));

  it("returns the policy the answer was authorized on", async () => {
    const w = await warm();
    expect(await w.groups.open({ userDid: ALICE, space: FORUM, policy: true })).toEqual({
      read: true,
      as: ALICE,
      via: "grant",
      policy: forumPolicy,
    });
    // Without it the answer is what it always was.
    expect(await w.groups.open({ userDid: ALICE, space: FORUM })).toEqual({ read: true, as: ALICE, via: "grant" });
    // Once the host's own grant has lapsed the roster explains the read.
    await w.raw.prepare("UPDATE spaces_access_leases SET expires_at = ?").bind(Date.now() - 1).run();
    expect(await w.groups.open({ userDid: ALICE, space: FORUM, policy: true })).toEqual({
      read: true,
      as: ALICE,
      via: "roster",
      policy: forumPolicy,
    });
    await w.settled();
    expect(w.calls).toEqual([]);
  });

  it("returns it from a first visit, which the host answers", async () => {
    const w = await world();
    expect(await w.groups.open({ userDid: BOB, space: FORUM, delegation: token(BOB), policy: true })).toEqual({
      read: true,
      as: BOB,
      via: "host",
      policy: forumPolicy,
    });
    expect(w.calls).toEqual([`authorize ${BOB} org.atgrp.members/self`, `authorize ${BOB} com.example.forum/self`]);
  });

  it("gives nobody a policy they may not read", async () => {
    const w = await warm();
    // Without a delegation the Space is asked for as anyone, and is not public.
    const closed = { read: false, reason: "refused" };
    for (const userDid of [ERIN, CAROL, undefined])
      expect(await w.groups.open({ userDid, space: FORUM, policy: true })).toEqual(closed);
    expect(await w.groups.open({ userDid: BOB, space: STAFF, policy: true })).toEqual(closed);
    expect(await w.groups.open({ userDid: BOB, space: STAFF, delegation: token(BOB), policy: true })).toEqual(closed);
  });

  for (const [name, change, options] of changes) {
    it(`does not answer from the stored copy when ${name} while its policy is read`, async () => {
      const w = await warm(options);
      w.during(reads("groupPolicy"), () => change(w, ALICE, FORUM), 1);
      // No delegation: only the stored copy could let her in, and it does
      // not. What is left is to ask for the Space as anyone, which it is not.
      expect(await w.groups.open({ userDid: ALICE, space: FORUM, policy: true })).toEqual({
        read: false,
        reason: "refused",
      });
      expect(w.idle()).toBe(true);
      await w.settled();
      expect(w.calls).toEqual(["authorize anyone com.example.forum/self"]);
    });
  }

  it("asks the host again, with their own delegation, when the stored answer changed under the read", async () => {
    const w = await warm();
    const replaced = policy(["member", "admin", "guide"]);
    w.during(reads("groupPolicy"), () => w.publish(FORUM, ["member", "admin", "guide"]), 1);
    const opened = await w.groups.open({ userDid: ALICE, space: FORUM, delegation: token(ALICE), policy: true });
    await w.settled();
    // The host accepted her again on the new policy: that one is returned.
    expect(opened).toEqual({ read: true, as: ALICE, via: "host", policy: expect.objectContaining(replaced) });
    expect(w.calls).toEqual([`authorize ${ALICE} com.example.forum/self`]);
  });
});
