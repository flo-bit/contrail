import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseSpaceUri, type HostGroupView } from "@atmo-dev/groups";
import { ALICE, BOB, FORUM, GROUP, HOST, MEMBERS, MINUTE, STAFF, world } from "./support/runtime.js";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

async function setup(rosterMaxAgeMs?: number) {
  const w = await world({ rosterMaxAgeMs }, { path: ":memory:", collections: {}, types: {} });
  const read = (space: string) => w.groups.read({ userDid: ALICE, group: GROUP, space });
  const spaces = [FORUM, STAFF];
  for (const uri of spaces) expect((await w.visit(ALICE, uri)).read).toBe(true);
  const view: HostGroupView = {
    did: GROUP, handle: "example.test", deactivated: false, roles: [],
    viewer: { member: true, roles: ["admin", "member"], actions: [] },
    spaces: [MEMBERS, ...spaces].map((uri,i) => ({ uri, type: parseSpaceUri(uri)!.type,
      policy: {publicRead:false,unlisted:false,grants: [["member","admin"],["member"],["admin"]][i].map(role => ({role, read:true,write:false,permissions:[]}))} })),
  };
  const getGroupView = vi.fn(async () => view);
  const input = { userDid:ALICE, group:GROUP, origin:HOST, spaces, getGroupView };
  await w.raw.prepare("DELETE FROM spaces_access_leases WHERE user_did=? AND space_uri<>?").bind(ALICE,MEMBERS).run();
  w.calls.length = 0;
  return { w, read, view, input };
}

it.each([undefined, 5*MINUTE])("uses one authenticated view, absolute expiry and no viewer exchanges (%s)", async option => {
  const {w,input,read} = await setup(option);
  expect((await read(FORUM)).read).toBe(false);
  const start = Date.now();
  expect((await w.groups.renew(input)).renewed.sort()).toEqual([...input.spaces].sort());
  expect(input.getGroupView).toHaveBeenCalledTimes(1);
  expect(w.calls).toEqual([]);
  const ttl = option ?? 60*MINUTE;
  // Leave the independent roster live, so it cannot hide target expiry.
  await w.raw.prepare("UPDATE spaces_access_leases SET expires_at=? WHERE space_uri=?").bind(start+ttl+1000, MEMBERS).run();
  vi.setSystemTime(start + ttl - 100);
  for (const uri of [MEMBERS,...input.spaces]) await w.synced(uri);
  for (const delta of [-1,0,1]) {
    vi.setSystemTime(start + ttl + delta);
    for (const uri of input.spaces) expect((await read(uri)).read).toBe(delta < 0);
  }
  expect(input.getGroupView).toHaveBeenCalledTimes(1);
});

it.each(["missing", "wrong type", "wrong policy", "revoked", "never accepted", "refused"])('withholds %s independently', async kind => {
  const {w,input,view,read} = await setup();
  const item = view.spaces![1];
  if(kind === 'missing') delete item.policy;
  if(kind === 'wrong type') item.type = 'org.atgrp.members';
  if(kind === 'wrong policy') item.policy!.unlisted = true;
  if(kind === 'never accepted') await w.raw.prepare('DELETE FROM groups_acceptances WHERE space_uri=?').bind(FORUM).run();
  input.getGroupView.mockImplementation(async () => {
    if(kind === 'revoked') await w.spaces.revokeAccess({userDid:ALICE, space:FORUM});
    if(kind === 'refused') await w.store.refuse(ALICE,FORUM,Date.now());
    return view;
  });
  expect((await w.groups.renew(input)).renewed).toEqual([STAFF]);
  if (kind === 'wrong policy') expect((await w.store.person(ALICE,GROUP,FORUM)).refused).toBe(false);
  expect((await read(FORUM)).read).toBe(false);
  expect((await read(STAFF)).read).toBe(true);
});

