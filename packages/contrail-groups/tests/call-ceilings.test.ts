// What a read costs the database, over the real Spaces runtime: executed
// binding calls and statements, counted separately so that a batch cannot
// hide statement growth. The numbers are measured, not targets; a change
// that raises one has to say why here. Nothing in this file may be met by
// skipping a check: `read-sessions.test.ts` holds the checks themselves.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALICE,
  BOB,
  ERIN,
  FORUM,
  GROUP,
  MEMBERS,
  META,
  MINUTE,
  POLICY,
  POST,
  world,
  type Count,
  type World,
} from "./support/runtime.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

/** At most `calls` executed calls and `statements` statements. */
const within = (count: Count, calls: number, statements = calls) => {
  expect({ calls: count.calls, statements: count.statements }).toEqual({
    calls: expect.toSatisfy((value: number) => value <= calls, `at most ${calls} calls`),
    statements: expect.toSatisfy((value: number) => value <= statements, `at most ${statements} statements`),
  });
};
/** A read path issues no batch: every call is one statement. */
const unbatched = (count: Count) => expect(count.batches).toBe(0);

/** Alice and Bob have each opened the forum once; everything is warm. */
async function warm() {
  const w = await world();
  for (const userDid of [ALICE, BOB]) expect((await w.visit(userDid, FORUM)).read).toBe(true);
  expect((await w.visit(ALICE, META)).read).toBe(true);
  return w;
}
/** The copy of the freshness time kept by Groups is unused: as after an
 * application's own sync that did not go through `open` or `changed`. */
async function copyUnused(w: World) {
  await w.raw.prepare("UPDATE groups_spaces SET checked_at = 0").run();
}

const postUri = `${FORUM}/${BOB}/${POST}/p1`;

describe("a member's read of a group Space", () => {
  it("keeps the freshness copy from the very first exchange with the host", async () => {
    const w = await warm();
    const rows = await w.store.rows([MEMBERS, FORUM, META]);
    for (const space of [MEMBERS, FORUM, META]) expect(rows.get(space)?.checkedAt).toBeGreaterThan(0);
    // So the first warm read already costs what every later one does.
    const first = await w.measure(() => w.spaces.listSpaceRecords({ userDid: ALICE, space: FORUM, collection: POST }));
    await copyUnused(w);
    const without = await w.measure(() => w.spaces.listSpaceRecords({ userDid: ALICE, space: FORUM, collection: POST }));
    expect(first.calls).toBeLessThan(without.calls);
  });

  it("decides once per call, in a bounded number of statements", async () => {
    const w = await warm();
    // A decision from stored records ends with one more statement: that no
    // Space it read from was rewritten while it was read. One per decision,
    // so two for a read that authorizes twice. (`standing` and `takedowns`
    // read as the group and make no such decision.)
    const cases: [string, () => Promise<unknown>, calls: number, unused: number][] = [
      ["getAccess, roster", () => w.spaces.getAccess({ userDid: ALICE, space: MEMBERS }), 9, 9],
      ["getAccess, content", () => w.spaces.getAccess({ userDid: ALICE, space: FORUM }), 11, 12],
      ["one list page", () => w.spaces.listSpaceRecords({ userDid: ALICE, space: FORUM, collection: POST }), 13, 14],
      ["one list page, roster", () => w.spaces.listSpaceRecords({ userDid: ALICE, space: MEMBERS, collection: "org.atgrp.membership" }), 11, 11],
      // Authorized, read, authorized again.
      ["exact records", () => w.spaces.getSpaceRecords({ userDid: ALICE, space: FORUM, collection: POST, uris: [postUri] }), 23, 25],
      ["freshness", () => w.spaces.getSpaceFreshness({ userDid: ALICE, space: FORUM }), 12, 13],
      ["open, roster", () => w.groups.open({ userDid: ALICE, space: MEMBERS }), 10, 10],
      ["open, content", () => w.groups.open({ userDid: ALICE, space: FORUM }), 12, 16],
      ["open with its policy", () => w.groups.open({ userDid: ALICE, space: FORUM, policy: true }), 24, 29],
      ["standing", () => w.groups.standing({ userDid: ALICE, group: GROUP }), 8, 9],
      ["roles", () => w.groups.roles({ userDid: ALICE, group: GROUP }), 11, 11],
      ["roster", () => w.groups.roster({ userDid: ALICE, group: GROUP }), 23, 23],
      ["info", () => w.groups.info({ userDid: ALICE, group: GROUP }), 25, 27],
      ["takedowns", () => w.groups.takedowns({ space: FORUM }), 8, 8],
    ];
    const measured: Record<string, [number, number]> = {};
    for (const [name, work, calls] of cases) {
      const count = await w.measure(work);
      measured[name] = [count.calls, 0];
      unbatched(count);
      within(count, calls);
      expect(count.result, name).not.toBeNull();
    }
    await copyUnused(w);
    for (const [name, work, , unused] of cases) {
      await copyUnused(w); // `open` behind a page may have brought it back
      const count = await w.measure(work);
      measured[name][1] = count.calls;
      unbatched(count);
      within(count, unused);
    }
    // What was measured when these ceilings were set (copy current, unused).
    expect(measured).toEqual(Object.fromEntries(cases.map(([name, , calls, unused]) => [name, [calls, unused]])));
  });

  it("reads as the group without a decision", async () => {
    const w = await warm();
    const policyUri = `${FORUM}/${GROUP}/${POLICY}/self`;
    for (const [work, calls] of [
      [(): Promise<unknown> => w.spaces.getAccess({ userDid: GROUP, space: FORUM }), 3],
      [() => w.spaces.getSpaceFreshness({ userDid: GROUP, space: FORUM }), 3],
      [() => w.spaces.getSpaceState({ userDid: GROUP, space: FORUM }), 6],
      // The watch, the rows, and that no rewrite began in between.
      [() => w.spaces.listSpaceRecords({ userDid: GROUP, space: FORUM, collection: POST }), 4],
      [() => w.spaces.getSpaceRecords({ userDid: GROUP, space: FORUM, collection: POLICY, uris: [policyUri] }), 5],
    ] as const) {
      const count = await w.measure(work);
      unbatched(count);
      within(count, calls);
    }
  });

  it("costs a session one decision before and one after, however much it reads", async () => {
    const w = await warm();
    const session = (reads: number) =>
      w.measure(() =>
        w.spaces.readSpace({ userDid: ALICE, space: FORUM }, async (reader) => {
          let rows = 0;
          for (let read = 0; read < reads; read++) rows += (await reader.listRecords({ collection: POST })).records.length;
          return rows;
        }),
      );
    for (const [reads, calls] of [[1, 23], [3, 25], [10, 32]] as const) {
      const count = await session(reads);
      expect(count.result).toBe(3 * reads);
      unbatched(count);
      within(count, calls);
      expect(count.calls).toBe(calls);
    }
    // The same reads one by one: a decision each.
    const separate = await w.measure(async () => {
      for (let read = 0; read < 10; read++) await w.spaces.listSpaceRecords({ userDid: ALICE, space: FORUM, collection: POST });
    });
    within(separate, 130);
    expect(separate.calls).toBe(130);
  });

  it("answers someone who may not read in no more statements than someone who may", async () => {
    const w = await warm();
    for (const work of [
      (): Promise<unknown> => w.spaces.getAccess({ userDid: ERIN, space: FORUM }),
      () => w.spaces.listSpaceRecords({ userDid: ERIN, space: FORUM, collection: POST }).catch(() => null),
      () => w.groups.open({ userDid: ERIN, space: FORUM }),
      () => w.groups.roster({ userDid: ERIN, group: GROUP }),
    ]) {
      const count = await w.measure(work);
      unbatched(count);
      within(count, 12);
    }
  });
});

