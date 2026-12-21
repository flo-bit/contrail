// The public directory over the real Spaces runtime and a real database; only
// the host is a stand-in (see `support/runtime.ts`). Every group here is one
// whose meta Space is opened without a person: nothing below uses a member.
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { directory, entryOf } from "../src/directory.js";
import {
  GROUP,
  HOST,
  LABEL,
  META,
  MINUTE,
  spaceOf,
  world as plain,
  type World,
} from "./support/runtime.js";

/** An application that turned the directory on. */
const world = (options: Parameters<typeof plain>[0] = {}) => plain({ directory: true, ...options });

const HOUR = 60 * MINUTE;
const ABOUT = "org.atgrp.about";
const CONFIG = "org.atgrp.config";
const CID = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

const didOf = (name: string) => `did:plc:${name.padEnd(24, "x").slice(0, 24)}`;
const metaOf = (group: string) => spaceOf(group, "org.atgrp.meta");

/** The GROUP of the fixture ("Riders", private to members) made public. */
async function open(w: World) {
  await w.publish(META, ["member"], true);
}

/** Another group, as a finished first sync left its meta Space: synced, at a
 * host this application asks, and public or not at the host. */
async function addGroup(
  w: World,
  name: string,
  about: Record<string, unknown> | null,
  options: { public?: boolean; config?: Record<string, unknown>; pinned?: boolean } = {},
) {
  const group = didOf(name);
  const space = metaOf(group);
  await w.storage.ensureSpaceWatch(w.raw, { spaceUri: space, policy: "authority" });
  await w.raw.batch([
    w.storage.saveRepoStateStatement(w.raw, {
      spaceUri: space,
      spaceGeneration: 1,
      repoDid: group,
      pdsUrl: HOST,
      rev: "3kaaaaaaaaaaa",
      ltHash: new Uint8Array(4),
      commitHash: new Uint8Array(4),
    }),
  ]);
  if (options.pinned !== false) await w.store.pin(group, HOST, true);
  await w.publish(space, ["member"], options.public !== false);
  if (about) await w.put(space, group, ABOUT, "self", about);
  if (options.config) await w.put(space, group, CONFIG, "self", options.config);
  return group;
}

/** Riders: the fixture's own group, public, with a name and a picture. */
async function riders(w: World, about: Record<string, unknown> = {}) {
  await open(w);
  await w.put(META, GROUP, ABOUT, "self", {
    displayName: "Riders",
    description: "Weekend bicycle rides, 100% friendly",
    website: "https://riders.example",
    avatar: { $type: "blob", ref: { $link: CID }, mimeType: "image/png", size: 12 },
    ...about,
  });
  await w.put(META, GROUP, CONFIG, "self", { joinPolicy: "open" });
}

const nothing = { listed: [], closed: [], failed: [], reasons: {}, fresh: [], deferred: [], backedOff: [] };

const takedown = (uri: string, extra: Record<string, unknown> = {}) => ({
  val: "!takedown",
  uri,
  src: GROUP,
  cts: "2026-12-14T00:00:00Z",
  ...extra,
});