it.each(['disabled','roles','identity','duplicate','anonymous','incomplete','unavailable'])('does not renew on %s', async kind => {
  const {w,input,view,read} = await setup();
  if(kind==='disabled') view.deactivated = true;
  if(kind==='roles') view.viewer!.roles = ['member'];
  if(kind==='identity') view.did = BOB;
  if(kind==='duplicate') view.spaces!.push(view.spaces![1]);
  if(kind==='anonymous') delete view.viewer;
  if(kind==='incomplete') delete view.spaces;
  if(kind==='unavailable') input.getGroupView.mockRejectedValue(new Error('offline'));
  await expect(w.groups.renew(input)).rejects.toThrow();
  expect((await read(FORUM)).read).toBe(false);
});

it.each(['omitted','no policy','not readable'])('withdraws a warm non-target with a complete view: %s', async kind => {
  const {w,input,view,read} = await setup();
  await w.groups.renew({...input, spaces:[STAFF]});
  expect((await read(STAFF)).read).toBe(true);
  if (kind === 'omitted') view.spaces!.pop();
  if (kind === 'no policy') delete view.spaces![2].policy;
  if (kind === 'not readable') view.spaces![2].policy!.grants[0].read = false;
  expect(await w.groups.renew({...input, spaces:[FORUM]})).toEqual({renewed:[FORUM],refused:[STAFF]});
  expect((await read(STAFF)).read).toBe(false);
  expect((await read(FORUM)).read).toBe(true);
});

it.each([0, 1])('returns a denied warm sibling despite a concurrent refusal at +%i ms', async delta => {
  const {w,input,view,read} = await setup();
  await w.groups.renew({...input, spaces:[STAFF]});
  expect((await read(STAFF)).read).toBe(true);
  const refusedAt = Date.now() + delta;
  input.getGroupView.mockImplementation(async () => {
    await w.store.refuse(ALICE,STAFF,refusedAt);
    view.spaces!.pop();
    return view;
  });
  expect(await w.groups.renew({...input, spaces:[FORUM]})).toEqual({renewed:[FORUM],refused:[STAFF]});
  await w.store.accept(ALICE,STAFF,refusedAt);
  expect((await read(STAFF)).read).toBe(false);
  await w.store.accept(ALICE,STAFF,refusedAt + 1);
  expect((await read(STAFF)).read).toBe(true);
});

it('does not turn a partial view into individual channel refusals', async () => {
  const {w,input,view} = await setup();
  view.spaces = [];
  await expect(w.groups.renew(input)).rejects.toThrow();
  for (const uri of input.spaces) expect((await w.store.person(ALICE,GROUP,uri)).refused).toBe(false);
});

it('does not wake stale channels or renew their leases without a live transport', async () => {
  const {w,input,read} = await setup();
  await w.raw.prepare('UPDATE spaces_authority_sync SET synced_at=1 WHERE space_uri<>?').bind(MEMBERS).run();
  await w.raw.prepare('UPDATE spaces_credentials SET expires_at=1').run();
  expect(await w.groups.renew(input)).toEqual({ renewed: [], refused: [] });
  expect(input.getGroupView).not.toHaveBeenCalled();
  await w.synced(FORUM);
  expect(await w.groups.renew(input)).toEqual({ renewed: [FORUM], refused: [] });
  expect((await read(STAFF)).read).toBe(false);
  expect(w.calls).toEqual([]);
  expect(await w.raw.prepare('SELECT status, last_error FROM spaces_watches WHERE space_uri=?').bind(STAFF).first()).toMatchObject({status:'active',last_error:null});
});

it('a newer refusal survives earlier and concurrent approvals',async () => {
  const {w} = await setup();
  await w.store.refuse(ALICE,FORUM,123);
  for(const time of [122,123,124]) {
    await w.store.accept(ALICE,FORUM,time);
    expect((await w.store.person(ALICE,GROUP,FORUM)).refused).toBe(time<=123);
  }
});
