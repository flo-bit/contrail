// The bounded reader (`groups.read`) over the real Spaces runtime and a real
// database: what it returns is what `open` and a read session return, what it
// refuses they refuse, and nothing read under one set of facts is released
// under another. Counts are of executed statements here (on SQLite a snapshot
// is one read transaction, so a change made "after" one of its statements
// lands after all of them); `bounded-read-d1.test.ts` counts calls.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALICE,
  BOB,
  CAROL,
  ERIN,
  FORUM,
  GROUP,
  LABEL,
  MEMBERS,
  MINUTE,
  POST,
  ROLE,
  STAFF,
  spaceOf,
  world,
  type World,
} from "./support/runtime.js";
import { grow } from "./support/warm-fixture.js";
import type { GroupRead, GroupReadInput } from "../src/index.js";
import { createGroupReader } from "../src/read.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

const INBOX_TYPE = "com.example.inbox";
const REPORT = "com.example.report";
const INBOX = spaceOf(GROUP, INBOX_TYPE);
const fixture = {
  path: ":memory:",
  collections: { report: REPORT },
  types: { [INBOX_TYPE]: [REPORT] },
};
export async function warm(options: Parameters<typeof world>[0] = {}) {
  const w = await world({ ownTypes: [INBOX_TYPE], ...options }, fixture);
  for (const userDid of [ALICE, BOB]) expect((await w.visit(userDid, FORUM)).read).toBe(true);
  expect((await w.visit(ALICE, STAFF)).read).toBe(true);
  // The group's own store: only admins are named by its policy, and nobody
  // is ever granted it personally.
  await w.publish(INBOX, ["admin"]);
  await w.synced(INBOX);
  for (const rkey of ["r1", "r2"]) await w.put(INBOX, GROUP, REPORT, rkey, { text: `report ${rkey}` });
  await w.settled();
  w.calls.length = 0;
  return w;
}
const posts = (userDid: string, extra: Partial<GroupReadInput> = {}): GroupReadInput => ({
  userDid,
  group: GROUP,
  space: FORUM,
  lists: [{ collection: POST }],
  takedowns: true,
  ...extra,
});
/** A snapshot's read of one collection: the scope comes from the watch. */
const reads = (short: string) => new RegExp(`JOIN isolated_records_${short}\\b`);
const uris = (found: GroupRead) => (found.read ? found.lists.map((list) => list.records.map((row) => row.uri)) : null);
/** The same page through a read session, with `takedowns()` applied. */
const legacy = async (w: World, userDid: string, space = FORUM) => {
  const rows = await w.spaces.readSpace({ userDid, space }, async (reader) =>
    (await reader.listRecords<{ uri: string; did: string; cid: string }>({ collection: POST, limit: 200 })).records,
  );
  const taken = await w.groups.takedowns({ space });
  return rows.filter((row) => !taken.hides(row.uri, row.did, row.cid)).map((row) => row.uri);
};