describe("refreshing the public profile of groups", () => {
  it("lists only groups verified public, with their profile", async () => {
    const w = await world();
    await riders(w);
    const club = await addGroup(w, "chessclub", { displayName: "Chess Club", description: "Tuesday boards" });
    const closed = await addGroup(w, "private", { displayName: "Secret" }, { public: false });
    const nameless = await addGroup(w, "nameless", { description: "no display name" });
    const result = await w.groups.refreshPublic({ groups: [GROUP, club, closed, nameless], limit: 10 });
    expect(result).toEqual({ ...nothing, listed: [GROUP, club], closed: [closed, nameless] });
    const page = await w.groups.listPublic();
    expect(page.groups.map((group) => group.name)).toEqual(["Chess Club", "Riders"]);
    expect(page.groups[1]).toEqual({
      did: GROUP,
      name: "Riders",
      description: "Weekend bicycle rides, 100% friendly",
      website: "https://riders.example/",
      avatar: { cid: CID, mimeType: "image/png", size: 12 },
      joinPolicy: "open",
      space: META,
      checkedAt: expect.any(Number),
    });
    // No config: the host's default, as `info` says.
    expect(page.groups[0]).toMatchObject({ did: club, joinPolicy: "approval" });
    expect(page.groups[0]).not.toHaveProperty("avatar");
    // Only anonymous reads were made: nobody's grant, proof or acceptance.
    expect(w.calls.every((call) => call.startsWith("authorize anyone "))).toBe(true);
    for (const table of ["groups_proofs", "groups_acceptances", "groups_refusals"])
      expect((await w.raw.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())?.n).toBe(0);
  });

  it("lists only the groups asked for by DID", async () => {
    const w = await world();
    await riders(w);
    const club = await addGroup(w, "chessclub", { displayName: "Chess Club" });
    await w.groups.refreshPublic({ groups: [GROUP, club], limit: 10 });
    expect((await w.groups.listPublic({ groups: [club] })).groups.map((group) => group.name)).toEqual(["Chess Club"]);
    expect((await w.groups.listPublic({ groups: [] })).groups).toEqual([]);
    expect((await w.groups.listPublic({ groups: [club], query: "riders" })).groups).toEqual([]);
    await expect(w.groups.listPublic({ groups: ["nope"] })).rejects.toThrow(TypeError);
  });

  it("removes a lost declaration until the application explicitly supplies it again", async () => {
    const w = await world();
    await riders(w);
    const other = await addGroup(w, "chessclub", { displayName: "Chess" });
    await w.groups.refreshPublic({ groups: [GROUP, other], limit: 2 });
    const began = Date.now();
    await w.groups.unlistPublic({ group: GROUP });
    // Even a concurrent read in the same millisecond cannot restore it.
    const calls = w.calls.length;
    expect(await w.groups.refreshPublic({ groups: [GROUP], now: began })).toEqual({ ...nothing, deferred: [GROUP] });
    expect(w.calls).toHaveLength(calls);
    expect((await w.groups.listPublic()).groups.map((g) => g.did)).toEqual([other]);
    expect(await w.raw.prepare("SELECT name, avatar FROM groups_directory WHERE group_did = ?")
      .bind(GROUP).first()).toEqual({ name: null, avatar: null });
    vi.setSystemTime(began + 13 * HOUR);
    await w.groups.changed({ group: GROUP, space: META });
    expect((await w.groups.refreshPublic({ limit: 2 })).listed).toEqual([other]);
    vi.setSystemTime(Date.now() + 1);
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).listed).toEqual([GROUP]);
    expect((await w.groups.listPublic()).groups).toHaveLength(2);
  });

  it("shares a directory across host scopes without refreshing another host's profiles", async () => {
    const w = await world();
    await riders(w);
    const other = await addGroup(w, "chessclub", { displayName: "Chess" });
    await w.groups.refreshPublic({ groups: [GROUP, other], limit: 2 });
    const origin = "https://other.example";
    await w.raw.prepare("UPDATE groups_hosts SET origin = ? WHERE group_did = ?").bind(origin, other).run();
    const scoped = (hosts: string[]) => directory(w.raw as never, { hosts, maxAgeMs: 24 * HOUR });
    expect((await scoped([HOST, origin]).list({})).groups.map((g) => g.did)).toEqual([other, GROUP]);
    expect((await scoped([origin]).list({})).groups.map((g) => g.did)).toEqual([other]);
    vi.setSystemTime(Date.now() + 13 * HOUR);
    expect(await w.groups.refreshPublic({ limit: 2 })).toEqual({ ...nothing, listed: [GROUP] });
    expect(await w.groups.refreshPublic({ groups: [other], force: true })).toEqual({ ...nothing, closed: [other] });
    expect((await scoped([origin]).list({})).groups.map((g) => g.did)).toEqual([other]);
  });

  it("does not turn a real Spaces HostNotAllowed into a move, closure or backoff", async () => {
    const w = await world();
    await riders(w);
    const unpinned = await addGroup(w, "unset", { displayName: "Unset" }, { pinned: false });
    const other = w.on(w.raw, ["https://other.example"]).groups;
    w.host.pds.set(unpinned, HOST);
    expect(await other.refreshPublic({ groups: [unpinned] })).toEqual({ ...nothing, closed: [unpinned] });
    expect(await w.raw.prepare("SELECT public FROM groups_directory WHERE group_did = ?").bind(unpinned).first()).toBeNull();
    w.host.pds.clear();
    await w.store.pin(unpinned, HOST, true);
    expect((await w.groups.refreshPublic({ groups: [unpinned, GROUP], limit: 2 })).listed).toEqual([unpinned, GROUP]);
    vi.setSystemTime(Date.now() + HOUR);
    w.host.pds.set(GROUP, HOST);
    expect(await other.open({ space: META })).toMatchObject({ read: false, reason: "unavailable" });
    expect(await w.store.origin(GROUP)).toBe(HOST);
    w.host.pds.clear();
    await w.publish(META, ["member"], false);
    expect(await other.open({ space: META })).toMatchObject({ read: false, reason: "refused" });
    expect((await w.groups.listPublic()).groups).toHaveLength(2);
  });

  it("does not share failure backoff across approved host sets", async () => {
    const w = await world();
    await riders(w);
    const wide = w.on(w.raw, [HOST, "https://other.example"]).groups;
    w.host.down = true;
    expect((await wide.refreshPublic({ groups: [GROUP] })).failed).toEqual([GROUP]);
    expect((await wide.refreshPublic({ groups: [GROUP] })).backedOff).toEqual([GROUP]);
    w.host.down = false;
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).listed).toEqual([GROUP]);
  });

  it("never nominates groups through a change or an anonymous refusal", async () => {
    const w = await world();
    const club = await addGroup(w, "club", { displayName: "Club" });
    await w.groups.changed({ group: club, space: metaOf(club) });
    expect(await w.groups.open({ space: META })).toMatchObject({ read: false });
    await riders(w);
    vi.setSystemTime(Date.now() + 25 * HOUR);
    expect(await w.groups.refreshPublic({ limit: 2, force: true })).toEqual(nothing);
    expect((await w.groups.refreshPublic({ groups: [GROUP, club], limit: 2 })).listed.sort()).toEqual([GROUP, club].sort());
  });

  it("keeps profiles on joins but invalidates a label written through the group repo", async () => {
    const w = await world();
    await riders(w);
    await w.groups.refreshPublic({ groups: [GROUP] });
    const person = w.groups.person({ did: didOf("visitor"), async requestJoin() {}, async acceptInvite() {} } as never);
    await person.requestJoin(GROUP as never);
    await person.acceptInvite(GROUP as never);
    expect((await w.groups.listPublic()).groups).toHaveLength(1);
    const repo = w.groups.repo({ did: GROUP, async put() {
      await w.put(META, GROUP, LABEL, "hide", takedown(GROUP, { val: "!hide" }));
    } } as never);
    await repo.put(META, LABEL, "hide", {} as never);
    expect((await w.groups.listPublic()).groups).toEqual([]);
    vi.setSystemTime(Date.now() + 1);
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).closed).toEqual([GROUP]);
  });

  it("certifies both repo moderation and ordinary group edits through real Spaces sync", async () => {
    const w = await world();
    // The local checkpoint already contains the write. Only a pass over the
    // authority's writer log can certify that it is current after the write.
    await w.synced(META);
    await w.raw.prepare("UPDATE spaces_watches SET last_full_reconcile_at = ?, next_reconcile_at = ? WHERE space_uri = ?")
      .bind(Date.now(), Date.now() + HOUR, META).run();
    await w.raw.prepare(`INSERT INTO spaces_anonymous (space_uri, generation, epoch, repo_rev, repo_hash, policy_cid)
      SELECT space_uri, space_generation, 0, repo_rev, repo_hash, 'policy' FROM spaces_authority_sync WHERE space_uri = ?`)
      .bind(META).run();
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const key = Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url").toString("base64");
    await w.storage.saveCredential(w.raw, {
      spaceUri: META, generation: 1, viewerDid: GROUP,
      encryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      credential: { format: "http-signature-v1", token: "test", privateKey: key, expiresAt: Date.now() + HOUR },
    });
    w.host.pds.set(GROUP, HOST);
    const hide = takedown(GROUP, { val: "!hide" });
    const repo = w.groups.repo({ did: GROUP, put: () => w.put(META, GROUP, LABEL, "hide", hide) } as never);
    const about = { displayName: "Club" };
    const group = w.groups.group({ did: GROUP, updateAbout: () => w.put(META, GROUP, ABOUT, "self", about) } as never);
    for (const write of [() => repo.put(META, LABEL, "hide", hide as never), () => group.updateAbout(about)]) {
      vi.setSystemTime(Date.now() + 10);
      const before = Date.now();
      await write();
      expect(w.calls.pop()).toBe(`writers ${META}`);
      expect(await w.storage.getAuthoritySyncedAt(w.raw, { spaceUri: META, generation: 1 })).toBeGreaterThan(before);
      expect((await w.store.pinned(GROUP, META)).space?.wroteAt).toBe(0);
    }
    expect(await w.groups.info({ userDid: GROUP, group: GROUP })).toMatchObject({ name: "Club" });
  });

  it("honors local withdrawal, paused and deleted watches and anonymous denials", async () => {
    const w = await world();
    await riders(w);
    await w.groups.refreshPublic({ groups: [GROUP] });
    for (const [status, readable, count] of [["paused", 1, 0], ["hidden", 1, 0], ["active", 0, 0], ["idle", 1, 1]] as const) {
      await w.raw.prepare("UPDATE spaces_watches SET status = ?, public_read = ? WHERE space_uri = ?")
        .bind(status, readable, META).run();
      expect((await w.groups.listPublic()).groups).toHaveLength(count);
    }
    await w.raw.prepare("UPDATE spaces_anonymous SET epoch = epoch + 1 WHERE space_uri = ?").bind(META).run();
    expect((await w.groups.listPublic()).groups).toEqual([]);
  });

  it("clears the directory profile when the group confirms a deletion", async () => {
    const w = await world();
    await riders(w);
    await w.groups.refreshPublic({ groups: [GROUP] });
    const app = w.on(w.raw);
    app.index.attach({ integrated: () => ({ ...app.spaces, confirmSpaceDeleted: async () => ({ deleted: true }) }) });
    const groups = app.index.integrated(app.env as never, w.ctx);
    await groups.group({ did: GROUP, async deleteSpace() {} } as never).deleteSpace(META);
    expect(await w.raw.prepare("SELECT public, name FROM groups_directory").first()).toEqual({ public: -1, name: null });
    expect(await groups.refreshPublic({ force: true })).toEqual(nothing);
  });

  it("does not list a group whose stored policy is not public", async () => {
    const w = await world();
    await riders(w);
    // The host would let an anonymous reader in, but the group's own policy
    // record (what verification rests on) says members only.
    await w.put(META, GROUP, "com.atproto.space.policy", "self", {
      policy: { $type: "org.atgrp.policy", publicRead: false, grants: [{ role: "member", read: true }] },
    });
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).closed).toEqual([GROUP]);
    expect((await w.groups.listPublic()).groups).toEqual([]);
  });

  it("drops a group once it is found closed, and does not wait for the profile to age", async () => {
    const w = await world();
    await riders(w);
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).listed).toEqual([GROUP]);
    expect((await w.groups.listPublic()).groups).toHaveLength(1);
    // The group closes. Its public grant lapses (five minutes here) and the
    // host now refuses anyone without a person.
    await w.publish(META, ["member"], false);
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    // Still within the time a profile is listed: it is listed until someone finds out.
    expect((await w.groups.listPublic()).groups).toHaveLength(1);
    // An application that opens the meta Space anonymously finds out.
    expect(await w.groups.open({ space: META })).toMatchObject({ read: false, reason: "refused" });
    expect((await w.groups.listPublic()).groups).toEqual([]);
    // And so does a refresh, which is also what reads it again when it opens.
    await w.publish(META, ["member"], true);
    vi.setSystemTime(Date.now() + 13 * HOUR);
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).listed).toEqual([GROUP]);
    await w.publish(META, ["member"], false);
    vi.setSystemTime(Date.now() + 13 * HOUR);
    expect(await w.groups.refreshPublic({ groups: [GROUP] })).toMatchObject({ closed: [GROUP], listed: [] });
    expect((await w.groups.listPublic()).groups).toEqual([]);
    const row = await w.raw.prepare("SELECT public, name, description, avatar FROM groups_directory").first();
    expect(row).toEqual({ public: 0, name: null, description: null, avatar: null });
  });

  it("stops listing a profile after the time it may be listed, even if nothing found out", async () => {
    const w = await world();
    await riders(w);
    await w.groups.refreshPublic({ groups: [GROUP] });
    vi.setSystemTime(Date.now() + 23 * HOUR);
    expect((await w.groups.listPublic()).groups).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    expect((await w.groups.listPublic()).groups).toEqual([]);
    // The caller cannot move the clock: only the real one decides.
    expect((await w.groups.listPublic({ now: Date.now() - 2 * HOUR } as never)).groups).toEqual([]);
    vi.setSystemTime(Date.now() - 2 * HOUR);
    expect((await w.groups.listPublic()).groups).toHaveLength(1);
  });

  it.each([
    ["the group itself", () => takedown(GROUP)],
    ["its profile record", () => takedown(`${META}/${GROUP}/${ABOUT}/self`)],
    ["its config record", () => takedown(`${META}/${GROUP}/${CONFIG}/self`)],
  ])("hides a group when its own label takes down %s", async (_, label) => {
    const w = await world();
    await riders(w);
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).listed).toEqual([GROUP]);
    await w.put(META, GROUP, LABEL, "t1", label());
    vi.setSystemTime(Date.now() + 13 * HOUR);
    expect(await w.groups.refreshPublic({ groups: [GROUP] })).toMatchObject({ closed: [GROUP], listed: [] });
    expect((await w.groups.listPublic()).groups).toEqual([]);
  });

  it("ignores a takedown that has expired, one for another record, and one another account wrote", async () => {
    const w = await world();
    await riders(w);
    await w.put(META, GROUP, LABEL, "old", takedown(GROUP, { exp: "2026-12-01T00:00:00Z" }));
    await w.put(META, GROUP, LABEL, "other", takedown(`${META}/${GROUP}/org.atgrp.policy/self`));
    await w.put(META, didOf("stranger"), LABEL, "forged", takedown(GROUP));
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).listed).toEqual([GROUP]);
  });

  it("ignores a group at a host this application does not ask", async () => {
    const w = await world();
    await riders(w);
    const moved = await addGroup(w, "moved", { displayName: "Moved" });
    const stranger = await addGroup(w, "stranger", { displayName: "Stranger" }, { pinned: false });
    expect(await w.groups.refreshPublic({ groups: [GROUP, moved, stranger], limit: 10 })).toMatchObject({
      listed: [GROUP, moved],
      closed: [stranger],
    });
    expect((await w.groups.listPublic()).groups).toHaveLength(2);
    // A host change is not silently accepted: the group leaves the list at once.
    await w.store.pin(moved, "https://elsewhere.example", true);
    expect((await w.groups.listPublic()).groups.map((group) => group.did)).toEqual([GROUP]);
    // And the directory of an application with another set of hosts lists none.
    const other = await world({ hosts: ["https://other.example"] });
    await riders(other);
    expect(await other.groups.refreshPublic({ groups: [GROUP] })).toMatchObject({ listed: [], closed: [GROUP] });
  });

  it("does not list a group while the application's own write to its meta Space is unverified", async () => {
    const w = await world();
    await riders(w);
    await w.groups.refreshPublic({ groups: [GROUP] });
    await w.store.wrote(META, GROUP, Date.now());
    expect((await w.groups.listPublic()).groups).toEqual([]);
    vi.setSystemTime(Date.now() + MINUTE);
    await w.store.settled(META, Date.now());
    expect((await w.groups.listPublic()).groups).toHaveLength(1);
  });

  it("lists a group again only after the application's change to it has been read", async () => {
    const w = await world();
    await riders(w);
    await w.groups.refreshPublic({ groups: [GROUP] });
    vi.setSystemTime(Date.now() + 1000);
    // As `group(client).updateAbout` does.
    await w.put(META, GROUP, ABOUT, "self", { displayName: "Riders United" });
    await w.groups.changed({ group: GROUP, space: META });
    expect((await w.groups.listPublic()).groups).toEqual([]);
    // Not old, but due: marked stale since it was read.
    vi.setSystemTime(Date.now() + 1000);
    expect(await w.groups.refreshPublic({ groups: [GROUP] })).toMatchObject({ listed: [GROUP], fresh: [] });
    expect((await w.groups.listPublic()).groups.map((group) => group.name)).toEqual(["Riders United"]);
  });

  it("does not let a read that began before a change replace what the change left", async () => {
    const w = await world();
    await riders(w);
    const began = Date.now();
    await w.groups.refreshPublic({ groups: [GROUP], now: began });
    vi.setSystemTime(Date.now() + 1000);
    await w.groups.changed({ group: GROUP, space: META });
    // A slow pass that began before the change finishes after it.
    await w.groups.refreshPublic({ groups: [GROUP], now: began + 500, force: true });
    expect((await w.groups.listPublic()).groups).toEqual([]);
  });

  it("goes on past one group's failure, and keeps what it had of that group", async () => {
    const w = await world();
    await riders(w);
    const club = await addGroup(w, "chessclub", { displayName: "Chess Club" });
    const newcomers = await addGroup(w, "newcomers", { displayName: "Newcomers" });
    await w.groups.refreshPublic({ groups: [GROUP, club], limit: 10 });
    // Their public grants are current, so they are read without the host; the
    // newcomers' is not there, and the host is down.
    w.host.down = true;
    const mixed = await w.groups.refreshPublic({ groups: [newcomers, GROUP, club], force: true, limit: 10 });
    expect(mixed).toEqual({
      ...nothing,
      listed: [GROUP, club],
      failed: [newcomers],
      reasons: { [newcomers]: "unavailable" },
    });
    // The host stays down and the grants lapse: every group fails, the call
    // does not, and what was listed stays listed until its time is up.
    vi.setSystemTime(Date.now() + 13 * HOUR);
    const down = await w.groups.refreshPublic({ groups: [newcomers, GROUP, club], limit: 10 });
    expect(down).toEqual({ ...nothing, failed: expect.any(Array), reasons: expect.any(Object) });
    expect(Object.keys(down.reasons).sort()).toEqual([GROUP, club, newcomers].sort());
    expect(down.failed.sort()).toEqual([GROUP, club, newcomers].sort());
    expect((await w.groups.listPublic()).groups.map((group) => group.did).sort()).toEqual([club, GROUP].sort());
    // A group that was found closed earlier is not brought back by an outage.
    // (Those that failed wait an hour before they are asked again.)
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).backedOff).toEqual([GROUP]);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    w.host.down = false;
    await w.publish(META, ["member"], false);
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).closed).toEqual([GROUP]);
    w.host.down = true;
    expect((await w.groups.refreshPublic({ groups: [GROUP], force: true })).failed).toEqual([GROUP]);
    expect((await w.groups.listPublic()).groups.map((group) => group.did)).toEqual([club]);
  });

  it("does not let a group that keeps failing hold up the others", async () => {
    const w = await world();
    await riders(w);
    const stuck = await addGroup(w, "stuck", { displayName: "Stuck" });
    const club = await addGroup(w, "chessclub", { displayName: "Chess Club" });
    w.host.failing.add(metaOf(stuck));
    // Missing, in the order given: the failing one is first in line.
    const groups = [stuck, GROUP, club];
    const first = await w.groups.refreshPublic({ groups, limit: 1 });
    expect(first).toMatchObject({ failed: [stuck], reasons: { [stuck]: "unavailable" }, listed: [] });
    // It waits: the next pass takes the next group, and says who waits.
    const second = await w.groups.refreshPublic({ groups, limit: 1 });
    expect(second).toMatchObject({ listed: [GROUP], failed: [], backedOff: [stuck], deferred: [club] });
    expect((await w.groups.refreshPublic({ groups, limit: 1 })).listed).toEqual([club]);
    // The failure left a row that is not listed.
    expect((await w.groups.listPublic()).groups.map((group) => group.did)).toEqual([club, GROUP]);
    // After an hour it is asked again, and fails again: now for four hours.
    vi.setSystemTime(Date.now() + HOUR + MINUTE);
    expect(await w.groups.refreshPublic({ groups, limit: 1 })).toMatchObject({ failed: [stuck], fresh: [GROUP, club] });
    vi.setSystemTime(Date.now() + 3 * HOUR);
    expect((await w.groups.refreshPublic({ groups, limit: 1 })).backedOff).toEqual([stuck]);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    w.host.failing.clear();
    expect(await w.groups.refreshPublic({ groups, limit: 1 })).toMatchObject({ listed: [stuck], backedOff: [] });
    expect((await w.groups.listPublic()).groups.map((group) => group.name)).toEqual(["Chess Club", "Riders", "Stuck"]);
  });

  it("keeps a listed group that fails listed, and leaves it to the others meanwhile", async () => {
    const w = await world();
    await riders(w);
    const club = await addGroup(w, "chessclub", { displayName: "Chess Club" });
    // Both were read long ago, the failing one first: due, and the oldest.
    await w.groups.refreshPublic({ groups: [GROUP], now: Date.now() - 20 * HOUR });
    await w.groups.refreshPublic({ groups: [club], now: Date.now() - 19 * HOUR });
    vi.setSystemTime(Date.now() + 2 * HOUR); // the grants lapse
    w.host.failing.add(META);
    expect((await w.groups.refreshPublic({ groups: [GROUP], limit: 1 })).failed).toEqual([GROUP]);
    expect((await w.groups.listPublic()).groups.map((group) => group.did).sort()).toEqual([club, GROUP].sort());
    // Without candidates, the stored rows are chosen the same way.
    const alone = await w.groups.refreshPublic({ limit: 1 });
    expect(alone).toMatchObject({ listed: [club], failed: [] });
  });

  it("does not store a group as closed because the stored copy refused right after the host said yes", async () => {
    const w = await world();
    await riders(w);
    await w.groups.refreshPublic({ groups: [GROUP] });
    vi.setSystemTime(Date.now() + 13 * HOUR);
    w.host.hollow.add(META);
    const result = await w.groups.refreshPublic({ groups: [GROUP] });
    expect(result).toMatchObject({ closed: [], failed: [GROUP], reasons: { [GROUP]: "refused after the host accepted" } });
    expect((await w.groups.listPublic()).groups).toHaveLength(1);
  });

  it("ignores late or duplicate attempts and stale successes across newer outcomes", async () => {
    const w = await world();
    await riders(w);
    const dir = directory(w.raw as never, { hosts: [HOST], maxAgeMs: 24 * HOUR });
    const t = Date.now();
    const attempt = { group: GROUP, space: META };
    await w.groups.refreshPublic({ groups: [GROUP] });
    const state = () => w.raw.prepare("SELECT public, tried_at, failures FROM groups_directory").first();
    await dir.save([], [attempt], t - 1);
    await dir.save([], [attempt], t);
    expect(await state()).toEqual({ public: 1, tried_at: t, failures: 0 });
    await dir.save([], [attempt], t + 10);
    await dir.save([], [attempt], t + 10);
    await dir.save([], [attempt], t + 5);
    await dir.save([{ ...attempt, checkedAt: t + 2, profile: { did: GROUP, name: "old", space: META, joinPolicy: null } }]);
    expect(await state()).toEqual({ public: 1, tried_at: t + 10, failures: 1 });
    await dir.close(GROUP, META, t + 11, "removed");
    await dir.save([], [attempt], t + 10);
    expect(await state()).toEqual({ public: -1, tried_at: t + 11, failures: 0 });
  });

  it("keeps the rest of a batch when one row cannot be stored, and says which", async () => {
    const w = await world();
    await riders(w);
    const dir = directory(w.raw as never, { hosts: [HOST], maxAgeMs: 24 * HOUR });
    const entry = (name: string, extra: object = {}) => {
      const group = didOf(name);
      return {
        group,
        space: metaOf(group),
        checkedAt: Date.now(),
        profile: { did: group, name, joinPolicy: "open" as const, space: metaOf(group), ...extra },
      };
    };
    const good = entry("good");
    const unwritable = entry("loop", { avatar: { size: 1n } }); // JSON cannot hold it
    const refused = { ...entry("nospace"), space: null as unknown as string }; // the database says no
    const lost = await dir.save([good, unwritable, refused, entry("also")], [{ group: didOf("away"), space: metaOf(didOf("away")) }]);
    expect([...lost.keys()].sort()).toEqual([didOf("loop"), didOf("nospace")].sort());
    expect([...lost.values()].every((reason) => reason.startsWith("not stored: "))).toBe(true);
    const rows = await w.raw.prepare("SELECT group_did, public, failures FROM groups_directory ORDER BY group_did").all<{ group_did: string; public: number; failures: number }>();
    expect(rows.results.map((row) => [row.group_did, row.public, row.failures])).toEqual([
      [didOf("also"), 1, 0],
      [didOf("away"), 0, 1],
      [didOf("good"), 1, 0],
    ]);
  });

  it("does not throw for a group Spaces cannot address", async () => {
    const w = await world();
    await riders(w);
    const result = await w.groups.refreshPublic({ groups: ["did:web:no.such.host", "did:key:z6Mkabc", GROUP], limit: 10 });
    expect(result.listed).toEqual([GROUP]);
    expect([...result.closed, ...result.failed].sort()).toEqual(["did:key:z6Mkabc", "did:web:no.such.host"]);
  });
  it("picks the missing, then the stalest, up to the limit, and says what it left", async () => {
    const w = await world();
    await riders(w);
    const names = ["alpha", "bravo", "charlie", "delta"];
    const groups = [GROUP];
    for (const name of names) groups.push(await addGroup(w, name, { displayName: name }));
    // Two are known from earlier passes at different times.
    await w.groups.refreshPublic({ groups: [groups[1]], now: Date.now() - 20 * HOUR });
    await w.groups.refreshPublic({ groups: [groups[2]], now: Date.now() - 14 * HOUR });
    await w.groups.refreshPublic({ groups: [groups[3]], now: Date.now() - 2 * HOUR });
    const first = await w.groups.refreshPublic({ groups, limit: 2 });
    // Missing first (Riders, delta's neighbour), then nothing else fits.
    expect(first.listed).toEqual([GROUP, groups[4]]);
    expect(first.fresh).toEqual([groups[3]]);
    expect(first.deferred).toEqual([groups[1], groups[2]]);
    const second = await w.groups.refreshPublic({ groups, limit: 5 });
    // Oldest first.
    expect(second.listed).toEqual([groups[1], groups[2]]);
    expect(second.deferred).toEqual([]);
    // Without candidates: what is known and due.
    vi.setSystemTime(Date.now() + 13 * HOUR);
    const known = await w.groups.refreshPublic({ limit: 3 });
    expect(known.listed).toHaveLength(3);
    expect(known.deferred.length + known.listed.length).toBeGreaterThanOrEqual(3);
  });

  it("refuses input that is not group DIDs or is too much", async () => {
    const w = await world();
    await expect(world({ directoryMaxAgeMs: 24 * HOUR + 1 })).rejects.toThrow(/one day/);
    await expect(w.groups.refreshPublic({ groups: [GROUP], now: Date.now() + 1 })).rejects.toThrow(TypeError);
    await expect(w.groups.unlistPublic({ group: "not a did" })).rejects.toThrow(TypeError);
    await expect(w.groups.refreshPublic({ groups: ["not a did"] })).rejects.toThrow(TypeError);
    await expect(w.groups.refreshPublic({ groups: [GROUP], limit: 0 })).rejects.toThrow(TypeError);
    await expect(w.groups.refreshPublic({ groups: [GROUP], limit: 51 })).rejects.toThrow(TypeError);
    await expect(w.groups.refreshPublic({ groups: Array.from({ length: 501 }, (_, i) => didOf(`g${i}`)) })).rejects.toThrow(TypeError);
    expect(await w.groups.refreshPublic({ groups: [] })).toEqual(nothing);
  });
});