describe("a read of a public Space without a person", () => {
  it("is decided in three statements, and a session in two decisions", async () => {
    const w = await warm();
    await w.publish(META, ["member"], true);
    expect(await w.groups.open({ space: META })).toEqual({ read: true, via: "public" });
    expect(w.calls).toContain("authorize anyone org.atgrp.meta/self");
    w.calls.length = 0;
    const about = "org.atgrp.about";
    for (const [work, calls] of [
      // The watch, the pin with what the application wrote since, the approved edition.
      [(): Promise<unknown> => w.spaces.getAccess({ space: META }), 3],
      // A read that names nobody is checked against its edition again after
      // the query, and that no rewrite began since it was admitted.
      [() => w.spaces.listSpaceRecords({ space: META, collection: about }), 7],
      [() => w.spaces.getSpaceRecords({ space: META, collection: about, uris: [`${META}/${GROUP}/${about}/self`] }), 7],
      [() => w.groups.open({ space: META }), 4],
      [() => w.groups.open({ space: META, policy: true }), 8],
      [() => w.groups.info({ group: GROUP }), 9],
      [() => w.spaces.readSpace({ space: META }, async (reader) => {
        for (let read = 0; read < 5; read++) await reader.listRecords({ collection: about });
      }), 11],
    ] as const) {
      const count = await w.measure(work);
      unbatched(count);
      within(count, calls);
      expect(count.calls).toBe(calls);
    }
    expect(await w.groups.info({ group: GROUP })).toMatchObject({ name: "Riders", publicRead: true });
    expect(w.calls).toEqual([]);
    // A private Space stays closed to a read that names nobody, at the same cost.
    const closed = await w.measure(() => w.spaces.getAccess({ space: FORUM }));
    expect(closed.result).toEqual({ read: false });
    within(closed, 3);
  });
});

describe("schema checks", () => {
  it("cost a new isolate on an existing database two calls", async () => {
    const w = await warm();
    const count = await w.measure(async () => {
      w.restart();
      await w.spaces.getAccess({ userDid: GROUP, space: FORUM });
      await w.groups.groups({ userDid: ALICE });
    });
    // Spaces looks once at what exists; Groups runs its seven
    // `IF NOT EXISTS` statements as one batch. Then the two reads.
    expect(count.batches).toBe(1);
    within(count, 6, 12);
    expect({ calls: count.calls, statements: count.statements }).toEqual({ calls: 6, statements: 12 });
    // And the isolate after that is served warm at once.
    expect((await w.groups.open({ userDid: ALICE, space: FORUM })).read).toBe(true);
  });

  it("create an empty database in a handful of calls", async () => {
    const { createSqliteDatabase } = await import("@atmo-dev/contrail/sqlite");
    const { groupsStore } = await import("../src/store.js");
    const raw = createSqliteDatabase(":memory:");
    let calls = 0;
    let statements = 0;
    const counting = {
      ...raw,
      prepare: (sql: string) => {
        const statement = raw.prepare(sql);
        return { ...statement, run: () => (calls++, statements++, statement.run()) };
      },
      batch: (input: never[]) => (calls++, (statements += input.length), raw.batch(input)),
    };
    await groupsStore(counting as never).provenGroups(ALICE, 0);
    expect({ calls, statements }).toEqual({ calls: 1, statements: 7 });
  });
});

describe("a stale roster", () => {
  it("is not made current by a cheaper read", async () => {
    const w = await warm();
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    const count = await w.measure(() => w.spaces.getAccess({ userDid: ALICE, space: FORUM }));
    expect(count.result).toEqual({ read: false });
    within(count, 11);
  });
});