describe("the bounded reader", () => {
  it("withholds the 61-minute-old Garden target even after refreshing just the roster", async () => {
    const w = await warm();
    const input = { ...posts(BOB, { cleanMeta: true, gate: v => v.standing.member && v.standing.fresh }), upkeep: false };
    const before = await w.groups.read(input);
    if (!before.read) throw Error();
    w.host.readers.set(FORUM, ["admin"]);
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    await w.synced(MEMBERS);
    // Isolate control age from the independent personal deadline.
    await w.raw.prepare("UPDATE spaces_access_leases SET expires_at=?").bind(Date.now() + MINUTE).run();
    expect((await w.groups.read(input)).read).toBe(false);
    expect((await w.groups.read({ ...input, lists: [], takedowns: false, confirmRevision: before.revision })).read).toBe(false);
    expect((await w.visit(BOB, FORUM)).read).toBe(false);
    w.host.readers.set(FORUM, ["member"]);
    w.host.down = true;
    expect((await w.visit(BOB, FORUM)).read).toBe(false);
    w.host.down = false;
    expect((await w.visit(BOB, FORUM)).read).toBe(true);
    expect((await w.groups.read(input)).read).toBe(true);
  });

  it.each([-1, 0, 1, -300001])("checks the target window through release (%i ms)", async delta => {
    const w = await warm();
    await w.raw.prepare("UPDATE spaces_authority_sync SET synced_at=? WHERE space_uri=?").bind(Date.now() - 5 * MINUTE - delta, FORUM).run();
    expect((await w.groups.read(posts(BOB))).read).toBe(delta === -1);
  });

  it("returns what open, standing and a read session return, at 10 and at 10,000 members", async () => {
    const w = await warm();
    for (const size of [10, 10_000]) {
      // The roster grows; nobody's standing depends on its size.
      await w.raw.prepare("DELETE FROM isolated_records_groupMembership WHERE rkey LIKE 'did:example:%'").run();
      await w.raw.prepare(grow).bind(size - 3, ALICE, `${MEMBERS}\x001`).run();
      const costs = [];
      for (const userDid of [ALICE, BOB]) {
        const found = await w.groups.read(posts(userDid));
        expect(found).toMatchObject({ read: true, retried: false });
        if (!found.read) throw Error();
        expect(uris(found)).toEqual([await legacy(w, userDid)]);
        const standing = await w.groups.standing({ userDid, group: GROUP });
        expect(found.view.standing).toEqual(standing);
        expect(found.view.roles.map((role) => role.id).sort()).toEqual(
          (await w.groups.roles({ userDid, group: GROUP }))!.map((role) => role.id).sort(),
        );
        expect(found.view.target.published).toEqual(
          (await w.groups.open({ userDid, space: FORUM, policy: true })).policy,
        );
        costs.push(found.cost);
      }
      // Admission, labels, one page, admission: the same at either size.
      expect(costs).toEqual([
        { calls: 4, statements: 21 },
        { calls: 4, statements: 21 },
      ]);
    }
    // Without takedowns there is no label snapshot.
    expect((await w.groups.read(posts(ALICE, { takedowns: false }))).cost).toEqual({ calls: 3, statements: 17 });
    expect(w.calls).toEqual([]);
  });

  it("keeps directory writes and revisions in the two decisions", async () => {
    const w = await warm();
    const request = posts(ALICE, { cleanMeta: true });
    const first = await w.groups.read(request);
    if (!first.read) throw Error("closed");
    expect(await w.groups.read(request)).toMatchObject({ read: true, revision: first.revision });
    const confirm = { ...request, lists: [], takedowns: false, confirmRevision: first.revision };
    await expect(w.groups.read({ ...request, confirmRevision: first.revision })).rejects.toThrow();
    expect(await w.groups.read(confirm)).toMatchObject({ read: true, cost: { calls: 1 }, lists: [] });
    expect(await w.groups.read({ ...confirm, gate: () => false })).toMatchObject({ read: false });
    await w.put(FORUM, BOB, POST, "more", { text: "later" });
    const next = await w.groups.read(request);
    if (!next.read) throw Error("closed");
    expect(next.revision).not.toEqual(first.revision);
    expect(await w.groups.read(confirm)).toMatchObject({ read: false, reason: "unavailable" });
    await w.store.wrote(spaceOf(GROUP, "org.atgrp.meta"), GROUP, Date.now());
    expect(await w.groups.read(request)).toMatchObject({ read: false, reason: "unavailable" });
    expect((await w.groups.read(posts(ALICE))).read).toBe(true);
    let calls = 0;
    expect(await w.groups.read(posts(ALICE, { gate: () => {
      if (++calls === 2) vi.advanceTimersByTime(31_000);
      return true;
    } }))).toMatchObject({ read: false, reason: "unavailable" });
  });

  it("asks no host, writes nothing and issues nothing but its snapshots", async () => {
    const w = await warm();
    const before = await w.raw.prepare("SELECT total_changes() AS n").first<{ n: number }>();
    const count = await w.measure(() => w.groups.read(posts(ALICE)));
    expect(count.result.read).toBe(true);
    expect(count.statements).toBe(21);
    expect(count.batches).toBe(0);
    expect(await w.raw.prepare("SELECT total_changes() AS n").first()).toEqual(before);
    expect(w.calls).toEqual([]);
  });

  it("leaves upkeep to open, behind the answer, and to the application when told to", async () => {
    const w = await warm();
    const visited = async (space: string) =>
      Number((await w.raw.prepare("SELECT visited_at FROM groups_spaces WHERE space_uri = ?").bind(space).first<{ visited_at: number }>())?.visited_at ?? 0);
    const before = await visited(FORUM);
    // Inside the minute a visit is written down for: nothing is due.
    expect(await w.groups.read(posts(ALICE))).toMatchObject({ read: true, due: { visit: false, refresh: false, members: { visit: false, refresh: false } } });
    await w.settled();
    expect(await visited(FORUM)).toBe(before);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    // Due, and not this read's to do.
    const hands = await w.groups.read(posts(ALICE, { upkeep: false } as never));
    expect(hands).toMatchObject({ read: true, due: { visit: true, members: { visit: true } } });
    await w.settled();
    expect(await visited(FORUM)).toBe(before);
    // Due, and done by open once the answer is out.
    expect((await w.groups.read(posts(ALICE))).read).toBe(true);
    await w.settled();
    expect(await visited(FORUM)).toBeGreaterThan(before);
    expect(await visited(MEMBERS)).toBeGreaterThan(before);
    expect(w.calls).toEqual([]);
  });

  it("is closed to everyone open would have to ask the host about", async () => {
    const w = await warm();
    const closed = { read: false, reason: "closed" };
    // Never a member; a member who never opened this Space; a Space whose
    // policy does not name their role.
    expect(await w.groups.read(posts(ERIN))).toMatchObject(closed);
    expect(await w.groups.read(posts(CAROL))).toMatchObject(closed);
    expect(await w.groups.read(posts(BOB, { space: STAFF }))).toMatchObject(closed);
    expect(await w.groups.read(posts(ALICE, { space: STAFF }))).toMatchObject({ read: true });
    // And the session agrees in each case.
    for (const [userDid, space] of [[ERIN, FORUM], [CAROL, FORUM], [BOB, STAFF]])
      await expect(legacy(w, userDid, space)).rejects.toMatchObject({ code: "Forbidden" });
    // The application's own gate, on top.
    expect(await w.groups.read(posts(ALICE, { gate: (view) => view.standing.roles.includes("nobody") }))).toMatchObject(closed);
    expect(await w.groups.read(posts(ALICE, { gate: (view) => view.standing.actions.includes("group.configure") }))).toMatchObject({ read: true });
    expect(w.calls).toEqual([]);
  });

  /** Everything that takes a member's read away, or changes what it rests on. */
  const changes: [name: string, change: (w: World) => Promise<unknown>, after: "closed" | "open"][] = [
    ["the application removes them", (w) => w.groups.removed({ userDid: BOB, group: GROUP }), "closed"],
    ["their proof of membership is dropped", (w) => w.store.unprove(BOB, GROUP), "closed"],
    ["the host refuses them for the Space", (w) => w.store.refuse(BOB, FORUM, Date.now()), "closed"],
    ["the host refuses them for the roster", (w) => w.store.refuse(BOB, MEMBERS, Date.now()), "closed"],
    ["their membership is removed from the roster", (w) => w.member(BOB, null), "closed"],
    ["their roles change", (w) => w.member(BOB, ["member", "guide"]), "closed"],
    ["the Space's policy is replaced by one that still lets them in", (w) => w.publish(FORUM, ["member", "admin", "guide"]), "closed"],
    ["the Space's policy stops letting them in", (w) => w.publish(FORUM, ["nobody"]), "closed"],
    ["the roster's policy is replaced", (w) => w.publish(MEMBERS, ["member", "admin", "guide"]), "closed"],
    ["the application wrote to the roster and has not synced since", (w) => w.store.wrote(MEMBERS, GROUP, Date.now() + 1), "closed"],
    ["the Space is paused", (w) => w.storage.updateWatch(w.raw, FORUM, { status: "paused" }), "closed"],
    ["the roster is paused", (w) => w.storage.updateWatch(w.raw, MEMBERS, { status: "paused" }), "closed"],
    ["the Space generation is replaced", (w) => w.raw.prepare("UPDATE spaces_watches SET generation = 2 WHERE space_uri = ?").bind(FORUM).run(), "closed"],
    ["the group's host moved", (w) => w.raw.prepare("UPDATE groups_hosts SET moved = 1").run(), "closed"],
    ["a writer's copy of the Space is being rewritten", (w) => w.rewrite.begin(FORUM, BOB), "closed"],
    ["the roster is being rewritten", (w) => w.rewrite.begin(MEMBERS, GROUP), "closed"],
    ["the roster is older than its window", async () => vi.setSystemTime(Date.now() + 6 * MINUTE), "closed"],
    // Changes that leave them every right to read: read again, once.
    ["someone posts", (w) => w.put(FORUM, ALICE, POST, "new", { text: "new" }), "open"],
    ["the group takes a post down", (w) => w.put(FORUM, GROUP, LABEL, "hide", { uri: `${FORUM}/${BOB}/${POST}/p1`, val: "!takedown" }), "open"],
    ["a role is redefined", (w) => w.put(MEMBERS, GROUP, ROLE, "guide", { permissions: [] }), "open"],
    ["a rewrite of the Space begins and ends", async (w) => { await w.rewrite.begin(FORUM, BOB); await w.rewrite.finish(FORUM, BOB); }, "open"],
  ];
  describe.each(changes)("when %s", (_name, change, after) => {
    it("refuses or re-reads when it happened before the read", async () => {
      const w = await warm();
      await change(w);
      const found = await w.groups.read(posts(BOB));
      expect(found.read).toBe(after === "open");
      if (!found.read) expect(found.reason).toBe("closed");
      else expect(uris(found)).toEqual([await legacy(w, BOB)]);
    });
    it.each([
      ["after admission", /FROM groups_refusals/, 0],
      ["after the labels were read", reads("groupLabel"), 1],
      ["after the page was read", reads("post"), 0],
    ] as const)("releases nothing read before it when it lands %s", async (_when, pattern, skip) => {
      const w = await warm();
      let landed = false;
      w.during(pattern, async () => {
        landed = true;
        await change(w);
      }, skip);
      const found = await w.groups.read(posts(BOB));
      expect(landed).toBe(true);
      if (after === "closed") {
        // Six minutes in the middle of a read is also past the reader's own limit.
        expect(found).toMatchObject({ read: false, reason: _name.includes("window") ? expect.stringMatching(/^(closed|unavailable)$/) : "closed" });
        return;
      }
      // Still theirs to read, on other rows: everything is read again and
      // the answer is the one a read starting now gives.
      expect(found).toMatchObject({ read: true, retried: true });
      expect(uris(found)).toEqual([await legacy(w, BOB)]);
      expect(uris(found)).toEqual(uris(await w.groups.read(posts(BOB))));
    });
  });

  it("gives up after one fresh start when writers do not hold still", async () => {
    const w = await warm();
    let writes = 0;
    const busy = () =>
      w.during(reads("post"), async () => {
        await w.put(FORUM, ALICE, POST, `busy${++writes}`, { text: "busy" });
        if (writes < 2) busy();
      });
    busy();
    expect(await w.groups.read(posts(BOB))).toMatchObject({ read: false, reason: "unavailable" });
    expect(writes).toBe(2);
    // Nothing was lost by it: the next read is whole.
    const next = await w.groups.read(posts(BOB));
    expect(next).toMatchObject({ read: true, retried: false });
    expect(uris(next)![0]).toHaveLength(5);
  });

  it("releases nothing when a personal grant or a revocation changes while reading", async () => {
    const w = await warm();
    w.during(reads("post"), () => w.spaces.revokeAccess({ userDid: BOB, space: FORUM }));
    expect(await w.groups.read(posts(BOB))).toMatchObject({ read: false, reason: "closed" });
    // The revocation is counted even where no grant was left to drop.
    const again = await w.groups.read(posts(BOB));
    w.during(reads("post"), () => w.spaces.revokeAccess({ userDid: BOB, space: MEMBERS }));
    expect(await w.groups.read(posts(BOB))).toMatchObject({ read: false, reason: "closed" });
    expect(again.read).toBe((await w.groups.open({ userDid: BOB, space: FORUM })).via === "roster");
    // The gate is asked again at the end, after the last statement.
    let asked = 0;
    expect(await w.groups.read(posts(ALICE, { gate: () => ++asked < 2 }))).toMatchObject({ read: false, reason: "closed" });
    expect(asked).toBe(2);
  });

  it("applies the group's takedowns as takedowns() does, and shows nothing past the label limit", async () => {
    const w = await warm();
    const p1 = `${FORUM}/${BOB}/${POST}/p1`;
    await w.put(FORUM, GROUP, LABEL, "one", { uri: p1, val: "!takedown" });
    const hidden = await w.groups.read(posts(ALICE));
    expect(uris(hidden)![0]).toEqual(await legacy(w, ALICE));
    expect(uris(hidden)![0]).toEqual([`${FORUM}/${BOB}/${POST}/p3`, `${FORUM}/${BOB}/${POST}/p2`]);
    // An account taken down in the roster is gone from every Space.
    await w.put(MEMBERS, GROUP, LABEL, "account", { uri: BOB, val: "!takedown" });
    expect(uris(await w.groups.read(posts(ALICE)))).toEqual([[]]);
    await w.remove(MEMBERS, GROUP, LABEL, "account");
    await w.remove(FORUM, GROUP, LABEL, "one");
    expect(uris(await w.groups.read(posts(ALICE)))![0]).toHaveLength(3);
    // 10,001 labels: read in pages of 200, then nothing is shown.
    await w.raw
      .prepare(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10001)
         INSERT INTO isolated_records_groupLabel(scope_key,uri,did,rkey,cid,record,time_us,indexed_at)
         SELECT ?, ? || i, ?, 'l' || i, 'cid', '{"uri":"at://x/y/z","val":"!warn"}', 5, 5 FROM n`,
      )
      .bind(`${FORUM}\x001`, `${FORUM}/${GROUP}/${LABEL}/l`, GROUP)
      .run();
    const flooded = await w.groups.read(posts(ALICE));
    expect(flooded).toMatchObject({ read: false, reason: "unavailable" });
    expect(flooded.cost.statements).toBeLessThanOrEqual(100);
    expect((await w.groups.takedowns({ space: FORUM })).hides(p1, BOB, "")).toBe(true);
  });

  it("pages by an exact seek, also through many records of one time", async () => {
    const w = await warm();
    await w.raw
      .prepare(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
         INSERT INTO isolated_records_post(scope_key,uri,did,rkey,cid,record,time_us,indexed_at)
         SELECT scope_key, uri || printf('%04d', i), did, rkey || printf('%04d', i), cid, record, 7, 7
         FROM isolated_records_post CROSS JOIN n WHERE scope_key = ? AND rkey = 'p1'`,
      )
      .bind(1000, `${FORUM}\x001`)
      .run();
    const all = await w.raw
      .prepare("SELECT uri FROM isolated_records_post WHERE scope_key = ? ORDER BY time_us DESC, uri ASC")
      .bind(`${FORUM}\x001`)
      .all<{ uri: string }>();
    expect(all.results).toHaveLength(1003);
    // Every page in one read.
    const whole = await w.groups.read(posts(ALICE, { takedowns: false, lists: [{ collection: POST, pages: 10 }] }));
    expect(uris(whole)![0]).toEqual(all.results.map((row) => row.uri));
    expect(whole.read && whole.lists[0].after).toBeUndefined();
    // And continued across reads, each admitted afresh.
    const seen: string[] = [];
    let after;
    do {
      const found: GroupRead = await w.groups.read(
        posts(ALICE, { takedowns: false, lists: [{ collection: POST, limit: 150, pages: 2, after }] }),
      );
      if (!found.read) throw Error("closed");
      seen.push(...found.lists[0].records.map((row) => row.uri));
      after = found.lists[0].after;
    } while (after);
    expect(seen).toEqual(all.results.map((row) => row.uri));
    // A list can stop itself.
    const some = await w.groups.read(
      posts(ALICE, { takedowns: false, lists: [{ collection: POST, pages: 10, more: (rows) => rows.length < 400 }] }),
    );
    expect(uris(some)![0]).toHaveLength(400);
    expect(some.read && some.lists[0].after).toBeDefined();
  });

  it("reads a list of the members Space beside the Space asked for, in the same snapshot", async () => {
    const w = await warm();
    await w.put(MEMBERS, GROUP, "org.atgrp.rule", "one", { title: "Be kind" });
    // Bob wrote a rule-shaped record of his own nowhere; the group's is the only one asked for.
    await w.put(MEMBERS, GROUP, LABEL, "account", { uri: GROUP, val: "!takedown" });
    const found = await w.groups.read(
      posts(ALICE, { lists: [{ collection: POST }, { collection: "org.atgrp.rule", did: GROUP, in: "members" }] }),
    );
    if (!found.read) throw Error("closed");
    expect(found.lists[1].records.map((row) => [row.uri, row.value])).toEqual([
      [`${MEMBERS}/${GROUP}/org.atgrp.rule/one`, { $type: "org.atgrp.rule", title: "Be kind" }],
    ]);
    expect(found.cost).toEqual({ calls: 4, statements: 22 });
    // A collection the members Space does not hold is refused, not read from the target.
    await expect(
      w.groups.read(posts(ALICE, { lists: [{ collection: POST, in: "members" }] })),
    ).rejects.toMatchObject({ code: "InvalidRequest" });
  });

  it("refuses to decide on more role definitions than it reads", async () => {
    const w = await warm();
    await w.raw
      .prepare(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200)
         INSERT INTO isolated_records_groupRole(scope_key,uri,did,rkey,cid,record,time_us,indexed_at)
         SELECT scope_key, uri || i, did, rkey || i, cid, record, time_us, indexed_at
         FROM isolated_records_groupRole CROSS JOIN n WHERE rkey = 'member'`,
      )
      .run();
    expect(await w.groups.read(posts(ALICE))).toMatchObject({ read: false, reason: "unavailable" });
  });

  describe("a store only the group reads", () => {
    const inbox = (userDid: string, extra: Partial<GroupReadInput> = {}): GroupReadInput => ({
      userDid,
      group: GROUP,
      space: INBOX,
      lists: [{ collection: REPORT, did: GROUP }],
      // The application's own rule: the stored policy names one of their roles.
      gate: (view) =>
        ((view.target.published as { policy: { grants: { role: string }[] } }).policy.grants ?? []).some((grant) =>
          view.standing.roles.includes(grant.role),
        ),
      ...extra,
    });
    it("is read for a member the application's gate lets through, who holds no grant for it", async () => {
      const w = await warm();
      expect((await w.spaces.getAccess({ userDid: ALICE, space: INBOX })).read).toBe(false);
      const found = await w.groups.read(inbox(ALICE));
      expect(uris(found)).toEqual([[`${INBOX}/${GROUP}/${REPORT}/r2`, `${INBOX}/${GROUP}/${REPORT}/r1`]]);
      expect(found.cost).toEqual({ calls: 3, statements: 17 });
      // Bob is a member without the role; Erin is nobody; neither passes.
      expect(await w.groups.read(inbox(BOB))).toMatchObject({ read: false, reason: "closed" });
      expect(await w.groups.read(inbox(ERIN))).toMatchObject({ read: false, reason: "closed" });
      expect(w.calls).toEqual([]);
    });
    it("is never read without the application's gate, and for every member only when the gate says so", async () => {
      const w = await warm();
      const none = await w.measure(() => w.groups.read(inbox(BOB, { gate: undefined })).catch((error) => error));
      // Refused as a request, before anything is read: not an answer about Bob.
      expect(none.result).toBeInstanceOf(TypeError);
      expect(none.statements).toBe(0);
      await expect(w.groups.read(inbox(ALICE, { gate: undefined }))).rejects.toThrow("needs a gate");
      await expect(w.groups.read(inbox(ALICE, { gate: true as never }))).rejects.toThrow("needs a gate");
      // A confirmation is the same read: no gate, no confirmation.
      const first = await w.groups.read(inbox(ALICE));
      if (!first.read) throw Error("closed");
      const confirm = { lists: [], confirmRevision: first.revision };
      await expect(w.groups.read(inbox(ALICE, { ...confirm, gate: undefined }))).rejects.toThrow("needs a gate");
      expect(await w.groups.read(inbox(ALICE, confirm))).toMatchObject({ read: true, revision: first.revision });
      expect(await w.groups.read(inbox(BOB, confirm))).toMatchObject({ read: false, reason: "closed" });
      // An application that means every member says so.
      const everyone = await w.groups.read(inbox(BOB, { gate: () => true }));
      expect(uris(everyone)).toEqual(uris(first));
      // Which is still a member with fresh standing, never anyone at all.
      expect(await w.groups.read(inbox(ERIN, { gate: () => true }))).toMatchObject({ read: false, reason: "closed" });
      // A Space people are granted is decided by the index with or without a gate.
      expect((await w.groups.read(posts(BOB, { gate: undefined }))).read).toBe(true);
      expect(w.calls).toEqual([]);
    });
    it("is not read as the group for a type that was not registered for it", async () => {
      const w = await warm({ ownTypes: [] });
      expect(await w.groups.read(inbox(ALICE))).toMatchObject({ read: false, reason: "closed" });
      // Nor is a content Space ever read that way because the caller says so.
      expect(await w.groups.read(posts(CAROL))).toMatchObject({ read: false, reason: "closed" });
    });
    it.each([
      ["they are removed", (w: World) => w.groups.removed({ userDid: ALICE, group: GROUP })],
      ["they lose the role", (w: World) => w.member(ALICE, ["member"])],
      ["the roster goes stale", async () => vi.setSystemTime(Date.now() + 6 * MINUTE)],
      ["the store's policy changes", (w: World) => w.publish(INBOX, ["nobody"])],
      ["the store is being rewritten", (w: World) => w.rewrite.begin(INBOX, GROUP)],
    ])("releases nothing once %s, before or while reading", async (_name, change) => {
      const before = await warm();
      await change(before);
      expect(await before.groups.read(inbox(ALICE))).toMatchObject({ read: false, reason: "closed" });
      const w = await warm();
      w.during(reads("report"), () => change(w));
      const found = await w.groups.read(inbox(ALICE));
      expect(found.read).toBe(false);
    });
  });

  // A host's own exception rests on the person's live grant alone. A
  // snapshot is taken at one time and decided on at a later one.
  describe("a grant that runs out while the snapshot is read", () => {
    async function excepted() {
      const w = await warm();
      // Erin is in no roster; the host lets her into the roster and the
      // forum all the same.
      for (const space of [MEMBERS, FORUM]) w.host.exceptions.add(`${ERIN} ${space}`);
      expect(await w.visit(ERIN, FORUM)).toMatchObject({ read: true, via: "host" });
      const request = posts(ERIN, { takedowns: false });
      const first = await w.groups.read(request);
      if (!first.read) throw Error("closed");
      expect(first.view.target.lease).not.toBeNull();
      // A second is left of her grants: well inside the reader's own limit.
      await w.raw.prepare("UPDATE spaces_access_leases SET expires_at = ? WHERE user_did = ?").bind(Date.now() + 1_000, ERIN).run();
      const left = async () =>
        Number((await w.raw.prepare("SELECT MIN(expires_at) AS at FROM spaces_access_leases WHERE user_did = ? AND space_uri = ?").bind(ERIN, FORUM).first<{ at: number }>())!.at) - Date.now();
      /** Time passes while the nth snapshot is being read. */
      const slow = (nth: number, ms: () => Promise<number>) =>
        w.during(/FROM groups_refusals/, async () => vi.advanceTimersByTime(await ms()), nth - 1);
      return { w, request, first, left, slow };
    }
    it("releases nothing when it is the closing snapshot", async () => {
      const { w, request, left, slow } = await excepted();
      // Live when the closing snapshot's statements ran, over when it answered.
      slow(2, left);
      expect(await w.groups.read(request)).toMatchObject({ read: false, reason: "closed" });
      expect(w.idle()).toBe(true);
      // Not a moment earlier.
      const { w: other, request: same, left: remaining, slow: later } = await excepted();
      later(2, async () => (await remaining()) - 1);
      expect(await other.groups.read(same)).toMatchObject({ read: true });
    });
    it("releases nothing when it is the opening snapshot or a confirmation", async () => {
      const { w, request, first, left, slow } = await excepted();
      const confirm = { ...request, lists: [], confirmRevision: first.revision };
      expect(await w.groups.read(confirm)).toMatchObject({ read: true });
      slow(1, left);
      expect(await w.groups.read(confirm)).toMatchObject({ read: false, reason: "closed" });
      expect(w.idle()).toBe(true);
      expect(await w.groups.read(request)).toMatchObject({ read: false, reason: "closed" });
    });
    it("is decided at the reader's own time, after the snapshot answered", async () => {
      const { w, request, left } = await excepted();
      // A runtime whose answer arrives late, still naming the grant as live.
      const late = (after: number) => {
        let calls = 0;
        return createGroupReader(
          {
            snapshot: async (input) => {
              const found = await w.spaces.snapshot(input);
              if (++calls === after) vi.advanceTimersByTime(await left());
              return found;
            },
          },
          w.db as never,
          { ownTypes: new Set(), rosterMaxAgeMs: 5 * MINUTE, membersWarmMs: 7 * 24 * 60 * MINUTE, visitStepMs: MINUTE },
        );
      };
      expect(await late(0)(request)).toMatchObject({ read: true });
      // Admission, one page, admission.
      expect(await late(3)(request)).toMatchObject({ read: false, reason: "closed" });
    });
    it("cannot be replaced by a membership proof", async () => {
      const w = await warm();
      // Bob's grant from the host runs out mid-read.
      await w.raw.prepare("UPDATE spaces_access_leases SET expires_at = ? WHERE user_did = ?").bind(Date.now() + 10, BOB).run();
      w.during(/FROM groups_refusals/, async () => vi.advanceTimersByTime(10), 1);
      const found = await w.groups.read(posts(BOB));
      expect(w.idle()).toBe(true);
      // The grant going is a change in what the two admissions saw, so this
      // read is not released; the next one needs a new personal grant.
      expect(found).toMatchObject({ read: false, reason: "closed" });
      const next = await w.groups.read(posts(BOB));
      expect(next).toMatchObject({ read: false, reason: "closed" });
    });
  });

  it("says unsupported, deciding nothing, on a database without a snapshot read", async () => {
    const w = await warm();
    (w.raw as { readBatch?: unknown }).readBatch = undefined;
    w.restart();
    expect(await w.groups.read(posts(ALICE))).toEqual({ read: false, reason: "unsupported", cost: { calls: 0, statements: 0 } });
    // Its other readers are untouched.
    expect((await w.groups.open({ userDid: ALICE, space: FORUM })).read).toBe(true);
  });

  it("says unsupported, deciding nothing, where a Space type has no snapshot rule", async () => {
    const without = await world({}, { ...fixture, types: {} });
    const count = await without.measure(() => without.groups.read({ userDid: ALICE, group: GROUP, space: INBOX }));
    expect(count.result).toMatchObject({ read: false, reason: "unsupported" });
    expect(count.statements).toBe(0);
  });
});