describe("listing and searching", () => {
  async function many() {
    const w = await world();
    await riders(w);
    await addGroup(w, "chessclub", { displayName: "Chess Club", description: "Boards on Tuesday" });
    await addGroup(w, "riderclub", { displayName: "Rider Club", description: "Fast and 50% off_road" });
    await addGroup(w, "zebras", { displayName: "zebras", description: "Quiet" });
    await addGroup(w, "apples", { displayName: "Äpfel", description: "Orchard" });
    const groups = [GROUP, didOf("chessclub"), didOf("riderclub"), didOf("zebras"), didOf("apples")];
    expect((await w.groups.refreshPublic({ groups, limit: 10 })).listed).toHaveLength(5);
    return w;
  }
  const names = async (w: World, input = {}) => (await w.groups.listPublic(input)).groups.map((group) => group.name);

  it("orders by name regardless of case, then DID", async () => {
    const w = await many();
    expect(await names(w)).toEqual(["Chess Club", "Rider Club", "Riders", "zebras", "Äpfel"]);
  });

  it("searches names and descriptions, all words, in any case, and nothing else", async () => {
    const w = await many();
    expect(await names(w, { query: "club" })).toEqual(["Chess Club", "Rider Club"]);
    expect(await names(w, { query: "CLUB rider" })).toEqual(["Rider Club"]);
    expect(await names(w, { query: "bicycle" })).toEqual(["Riders"]);
    expect(await names(w, { query: "  rides   FRIENDLY " })).toEqual(["Riders"]);
    expect(await names(w, { query: "nothing like it" })).toEqual([]);
    // The website and the DID are not searched.
    expect(await names(w, { query: "riders.example" })).toEqual([]);
    expect(await names(w, { query: "did:plc" })).toEqual([]);
    // Wildcards are text.
    expect(await names(w, { query: "100%" })).toEqual(["Riders"]);
    expect(await names(w, { query: "50%" })).toEqual(["Rider Club"]);
    expect(await names(w, { query: "off_road" })).toEqual(["Rider Club"]);
    expect(await names(w, { query: "off_r%d" })).toEqual([]);
    expect(await names(w, { query: "%" })).toEqual(["Rider Club", "Riders"]);
    expect(await names(w, { query: "\\" })).toEqual([]);
    expect(await names(w, { query: "ä" })).toEqual(["Äpfel"]);
    await expect(w.groups.listPublic({ query: "a b c d e f g h i" })).rejects.toThrow(TypeError);
  });

  it("pages without gaps or repeats, also through a search", async () => {
    const w = await many();
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await w.groups.listPublic({ limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...page.groups.map((group) => group.name));
      cursor = page.cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(["Chess Club", "Rider Club", "Riders", "zebras", "Äpfel"]);
    const first = await w.groups.listPublic({ query: "club", limit: 1 });
    expect(first.groups.map((group) => group.name)).toEqual(["Chess Club"]);
    const second = await w.groups.listPublic({ query: "club", limit: 1, cursor: first.cursor });
    expect(second.groups.map((group) => group.name)).toEqual(["Rider Club"]);
    expect(second.cursor).toBeUndefined();
    // A group that leaves between pages does not shift the next one.
    await w.store.pin(didOf("riderclub"), "https://elsewhere.example", true);
    const third = await w.groups.listPublic({ limit: 2, cursor: (await w.groups.listPublic({ limit: 1 })).cursor });
    expect(third.groups.map((group) => group.name)).toEqual(["Riders", "zebras"]);
  });

  it("refuses a cursor it did not make, and a limit it cannot take", async () => {
    const w = await many();
    for (const cursor of ["x", "e30", btoa(JSON.stringify(["a"])), "A".repeat(2000)])
      await expect(w.groups.listPublic({ cursor })).rejects.toThrow(TypeError);
    for (const limit of [0, 101, 1.5, Number.NaN])
      await expect(w.groups.listPublic({ limit })).rejects.toThrow(TypeError);
  });
});

describe("listing in the application's order", () => {
  // The five of `many`, by name: Chess Club, Rider Club, Riders, zebras, Äpfel.
  async function many() {
    const w = await world();
    await riders(w);
    await addGroup(w, "chessclub", { displayName: "Chess Club", description: "Boards on Tuesday" });
    await addGroup(w, "riderclub", { displayName: "Rider Club", description: "Fast and 50% off_road" });
    await addGroup(w, "zebras", { displayName: "zebras", description: "Quiet" });
    await addGroup(w, "apples", { displayName: "Äpfel", description: "Orchard" });
    const groups = [GROUP, didOf("chessclub"), didOf("riderclub"), didOf("zebras"), didOf("apples")];
    expect((await w.groups.refreshPublic({ groups, limit: 10 })).listed).toHaveLength(5);
    return w;
  }
  type Input = Parameters<World["groups"]["listPublic"]>[0];
  const BY_NAME = ["Chess Club", "Rider Club", "Riders", "zebras", "Äpfel"];
  const names = async (w: World, input: Input = {}) =>
    (await w.groups.listPublic(input)).groups.map((group) => group.name);
  const ranked = (w: World, input: Input = {}) => names(w, { ...input, order: "rank" });
  const decoded = (cursor: string | undefined) =>
    JSON.parse(atob(cursor!.replaceAll("-", "+").replaceAll("_", "/"))) as unknown[];
  const made = (text: string) => btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  /** Every page of a walk, checking that none is longer than asked. */
  const walk = async (w: World, input: Input & { limit: number }, field: "name" | "did" = "name") => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await w.groups.listPublic({ ...input, ...(cursor ? { cursor } : {}) });
      expect(page.groups.length).toBeLessThanOrEqual(input.limit);
      seen.push(...page.groups.map((group) => group[field]));
      cursor = page.cursor;
    } while (cursor);
    return seen;
  };

  it("lists ranked groups first, highest first, then the rest by name; the default order is unchanged", async () => {
    const w = await many();
    await w.groups.updatePublicRanks([
      { did: didOf("zebras"), rank: 67 },
      { did: GROUP, rank: 42 },
      { did: didOf("apples"), rank: 3.5 },
    ]);
    expect(await ranked(w)).toEqual(["zebras", "Riders", "Äpfel", "Chess Club", "Rider Club"]);
    expect(await names(w)).toEqual(BY_NAME);
    expect(await names(w, { order: "name" })).toEqual(BY_NAME);
    // The default cursor is what it was: the last name and DID.
    expect(decoded((await w.groups.listPublic({ limit: 1 })).cursor)).toEqual(["chess club", didOf("chessclub")]);
    expect(decoded((await w.groups.listPublic({ limit: 1, order: "rank" })).cursor)).toEqual([67, "zebras", didOf("zebras")]);
  });

  it("orders and pages exactly through fractional, negative, zero, very large and equal ranks", async () => {
    const w = await many();
    const ranks = [
      Number.MAX_VALUE, 2 ** 53 + 2, 1e20, 0.1 + 0.2, 0.3, 0.1, 0.1, Number.MIN_VALUE, 0, -0, -0.1,
      -1e-300, -(2 ** 53 + 2), -Number.MAX_VALUE, 1 / 3, 2 / 3 - 1 / 3,
    ];
    const extra: string[] = [];
    for (const [i, _] of ranks.entries()) extra.push(await addGroup(w, `rank${i}`, { displayName: `Rank ${i % 4}` }));
    expect((await w.groups.refreshPublic({ groups: extra, limit: 50 })).listed).toHaveLength(ranks.length);
    // Five groups unranked; the rest as above, some equal (0.1 twice, 0 and
    // -0, 1/3 and 2/3 - 1/3), some one bit apart (0.1 + 0.2 and 0.3).
    await w.groups.updatePublicRanks(extra.map((did, i) => ({ did, rank: ranks[i]! })));
    const rows = await w.raw.prepare("SELECT group_did, rank FROM groups_directory_rank").all<{ group_did: string; rank: number }>();
    for (const row of rows.results) expect(Object.is(row.rank, ranks[extra.indexOf(row.group_did)]! || 0)).toBe(true);
    const name = (i: number) => `rank ${i % 4}`;
    const expected = [
      ...extra.map((did, i) => ({ did, i })).sort((a, b) =>
        ranks[b.i]! - ranks[a.i]! || (name(a.i) < name(b.i) ? -1 : name(a.i) > name(b.i) ? 1 : 0) || (a.did < b.did ? -1 : 1)),
    ].map(({ did }) => did);
    const all = [...expected, didOf("chessclub"), didOf("riderclub"), GROUP, didOf("zebras"), didOf("apples")];
    expect((await w.groups.listPublic({ order: "rank", limit: 100 })).groups.map((g) => g.did)).toEqual(all);
    for (const limit of [1, 2, 3, 7]) expect(await walk(w, { order: "rank", limit }, "did")).toEqual(all);
    // Every rank cursor holds the rank as stored, as a JSON number.
    let cursor: string | undefined;
    const held: unknown[] = [];
    do {
      const page = await w.groups.listPublic({ order: "rank", limit: 1, ...(cursor ? { cursor } : {}) });
      cursor = page.cursor;
      if (cursor) held.push(decoded(cursor)[0]);
    } while (cursor);
    expect(held.slice(0, ranks.length)).toEqual(expected.map((did) => ranks[extra.indexOf(did)]! || 0));
    expect(held.slice(ranks.length)).toEqual([null, null, null, null]);
  });

  it("stores every finite double as given, and orders them as JavaScript does", async () => {
    const w = await world();
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) >>> 0), seed);
    const view = new DataView(new ArrayBuffer(8));
    const ranks: number[] = [];
    // Some written with 17 digits, some next to each other, the extremes.
    ranks.push(0.1, 0.2, 0.30000000000000004, 0.3, 1e21, 123456789012345680000, 5e-324, -5e-324,
      Number.MAX_VALUE, -Number.MAX_VALUE, 2 ** 53, 2 ** 53 + 2, 9007199254740991, 1.7976931348623155e308);
    while (ranks.length < 500) {
      view.setUint32(0, random());
      view.setUint32(4, random());
      const value = view.getFloat64(0);
      if (Number.isFinite(value)) ranks.push(value);
    }
    const dids = ranks.map((_, i) => didOf(`d${i}`));
    await w.groups.updatePublicRanks(dids.map((did, i) => ({ did, rank: ranks[i]! })));
    const rows = await w.raw.prepare("SELECT group_did, rank FROM groups_directory_rank ORDER BY rank DESC, group_did")
      .all<{ group_did: string; rank: number }>();
    expect(rows.results.map((row) => row.rank)).toEqual(
      dids.map((did, i) => ({ did, rank: ranks[i]! || 0 }))
        .sort((a, b) => b.rank - a.rank || (a.did < b.did ? -1 : 1)).map(({ rank }) => rank),
    );
    for (const row of rows.results) expect(Object.is(row.rank, ranks[dids.indexOf(row.group_did)]! || 0)).toBe(true);
  });

  it("breaks ties by name, then DID, also across a cursor", async () => {
    const w = await many();
    const twin = await addGroup(w, "aaatwin", { displayName: "Riders" }); // sorts before GROUP's DID
    expect((await w.groups.refreshPublic({ groups: [twin] })).listed).toEqual([twin]);
    await w.groups.updatePublicRanks([
      { did: didOf("zebras"), rank: 1 },
      { did: didOf("chessclub"), rank: 1 },
      { did: GROUP, rank: 1 },
      { did: twin, rank: 1 },
      { did: didOf("apples"), rank: 2 },
    ]);
    const order = [didOf("apples"), didOf("chessclub"), twin, GROUP, didOf("zebras"), didOf("riderclub")];
    expect((await w.groups.listPublic({ order: "rank" })).groups.map((group) => group.did)).toEqual(order);
    // One at a time: the cursor between the twins ties on rank and name, and
    // the DID settles it.
    expect(await walk(w, { order: "rank", limit: 1 }, "did")).toEqual(order);
    // Without ranks, the same ties fall back to name, then DID.
    await w.groups.updatePublicRanks([GROUP, twin].map((did) => ({ did, rank: null })));
    expect(await walk(w, { order: "rank", limit: 1, groups: [GROUP, twin] }, "did")).toEqual([twin, GROUP]);
  });

  it("pages across the ranked and unranked groups without gaps or repeats", async () => {
    const w = await many();
    await w.groups.updatePublicRanks([
      { did: didOf("zebras"), rank: 2 },
      { did: GROUP, rank: 3 },
      { did: didOf("apples"), rank: 2 },
    ]);
    const order = ["Riders", "zebras", "Äpfel", "Chess Club", "Rider Club"];
    for (const limit of [1, 2, 3, 4, 5]) expect(await walk(w, { order: "rank", limit })).toEqual(order);
    // A page that ends on the last ranked group, and one that ends past it.
    const first = await w.groups.listPublic({ order: "rank", limit: 3 });
    expect(decoded(first.cursor)[0]).toBe(2);
    expect((await w.groups.listPublic({ order: "rank", limit: 3, cursor: first.cursor })).groups.map((g) => g.name))
      .toEqual(["Chess Club", "Rider Club"]);
    const past = await w.groups.listPublic({ order: "rank", limit: 4 });
    expect(decoded(past.cursor)[0]).toBeNull();
    expect((await w.groups.listPublic({ order: "rank", limit: 4, cursor: past.cursor })).groups.map((g) => g.name))
      .toEqual(["Rider Club"]);
    // A rank set between pages moves its group to where it now belongs, as a
    // rename does: a later page of the old walk does not show it again.
    await w.groups.updatePublicRanks([{ did: didOf("riderclub"), rank: 10 }]);
    expect((await w.groups.listPublic({ order: "rank", limit: 4, cursor: past.cursor })).groups).toEqual([]);
    expect(await walk(w, { order: "rank", limit: 2 })).toEqual(["Rider Club", ...order.slice(0, 4)]);
  });

  it("changes only the groups named, and clears a rank with null", async () => {
    const w = await many();
    await w.groups.updatePublicRanks([{ did: didOf("zebras"), rank: 2 }, { did: GROUP, rank: 1 }]);
    expect(await ranked(w)).toEqual(["zebras", "Riders", "Chess Club", "Rider Club", "Äpfel"]);
    // Another call keeps the ranks it does not name.
    await w.groups.updatePublicRanks([{ did: didOf("apples"), rank: 5 }, { did: GROUP, rank: 3 }]);
    expect(await ranked(w)).toEqual(["Äpfel", "Riders", "zebras", "Chess Club", "Rider Club"]);
    await w.groups.updatePublicRanks([{ did: GROUP, rank: null }, { did: didOf("zebras"), rank: null }]);
    expect(await ranked(w)).toEqual(["Äpfel", ...BY_NAME.slice(0, 4)]);
    // Clearing a rank that is not there is not an error.
    await w.groups.updatePublicRanks([{ did: GROUP, rank: null }]);
    const rows = await w.raw.prepare("SELECT group_did, rank FROM groups_directory_rank").all();
    expect(rows.results).toEqual([{ group_did: didOf("apples"), rank: 5 }]);
  });

  it("never lists a group for its rank: not public, unlisted, at another host, or unknown", async () => {
    const w = await many();
    const closed = await addGroup(w, "private", { displayName: "Secret" }, { public: false });
    const elsewhere = await addGroup(w, "elsewhere", { displayName: "Elsewhere" });
    expect((await w.groups.refreshPublic({ groups: [closed, elsewhere], limit: 2 })).closed).toEqual([closed]);
    await w.store.pin(elsewhere, "https://elsewhere.example", true);
    const unknown = didOf("nobody");
    await w.groups.updatePublicRanks([closed, elsewhere, unknown, didOf("zebras")].map((did) => ({ did, rank: 100 })));
    expect(await ranked(w)).toEqual(["zebras", ...BY_NAME.slice(0, 3), "Äpfel"]);
    expect(await ranked(w, { groups: [closed, elsewhere, unknown] })).toEqual([]);
    expect(await ranked(w, { query: "secret" })).toEqual([]);
    // A group the application changed is not listed until it is read again,
    // its rank neither.
    await w.groups.updatePublicRanks([{ did: didOf("chessclub"), rank: 50 }]);
    expect((await ranked(w))[1]).toBe("Chess Club");
    await w.groups.changed({ group: didOf("chessclub"), space: metaOf(didOf("chessclub")) });
    expect(await ranked(w)).toEqual(["zebras", "Rider Club", "Riders", "Äpfel"]);
    vi.setSystemTime(Date.now() + 1);
    expect((await w.groups.refreshPublic({ groups: [didOf("chessclub")] })).listed).toEqual([didOf("chessclub")]);
    expect(await ranked(w)).toEqual(["zebras", "Chess Club", "Rider Club", "Riders", "Äpfel"]);
    // An unlisted group keeps its rank, unused, until it is listed again.
    await w.groups.unlistPublic({ group: didOf("zebras") });
    expect(await ranked(w)).toEqual([...BY_NAME.slice(0, 3), "Äpfel"]);
    vi.setSystemTime(Date.now() + 1);
    expect((await w.groups.refreshPublic({ groups: [didOf("zebras")] })).listed).toEqual([didOf("zebras")]);
    expect((await ranked(w))[0]).toBe("zebras");
  });

  it("searches and names groups in the application's order", async () => {
    const w = await many();
    await w.groups.updatePublicRanks([{ did: didOf("riderclub"), rank: 1 }, { did: didOf("zebras"), rank: 2 }]);
    expect(await ranked(w, { query: "club" })).toEqual(["Rider Club", "Chess Club"]);
    expect(await ranked(w, { query: "rider" })).toEqual(["Rider Club", "Riders"]);
    expect(await ranked(w, { groups: [GROUP, didOf("zebras"), didOf("apples")] })).toEqual(["zebras", "Riders", "Äpfel"]);
    expect(await ranked(w, { groups: [GROUP, didOf("riderclub")], query: "club" })).toEqual(["Rider Club"]);
    // Every one of them has an "r" in its name or description.
    expect(await walk(w, { order: "rank", query: "r", limit: 1 })).toEqual(["zebras", "Rider Club", "Chess Club", "Riders", "Äpfel"]);
  });

  it("refuses a cursor of the other order, and one it did not make", async () => {
    const w = await many();
    await w.groups.updatePublicRanks([{ did: GROUP, rank: 1 }]);
    const byName = (await w.groups.listPublic({ limit: 1 })).cursor!;
    const byRank = (await w.groups.listPublic({ limit: 1, order: "rank" })).cursor!;
    const pastRanks = (await w.groups.listPublic({ limit: 2, order: "rank" })).cursor!;
    await expect(w.groups.listPublic({ cursor: byName, order: "rank" })).rejects.toThrow("invalid directory cursor");
    for (const cursor of [byRank, pastRanks]) {
      await expect(w.groups.listPublic({ cursor })).rejects.toThrow("invalid directory cursor");
      await expect(w.groups.listPublic({ cursor, order: "name" })).rejects.toThrow("invalid directory cursor");
    }
    const json = (value: unknown) => made(JSON.stringify(value));
    for (const cursor of [
      json(["1", "riders", GROUP]),
      json([true, "riders", GROUP]),
      json([{}, "riders", GROUP]),
      json([[1], "riders", GROUP]),
      json([null, null, GROUP]),
      json([1, "riders", 5]),
      json([null, "riders"]),
      json([1, "riders", GROUP, "more"]),
      made(`[1e400,"riders","${GROUP}"]`), // reads as Infinity
      made(`[-1e400,"riders","${GROUP}"]`),
      made(`[1.0,"riders","${GROUP}"]`), // not as it would be written
      made(`[1e0,"riders","${GROUP}"]`),
      made(`[-0,"riders","${GROUP}"]`),
      made(`[NaN,"riders","${GROUP}"]`),
    ])
      await expect(w.groups.listPublic({ cursor, order: "rank" })).rejects.toThrow("invalid directory cursor");
    // Only the cursors it makes, byte for byte.
    expect((await w.groups.listPublic({ cursor: json([1, "riders", GROUP]), order: "rank" })).groups).toHaveLength(4);
    expect((await w.groups.listPublic({ cursor: json([null, "riders", GROUP]), order: "rank" })).groups.map((g) => g.name))
      .toEqual(["zebras", "Äpfel"]);
    await expect(w.groups.listPublic({ cursor: `${json([1, "riders", GROUP])}=`, order: "rank" })).rejects.toThrow(TypeError);
    for (const order of ["", "Rank", "key", 1, null])
      await expect(w.groups.listPublic({ order: order as never })).rejects.toThrow("invalid order");
  });

  it("refuses ranks and groups it cannot take, and more than 500 at a time", async () => {
    const w = await many();
    const update = (ranks: unknown) => w.groups.updatePublicRanks(ranks as never);
    for (const rank of [Number.NaN, Infinity, -Infinity, "1", "", 1n, true, undefined, {}, [1]])
      await expect(update([{ did: GROUP, rank }])).rejects.toThrow(TypeError);
    for (const did of ["not a did", "", 5, undefined])
      await expect(update([{ did, rank: 1 }])).rejects.toThrow(TypeError);
    for (const ranks of [undefined, null, "x", { ranks: [] }, { groups: [] }, [null], [GROUP], [{ group: GROUP, rank: 1 }]])
      await expect(update(ranks)).rejects.toThrow(TypeError);
    await expect(update([{ did: GROUP, rank: 1 }, { did: GROUP, rank: null }])).rejects.toThrow(/once/);
    const batch = (n: number) => Array.from({ length: n }, (_, i) => ({ did: didOf(`g${i}`), rank: i - 250.5 }));
    await expect(update(batch(501))).rejects.toThrow(/500/);
    // Nothing was stored by a refused call.
    const count = async () =>
      (await w.raw.prepare("SELECT count(*) AS n FROM groups_directory_rank").first<{ n: number }>())?.n;
    expect(await count()).toBe(0);
    await update(batch(500));
    await update([{ did: GROUP, rank: -0 }]);
    expect(await count()).toBe(501);
  });
});

