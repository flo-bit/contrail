import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ALICE, BOB, CAROL, GROUP, HOST, LABEL, MEMBERS, MINUTE, spaceOf, world } from "./support/runtime.js";
import { calendar, event, instantUs, orders, upcoming } from "../examples/upcoming.js";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());
const target = spaceOf(GROUP, calendar);
const from = instantUs("2027-01-01T00:00:00Z")!;
const viewer = { did: BOB, session: "bob:issuer:1", allows: () => true };
const body = (name: string, startsAt = "2027-01-01T00:00:00.123456Z") => ({ name, startsAt, createdAt: "2026-01-01T00:00:00Z" });
async function setup() {
  const w = await world({}, { path: ":memory:", collections: { event }, types: { [calendar]: [event] }, orders });
  await w.publish(target, ["member"]);
  expect((await w.visit(BOB, target)).read).toBe(true);
  return w;
}

it("merges normalized instants with visible-only keysets and exact payloads", async () => {
  const w = await setup();
  const second = "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz";
  const other = spaceOf(second, calendar);
  await w.store.pin(second, HOST, true);
  await w.publish(spaceOf(second, "org.atgrp.members"), ["member"]);
  await w.publish(other, ["member"]);
  await w.member(BOB, ["member"], second);
  expect((await w.visit(BOB, other)).read).toBe(true);
  await w.put(other, CAROL, event, "first", body("First", "2026-12-31T19:00:00.123455-05:00"));
  await w.put(target, ALICE, event, "removed", body("Hidden"));
  await w.put(MEMBERS, GROUP, LABEL, "account", { uri: ALICE, val: "!takedown" });
  for (let i=0; i<26; i++) {
    const key = `k${String(i).padStart(2, "0")}`;
    const cid = await w.put(target, CAROL, event, key, body(key));
    if (i<13) await w.put(target, GROUP, LABEL, key, { uri: `${target}/${CAROL}/${event}/${key}`, cid, val: "!takedown" });
  }
  const query = (cursor?: string) => upcoming(w.groups, viewer, [second, GROUP, GROUP], from, cursor);
  w.calls.length = 0;
  const first = await query();
  expect(first.partial).toBe(false);
  expect(first.records.map(r => r.rkey)).toEqual(["first", "k13", "k14", "k15", "k16", "k17", "k18", "k19", "k20", "k21"]);
  expect(first.records[0].value).toMatchObject(body("First", "2026-12-31T19:00:00.123455-05:00"));
  expect(first.cursor).toBeTruthy();
  expect((await query(first.cursor)).records.map(r => r.rkey)).toEqual(["k22", "k23", "k24", "k25"]);
  expect((await query(first.cursor)).cursor).toBeUndefined();
  expect((await query(first.cursor + "A")).records).toEqual([]);
  expect((await upcoming(w.groups, { ...viewer, session: "changed" }, [GROUP,second],from,first.cursor)).restart).toBe(true);
  expect((await upcoming(w.groups, { ...viewer, did: ALICE }, [GROUP,second],from)).records).toEqual([]);
  expect((await upcoming(w.groups, { ...viewer, allows: s => s !== other }, [GROUP,second],from)).records[0].rkey).toBe("k13");
  expect(w.calls).toEqual([]);
  await w.groups.removed({ userDid: BOB, group: second });
  expect(await query(first.cursor)).toMatchObject({ restart: true, records: [] });
  expect(await query()).toMatchObject({ partial: true });
  expect((await query()).records[0].rkey).toBe("k13");
  await w.groups.removed({ userDid: BOB, group: GROUP });
  expect(await query(first.cursor)).toMatchObject({ restart: true, records: [] });
});

it("reschedules, cancels and deletes one projection key and respects removal on the next query", async () => {
  const w = await setup();
  const read = () => upcoming(w.groups, viewer, [GROUP], from);
  const put = (value: object) => w.put(target, BOB, event, "event", value);
  for (const value of [body("old", "2026-12-31T23:59:59Z"), body("bad", "2027-02-29T00:00:00Z"), { ...body("cancelled"), status: `${event}#cancelled` }]) {
    await put(body("live"));
    expect((await read()).records).toHaveLength(1);
    await put(value);
    expect((await read()).records).toEqual([]);
  }
  await put(body("live"));
  await w.remove(target, BOB, event, "event");
  expect((await read()).records).toEqual([]);
  await put(body("again"));
  w.during(/ORDER BY r.instant_us/, () => w.groups.removed({userDid: BOB, group: GROUP}));
  expect((await read()).records).toHaveLength(1);
  expect((await read()).records).toEqual([]);
  expect(w.idle()).toBe(true);
});

it("reads past 200 account labels without losing the account takedown", async () => {
  const w = await setup();
  await w.put(target, CAROL, event, "visible", body("visible"));
  await w.put(target, ALICE, event, "hidden", body("hidden"));
  await w.put(MEMBERS, GROUP, LABEL, "first", { uri: ALICE, val: "!takedown" });
  const deniedQuery = () => w.measure(() => upcoming(w.groups, { ...viewer, did: ALICE }, [GROUP], from));
  const sparse = await deniedQuery();
  for (let i = 0; i < 201; i++) {
    await w.put(MEMBERS, GROUP, LABEL, `other${i}`, { uri: BOB, val: "other" });
  }
  const page = await upcoming(w.groups, viewer, [GROUP], from);
  expect(page.partial).toBe(false);
  expect(page.records.map(row => row.rkey)).toEqual(["visible"]);
  const denied = await deniedQuery();
  expect(denied.result).toEqual({ records: [], partial: true });
  expect(denied.statements).toBe(sparse.statements); // admission only, no label overflow

  const second = "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz";
  const other = spaceOf(second, calendar);
  await w.store.pin(second, HOST, true);
  await w.publish(spaceOf(second, "org.atgrp.members"), ["member"]);
  await w.publish(other, ["member"]);
  await w.member(BOB, ["member"], second);
  expect((await w.visit(BOB, other)).read).toBe(true);
  await w.put(other, CAROL, event, "stable", body("stable"));
  w.during(/ORDER BY r.instant_us/, () => w.put(MEMBERS, GROUP, LABEL, "race", { uri: CAROL, val: "!takedown" }));
  const changed = await upcoming(w.groups, viewer, [GROUP,second], from);
  expect(changed.partial).toBe(true);
  expect(changed.restart).not.toBe(true);
  expect(changed.records.map(row => row.rkey)).toEqual(["stable"]);
});

it("normalizes nine fractional digits with an offset and floors sub-microsecond ties", () => {
  expect(instantUs("2026-12-31T19:00:00.123456789-05:00")).toBe(from + 123456);
  expect(instantUs("2027-01-01T00:00:00.1234567890Z")).toBeNull();
});

it("rejects a grant expired when the snapshot arrives", async () => {
  const w = await setup();
  await w.put(target, ALICE, event, "future", body("future"));
  w.during(/ORDER BY r.instant_us/, async () => vi.setSystemTime(Date.now()+60*MINUTE));
  expect((await upcoming(w.groups, viewer, [GROUP], from)).records).toEqual([]);
});