describe("what it costs the database", () => {
  // Executed binding calls and statements, as `call-ceilings.test.ts` counts
  // them: measured, not targets. The group host's own answers are the
  // stand-in's, so what Spaces itself spends on `authorizeSpace` is not here.
  const within = (count: { calls: number; statements: number }, calls: number, statements = calls) =>
    expect({ calls: count.calls, statements: count.statements }).toEqual({ calls, statements });

  it("lists, however many groups, in one query", async () => {
    const w = await world();
    await riders(w);
    const groups = [GROUP];
    for (let i = 0; i < 12; i++) groups.push(await addGroup(w, `group${i}`, { displayName: `Group ${i}` }));
    await w.groups.refreshPublic({ groups, limit: 50 });
    await w.groups.listPublic();
    for (const input of [{}, { limit: 100 }, { query: "group 1" }, { query: "zzz" }]) {
      within(await w.measure(() => w.groups.listPublic(input)), 1);
    }
    // A new isolate makes sure of Groups' tables and of the directory's two,
    // once each.
    w.restart();
    const first = await w.measure(() => w.groups.listPublic());
    expect(first.batches).toBe(2);
    within(first, 4, 11);
  });

  it("orders by the application's ranks in the same one query, and sets them in one call", async () => {
    const w = await world();
    await riders(w);
    const groups = [GROUP];
    for (let i = 0; i < 12; i++) groups.push(await addGroup(w, `group${i}`, { displayName: `Group ${i}` }));
    await w.groups.refreshPublic({ groups, limit: 50 });
    const ranks = groups.map((did, i) => ({ did, rank: i % 3 ? i / 7 : null }));
    // Ranks and clears together: one batch of two statements.
    within(await w.measure(() => w.groups.updatePublicRanks(ranks)), 1, 2);
    within(await w.measure(() => w.groups.updatePublicRanks(ranks.filter((item) => item.rank !== null))), 1);
    within(await w.measure(() => w.groups.updatePublicRanks([])), 0);
    // 500 ranks are bound as parameters, 50 to a statement: still one call.
    const most = Array.from({ length: 500 }, (_, i) => ({ did: didOf(`m${i}`), rank: i / 3 as number | null }));
    within(await w.measure(() => w.groups.updatePublicRanks(most)), 1, 10);
    most[0]!.rank = null;
    within(await w.measure(() => w.groups.updatePublicRanks(most)), 1, 11);
    for (const input of [{}, { limit: 100 }, { query: "group 1" }, { groups: groups.slice(0, 5) }]) {
      within(await w.measure(() => w.groups.listPublic({ ...input, order: "rank" })), 1);
    }
  });

  it("refreshes in one query to choose, the same reads for every group, and one batch to write", async () => {
    const w = await world();
    await riders(w);
    const groups = [GROUP];
    for (let i = 0; i < 3; i++) groups.push(await addGroup(w, `group${i}`, { displayName: `Group ${i}` }));
    await w.groups.listPublic(); // the directory's table exists
    // Cold, one group: choose (1), the failed first read (1), read (10), write (1).
    within(await w.measure(() => w.groups.refreshPublic({ groups: [GROUP] })), 13);
    // Each further cold group is eleven more, and the write is still one batch.
    const three = await w.measure(() => w.groups.refreshPublic({ groups: groups.slice(1), limit: 3 }));
    expect(three.result.listed).toHaveLength(3);
    expect(three.batches).toBe(1);
    within(three, 35, 37);
    // Warm (the public grant is still current): ten each, the host is not asked.
    w.calls.length = 0;
    const warm = await w.measure(() => w.groups.refreshPublic({ groups, force: true, limit: 4 }));
    expect(warm.result.listed).toHaveLength(4);
    expect(w.calls).toEqual([]);
    expect(warm.batches).toBe(1);
    within(warm, 2 + 4 * 10, 2 + 4 * 10 + 3);
    // Nothing due: one query, however many candidates.
    within(await w.measure(() => w.groups.refreshPublic({ groups, limit: 50 })), 1);
    // Every read is anonymous, and every one of them is one authorization.
    expect(w.calls.every((call) => call.startsWith("authorize anyone "))).toBe(true);
  });
});

describe("an application that does not use the directory", () => {
  const tables = async (w: World) =>
    (await w.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'groups_directory'").all()).results.length;

  it("pays nothing for it: no table, no statement in changed or in a refused open", async () => {
    const off = await plain();
    await riders(off);
    const on = await world();
    await riders(on);
    const change = (w: World) => w.measure(() => w.groups.changed({ group: GROUP, space: META }));
    // The first call on a new isolate also makes the tables.
    await change(off);
    await change(on);
    vi.setSystemTime(Date.now() + 1000);
    const [without, withIt] = [await change(off), await change(on)];
    expect(withIt.calls - without.calls).toBe(1);
    expect(withIt.statements - without.statements).toBe(1);
    expect(await tables(off)).toBe(0);
    // A refused anonymous open of a meta Space: the same.
    for (const w of [off, on]) await w.publish(META, ["member"], false);
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    const open = (w: World) => w.measure(() => w.groups.open({ space: META }));
    const [closedOff, closedOn] = [await open(off), await open(on)];
    expect(closedOff.result).toMatchObject({ read: false, reason: "refused" });
    expect(closedOn.calls - closedOff.calls).toBe(1);
    expect(await tables(off)).toBe(0);
    await expect(off.groups.refreshPublic()).rejects.toThrow(/directory/);
    await expect(off.groups.unlistPublic({ group: GROUP })).rejects.toThrow(/directory/);
    await expect(off.groups.listPublic()).rejects.toThrow(/directory/);
    await expect(off.groups.updatePublicRanks([])).rejects.toThrow(/directory/);
    expect(await tables(off)).toBe(0);
  });

  it("never fails a change or an open because the directory could not be written", async () => {
    const w = await world();
    await riders(w);
    // A table of the same name that these statements cannot use.
    await w.raw.prepare("CREATE TABLE groups_directory (unrelated TEXT)").run();
    await expect(w.groups.changed({ group: GROUP, space: META })).resolves.toBeUndefined();
    await w.publish(META, ["member"], false);
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    expect(await w.groups.open({ space: META })).toMatchObject({ read: false, reason: "refused" });
  });
});

describe("a group's own labels", () => {
  it("keep it out of the list for a `!hide` on the group, its profile or its config, until a read without the label", async () => {
    for (const uri of [GROUP, `${META}/${GROUP}/${ABOUT}/self`, `${META}/${GROUP}/${CONFIG}/self`]) {
      const w = await world();
      await riders(w);
      expect((await w.groups.refreshPublic({ groups: [GROUP] })).listed).toEqual([GROUP]);
      await w.put(META, GROUP, LABEL, "h1", { ...takedown(uri), val: "!hide" });
      expect(await w.groups.refreshPublic({ groups: [GROUP], force: true })).toMatchObject({
        closed: [GROUP],
        listed: [],
      });
      expect((await w.groups.listPublic()).groups).toEqual([]);
      await w.remove(META, GROUP, LABEL, "h1");
      vi.setSystemTime(Date.now() + 1);
      expect(await w.groups.refreshPublic({ groups: [GROUP], force: true })).toMatchObject({ listed: [GROUP] });
      expect((await w.groups.listPublic()).groups).toHaveLength(1);
    }
  });
});

describe("a query", () => {
  it("is refused when it is too long or not text", async () => {
    const w = await world();
    await expect(w.groups.listPublic({ query: "a".repeat(201) })).rejects.toThrow(TypeError);
    await expect(w.groups.listPublic({ query: 5 as never })).rejects.toThrow(TypeError);
    await expect(w.groups.listPublic({ query: "a".repeat(200) })).resolves.toEqual({ groups: [] });
  });
});

describe("an anonymous open of a meta Space", () => {
  it("leaves a row that cannot be listed for a group at an approved host, and none for any other", async () => {
    const w = await world();
    const rows = async () => (await w.raw.prepare("SELECT count(*) AS n FROM groups_directory").first<{ n: number }>())?.n;
    await w.groups.listPublic(); // the directory's table exists
    // A group this application has no host for: a visitor can name any.
    const stranger = didOf("stranger");
    expect(await w.groups.open({ space: metaOf(stranger) })).toMatchObject({ read: false });
    expect(await rows()).toBe(0);
    expect(await w.groups.open({ space: META })).toMatchObject({ read: false, reason: "refused" });
    expect(await rows()).toBe(1);
    expect((await w.groups.listPublic()).groups).toEqual([]);
  });

  it("does not let a first read that began before the host closed the group list it", async () => {
    const w = await world();
    await riders(w);
    const dir = directory(w.raw as never, { hosts: [HOST], maxAgeMs: 24 * HOUR });
    await w.groups.open({ space: META });
    const began = Date.now();
    const read = entryOf(GROUP, META, {
      about: { uri: `${META}/${GROUP}/${ABOUT}/self`, did: GROUP, cid: CID, value: { displayName: "Riders" } },
      config: undefined,
      policy: { value: { policy: { $type: "org.atgrp.policy", publicRead: true, grants: [] } } },
      labels: [],
      cutOff: false,
    }, began);
    expect(read.profile).toBeDefined();
    // The host's no reaches the application while that read is on its way
    // to the database: there is no row yet to close.
    await dir.close(GROUP, META, began + 1000);
    await dir.save([read], [], began);
    await dir.save([{ ...read, checkedAt: began + 1000 }]);
    expect((await dir.list({}, began + 2000)).groups).toEqual([]);
    // A read that began after it can list the group again.
    await dir.save([{ ...read, checkedAt: began + 3000 }], [], began + 3000);
    expect((await dir.list({}, began + 4000)).groups).toHaveLength(1);
  });

  it("does not let a first read that began before a change list the group, though none was kept", async () => {
    const w = await world();
    await riders(w);
    const began = Date.now();
    vi.setSystemTime(began + 1000);
    await w.groups.changed({ group: GROUP, space: META });
    expect((await w.raw.prepare("SELECT public FROM groups_directory").all<{ public: number }>()).results).toEqual([
      { public: -1 },
    ]);
    // A slow first pass, begun before the change, finishes after it.
    await w.groups.refreshPublic({ groups: [GROUP], now: began });
    expect((await w.groups.listPublic()).groups).toEqual([]);
    vi.setSystemTime(Date.now() + 1000);
    expect((await w.groups.refreshPublic({ groups: [GROUP] })).listed).toEqual([GROUP]);
  });
});
