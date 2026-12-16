// Acting as the group, against a mocked group host: the group's own records are kept by the fake
// (tests/fixtures/network.ts), and each host method or refusal is set per test. The same calls
// run against a real host 0.14.0 in integration/snowglobe.
import { beforeEach, describe, expect, it } from 'vitest';
import { GroupsError } from '../../src/client/errors.js';
import { nextTid } from '../../src/client/group.js';
import { blobCid } from '../../src/client/space/cid.js';
import { createGroups, type GroupClient, type Groups } from '../../src/client/index.js';
import { inboxSpaceUri, membersSpaceUri, metaSpaceUri } from '../../src/client/ids.js';
import {
	ALICE,
	BOB,
	FakeNetwork,
	GROUP,
	json,
	PLC,
	xrpcError,
	type Call
} from './fixtures/network.js';

const failure = async (promise: Promise<unknown>) =>
	promise.then(
		() => ['resolved'],
		(e: unknown) =>
			e instanceof GroupsError ? [e.kind, e.reason, e.source, e.error] : [`other: ${String(e)}`]
	);

const META = metaSpaceUri(GROUP);
const MEMBERS = membersSpaceUri(GROUP);
const NOW = '2026-12-01T10:00:00.000Z';
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

let network: FakeNetwork;
let groups: Groups;
let calls: Call[];
let own: Record<string, (call: Call, request: Request) => Response | Promise<Response>>;
let group: GroupClient;

const sent = (nsid: string) => calls.filter((call) => call.nsid === nsid);
const record = (space: string, collection: string, rkey: string) =>
	network.records.get(`${space}|${GROUP}|${collection}|${rkey}`);

beforeEach(async () => {
	network = await FakeNetwork.create();
	groups = createGroups({ fetch: network.fetch, plcUrl: PLC, dohUrl: null });
	calls = [];
	own = {};
	group = groups.group(network.session(GROUP, calls, own));
	network.put(META, GROUP, 'org.atgrp.about', 'self', {
		displayName: 'Riders',
		description: 'We ride.',
		pinned: 'kept'
	});
	network.put(META, GROUP, 'org.atgrp.config', 'self', { joinPolicy: 'approval' });
	network.put(MEMBERS, GROUP, 'org.atgrp.role', 'member', { default: true });
	network.put(MEMBERS, GROUP, 'org.atgrp.role', 'admin', {
		permissions: ['include:org.atgrp.authManageAdmin'],
		canAssign: ['*']
	});
	network.put(MEMBERS, GROUP, 'org.atgrp.membership', ALICE, {
		roles: ['member', 'admin'],
		createdAt: NOW
	});
});

describe('join requests', () => {
	it('lists the waiting requests a page at a time', async () => {
		own['org.atgrp.listJoinRequests'] = (call) =>
			json({
				requests: [
					{
						member: BOB,
						createdAt: NOW,
						message: 'hi',
						actor: { did: BOB, handle: 'bob.example' }
					},
					{ member: 'nope', createdAt: NOW }
				],
				...(call.query.cursor ? {} : { cursor: '41' })
			});
		const first = await group.listJoinRequests({ limit: 500 });
		expect(first).toEqual({
			items: [{ member: BOB, createdAt: NOW, message: 'hi', handle: 'bob.example' }],
			cursor: '41'
		});
		expect(calls[0].query).toEqual({ group: GROUP, limit: '100' });
		expect((await group.listJoinRequests({ cursor: first.cursor })).cursor).toBeUndefined();
	});

	it('admits by creating the membership, with the default roles', async () => {
		network.put(MEMBERS, GROUP, 'org.atgrp.role', 'newcomer', { default: true });
		const membership = await group.admit(BOB);
		expect(membership.roles).toEqual(['member', 'newcomer']);
		const write = sent('com.atproto.space.createRecord')[0].body;
		expect(write).toMatchObject({
			space: MEMBERS,
			repo: GROUP,
			collection: 'org.atgrp.membership',
			rkey: BOB,
			record: { $type: 'org.atgrp.membership', roles: ['member', 'newcomer'] }
		});
		expect(record(MEMBERS, 'org.atgrp.membership', BOB)).toBeDefined();
	});

	it('admits with the roles given, `member` always among them', async () => {
		expect((await group.admit(BOB, { roles: ['admin'] })).roles).toEqual(['member', 'admin']);
		expect(sent('com.atproto.space.listRecords')).toHaveLength(0);
		expect((await failure(group.admit('did:plc:carol', { roles: ['Not A Role'] })))[1]).toBe(
			'invalid-request'
		);
	});

	it("never overwrites a member, and names the host's refusals", async () => {
		expect((await failure(group.admit(ALICE)))[1]).toBe('already-exists');
		expect(record(MEMBERS, 'org.atgrp.membership', ALICE)).toMatchObject({
			roles: ['member', 'admin']
		});
		for (const [error, reason] of [
			['JoinRequestNotFound', 'request-not-found'],
			['NotAssignable', 'not-assignable'],
			['MemberRole', 'member-role-required']
		]) {
			own['com.atproto.space.createRecord'] = () => xrpcError(400, error);
			expect(await failure(group.admit(BOB)), error).toEqual(['refused', reason, 'host', error]);
		}
		own['com.atproto.space.createRecord'] = () => xrpcError(403, 'Forbidden');
		expect((await failure(group.admit(BOB)))[1]).toBe('no-permission');
	});

	it('writes a did:web member with a port at the key the host keeps', async () => {
		await group.admit('did:web:localhost%3A2583');
		expect(sent('com.atproto.space.createRecord')[0].body?.rkey).toBe('did:web:localhost:2583');
	});

	it('denies a request', async () => {
		own['org.atgrp.denyJoinRequest'] = () => json({});
		await group.denyJoinRequest(BOB);
		expect(calls[0].body).toEqual({ group: GROUP, member: BOB });
		own['org.atgrp.denyJoinRequest'] = () => xrpcError(400, 'JoinRequestNotFound');
		expect((await failure(group.denyJoinRequest(BOB)))[1]).toBe('request-not-found');
		expect((await failure(group.denyJoinRequest('bob')))[1]).toBe('invalid-request');
	});
});

describe('what a session that no longer works looks like', () => {
	it('asks for a new approval when the scope lacks the permission or the session is dead', async () => {
		own['org.atgrp.listJoinRequests'] = () => xrpcError(403, 'ScopeMissing');
		expect((await failure(group.listJoinRequests())).slice(0, 2)).toEqual([
			'reauthorize',
			'no-permission'
		]);
		own['org.atgrp.listJoinRequests'] = () => xrpcError(401, 'invalid_token');
		expect((await failure(group.listJoinRequests())).slice(0, 3)).toEqual([
			'reauthorize',
			undefined,
			'host'
		]);
	});

	it('reads a lost role as a refusal, and an outage as an outage', async () => {
		own['org.atgrp.listJoinRequests'] = () => xrpcError(403, 'Forbidden');
		expect((await failure(group.listJoinRequests())).slice(0, 2)).toEqual([
			'refused',
			'no-permission'
		]);
		own['org.atgrp.listJoinRequests'] = () => xrpcError(400, 'RepoDeactivated');
		expect((await failure(group.listJoinRequests()))[1]).toBe('deactivated');
		own['org.atgrp.listJoinRequests'] = () => new Response('<html>', { status: 502 });
		expect((await failure(group.listJoinRequests()))[0]).toBe('unavailable');
	});
});

describe('members', () => {
	it('changes roles with an update, keeping `member` and the join date', async () => {
		network.put(MEMBERS, GROUP, 'org.atgrp.membership', BOB, { roles: ['member'], createdAt: NOW });
		expect(await group.setMemberRoles(BOB, ['admin'])).toEqual({
			did: BOB,
			roles: ['member', 'admin'],
			createdAt: NOW
		});
		expect(sent('com.atproto.space.applyWrites')[0].body).toEqual({
			space: MEMBERS,
			repo: GROUP,
			writes: [
				{
					$type: 'com.atproto.space.applyWrites#update',
					collection: 'org.atgrp.membership',
					rkey: BOB,
					value: { $type: 'org.atgrp.membership', roles: ['member', 'admin'], createdAt: NOW }
				}
			]
		});
		expect(sent('com.atproto.space.putRecord')).toHaveLength(0);
	});

	it('never admits by changing roles', async () => {
		expect(await failure(group.setMemberRoles(BOB, ['member']))).toEqual([
			'refused',
			'record-not-found',
			'local',
			undefined
		]);
		expect(sent('com.atproto.space.applyWrites')).toHaveLength(0);
		expect(record(MEMBERS, 'org.atgrp.membership', BOB)).toBeUndefined();
	});

	it("names the host's refusals of a role change and a removal", async () => {
		own['com.atproto.space.applyWrites'] = () => xrpcError(400, 'LastConfigurer');
		expect((await failure(group.setMemberRoles(ALICE, [])))[1]).toBe('last-admin');
		own['com.atproto.space.deleteRecord'] = () => xrpcError(400, 'NotAssignable');
		expect((await failure(group.removeMember(ALICE)))[1]).toBe('not-assignable');
	});

	it('removes a member by deleting the membership', async () => {
		network.put(MEMBERS, GROUP, 'org.atgrp.membership', BOB, { roles: ['member'], createdAt: NOW });
		await group.removeMember(BOB);
		expect(sent('com.atproto.space.deleteRecord')[0].body).toEqual({
			space: MEMBERS,
			repo: GROUP,
			collection: 'org.atgrp.membership',
			rkey: BOB
		});
		expect(record(MEMBERS, 'org.atgrp.membership', BOB)).toBeUndefined();
	});
});

describe('invites', () => {
	const INBOX = inboxSpaceUri(BOB);

	it("writes an invite into the invitee's inbox, at a key of its own", async () => {
		const sentInvite = await group.invite(BOB, {
			message: ' Ride with us ',
			expiresAt: new Date(Date.now() + 86_400_000)
		});
		expect(sentInvite.alreadyWaiting).toBe(false);
		expect(sentInvite.uri).toBe(`${INBOX}/${GROUP}/org.atgrp.invite/${sentInvite.rkey}`);
		expect(sentInvite.rkey).toMatch(/^[234567a-z]{13}$/);
		const write = sent('com.atproto.space.createRecord')[0].body!;
		expect(write).toMatchObject({
			space: INBOX,
			repo: GROUP,
			collection: 'org.atgrp.invite',
			rkey: sentInvite.rkey
		});
		expect(write.record).toMatchObject({ $type: 'org.atgrp.invite', message: 'Ride with us' });
		expect(Date.parse((write.record as { expiresAt: string }).expiresAt)).toBeGreaterThan(
			Date.now()
		);
	});

	it('says when an invite was waiting already, which the host answers instead', async () => {
		own['com.atproto.space.createRecord'] = () =>
			json({ uri: `${INBOX}/${GROUP}/org.atgrp.invite/3earlierearlie`, cid: CID });
		expect(await group.invite(BOB)).toEqual({
			uri: `${INBOX}/${GROUP}/org.atgrp.invite/3earlierearlie`,
			rkey: '3earlierearlie',
			alreadyWaiting: true
		});
	});

	it('refuses an expiry in the past, a long message and a bad DID before asking', async () => {
		expect((await failure(group.invite(BOB, { expiresAt: new Date(Date.now() - 1000) })))[1]).toBe(
			'invalid-request'
		);
		expect((await failure(group.invite(BOB, { expiresAt: 'whenever' })))[1]).toBe(
			'invalid-request'
		);
		expect((await failure(group.invite(BOB, { message: 'x'.repeat(2001) })))[1]).toBe(
			'invalid-request'
		);
		expect((await failure(group.invite('bob.example')))[1]).toBe('invalid-request');
		expect(calls).toEqual([]);
	});

	it('takes an invite back by its URI, and only its own', async () => {
		const made = await group.invite(BOB);
		await group.revokeInvite(made.uri);
		expect(sent('com.atproto.space.deleteRecord')[0].body).toEqual({
			space: INBOX,
			repo: GROUP,
			collection: 'org.atgrp.invite',
			rkey: made.rkey
		});
		expect(
			(
				await failure(group.revokeInvite(`${INBOX}/did:plc:other/org.atgrp.invite/3aaaaaaaaaaaa`))
			)[1]
		).toBe('invalid-request');
		expect(
			(await failure(group.revokeInvite(`${MEMBERS}/${GROUP}/org.atgrp.membership/${BOB}`)))[1]
		).toBe('invalid-request');
		own['com.atproto.space.deleteRecord'] = () => xrpcError(400, 'InviteNotFound');
		expect((await failure(group.revokeInvite(made.uri)))[1]).toBe('invite-not-found');
	});

	it("lists the invites that wait, from the group's own records in each inbox", async () => {
		network.put(INBOX, GROUP, 'org.atgrp.invite', '3aaaaaaaaaaaa', {
			createdAt: '2026-12-01T10:00:00Z',
			message: 'Come'
		});
		network.put(inboxSpaceUri(ALICE), GROUP, 'org.atgrp.invite', '3bbbbbbbbbbbb', {
			createdAt: '2026-12-02T10:00:00Z',
			expiresAt: '2026-12-03T10:00:00Z'
		});
		own['com.atproto.space.listSpaces'] = (call) => {
			expect(call.query.spaceType).toBe('org.atgrp.inbox');
			return json({
				spaces: [
					{ space: INBOX },
					{ space: inboxSpaceUri(ALICE) },
					{ space: MEMBERS },
					{ space: 7 }
				]
			});
		};
		expect(await group.listInvites()).toEqual({
			cutOff: false,
			invites: [
				{
					uri: `${inboxSpaceUri(ALICE)}/${GROUP}/org.atgrp.invite/3bbbbbbbbbbbb`,
					invitee: ALICE,
					createdAt: '2026-12-02T10:00:00Z',
					expiresAt: '2026-12-03T10:00:00Z',
					expired: true
				},
				{
					uri: `${INBOX}/${GROUP}/org.atgrp.invite/3aaaaaaaaaaaa`,
					invitee: BOB,
					createdAt: '2026-12-01T10:00:00Z',
					message: 'Come',
					expired: false
				}
			]
		});
		expect((await group.listInvites({ max: 1 })).cutOff).toBe(true);
		// The host's own listInvites, which takes no group session at 0.14.0, is never called.
		expect(sent('org.atgrp.internal.listInvites')).toHaveLength(0);
	});
});

describe('roles', () => {
	it('makes a role', async () => {
		const made = await group.createRole('moderator', {
			displayName: 'Moderator',
			permissions: ['include:org.atgrp.authModerate'],
			canAssign: ['member']
		});
		expect(made).toEqual({
			id: 'moderator',
			displayName: 'Moderator',
			default: false,
			bot: false,
			permissions: ['include:org.atgrp.authModerate'],
			canAssign: ['member']
		});
		expect(record(MEMBERS, 'org.atgrp.role', 'moderator')).toEqual({
			$type: 'org.atgrp.role',
			displayName: 'Moderator',
			default: false,
			bot: false,
			permissions: ['include:org.atgrp.authModerate'],
			canAssign: ['member']
		});
	});

	it('refuses a bad ID here, and names what the host refuses', async () => {
		for (const id of ['ab', 'Mod', 'mod1', 'a'.repeat(65)]) {
			expect((await failure(group.createRole(id)))[1], id).toBe('invalid-request');
		}
		expect((await failure(group.createRole('admin')))[1]).toBe('already-exists');
		own['com.atproto.space.createRecord'] = () => xrpcError(400, 'ScopeNotHeld');
		expect((await failure(group.createRole('moderator')))[1]).toBe('permission-not-held');
	});

	it('changes only the fields given', async () => {
		network.put(MEMBERS, GROUP, 'org.atgrp.role', 'moderator', {
			displayName: 'Moderator',
			description: 'Keeps the peace',
			permissions: ['include:org.atgrp.authModerate'],
			canAssign: ['member']
		});
		const changed = await group.updateRole('moderator', { description: null, canAssign: [] });
		expect(changed).toEqual({
			id: 'moderator',
			displayName: 'Moderator',
			default: false,
			bot: false,
			permissions: ['include:org.atgrp.authModerate'],
			canAssign: []
		});
		expect(record(MEMBERS, 'org.atgrp.role', 'moderator')).not.toHaveProperty('description');
		expect((await failure(group.updateRole('ghost', { default: true })))[1]).toBe(
			'record-not-found'
		);
	});

	it('deletes a role, unless someone holds it', async () => {
		await group.deleteRole('member');
		expect(record(MEMBERS, 'org.atgrp.role', 'member')).toBeUndefined();
		own['com.atproto.space.deleteRecord'] = () => xrpcError(400, 'RoleInUse');
		expect((await failure(group.deleteRole('admin')))[1]).toBe('role-in-use');
	});
});

describe('rules', () => {
	it('makes, orders, changes and deletes rules', async () => {
		network.put(MEMBERS, GROUP, 'org.atgrp.rule', '3zzzzzzzzzzzz', {
			title: 'Helmets',
			text: 'On.',
			order: 1
		});
		const made = await group.createRule({ title: ' Be kind ', text: 'Always.', order: 0 });
		expect(made).toEqual({ rkey: '3kkkkkkkkkkkk', title: 'Be kind', text: 'Always.', order: 0 });
		await group.updateRule(made.rkey, { title: 'Be kind', text: 'To everyone.', order: 5 });
		expect(record(MEMBERS, 'org.atgrp.rule', made.rkey)).toMatchObject({ text: 'To everyone.', order: 5 });
		await group.deleteRule(made.rkey);
		expect(record(MEMBERS, 'org.atgrp.rule', made.rkey)).toBeUndefined();
		expect((await failure(group.createRule({ title: '', text: 'x' })))[1]).toBe('invalid-request');
		expect((await failure(group.createRule({ title: 'T', text: 'x', order: -1 })))[1]).toBe(
			'invalid-request'
		);
		expect((await failure(group.updateRule('3nothereatall', { title: 'T', text: 'x' })))[1]).toBe(
			'record-not-found'
		);
	});
});

describe('about and config', () => {
	beforeEach(() => {
		network.put(META, GROUP, 'com.atproto.space.policy', 'self', {
			policy: {
				$type: 'org.atgrp.policy',
				publicRead: true,
				grants: [{ role: 'member', read: true }]
			}
		});
	});

	it('changes the fields given, and keeps the rest of the record', async () => {
		const meta = await group.updateAbout({ website: 'https://riders.example', description: null });
		expect(meta).toMatchObject({ name: 'Riders', website: 'https://riders.example/' });
		expect(meta.description).toBeUndefined();
		expect(record(META, 'org.atgrp.about', 'self')).toEqual({
			$type: 'org.atgrp.about',
			displayName: 'Riders',
			website: 'https://riders.example/',
			pinned: 'kept'
		});
		expect(sent('com.atproto.space.putRecord')).toHaveLength(1);
	});

	it('sets and clears the picture', async () => {
		const avatar = { cid: CID, mimeType: 'image/png', size: 1000 };
		expect((await group.updateAbout({ avatar })).avatar).toEqual(avatar);
		expect(record(META, 'org.atgrp.about', 'self')?.avatar).toEqual({
			$type: 'blob',
			ref: { $link: CID },
			mimeType: 'image/png',
			size: 1000
		});
		expect((await group.updateAbout({ avatar: null })).avatar).toBeUndefined();
	});

	it('refuses what the host would refuse, before writing', async () => {
		expect((await failure(group.updateAbout({ website: 'javascript:alert(1)' })))[1]).toBe(
			'invalid-request'
		);
		expect((await failure(group.updateAbout({ displayName: '  ' })))[1]).toBe('invalid-request');
		expect((await failure(group.updateAbout({ displayName: 'x'.repeat(65) })))[1]).toBe(
			'invalid-request'
		);
		expect(
			(
				await failure(group.updateAbout({ avatar: { cid: CID, mimeType: 'image/gif', size: 10 } }))
			)[1]
		).toBe('invalid-request');
		expect(
			(
				await failure(
					group.updateAbout({ avatar: { cid: CID, mimeType: 'image/png', size: 2_000_001 } })
				)
			)[1]
		).toBe('invalid-request');
		expect(sent('com.atproto.space.putRecord')).toHaveLength(0);
	});

	it('sets the join policy', async () => {
		await group.setJoinPolicy('invite');
		expect(record(META, 'org.atgrp.config', 'self')).toEqual({
			$type: 'org.atgrp.config',
			joinPolicy: 'invite'
		});
		expect((await failure(group.setJoinPolicy('vote' as never)))[1]).toBe('invalid-request');
	});

	it('uploads a picture as the group, and checks the answer against the bytes', async () => {
		const bytes = new Uint8Array([137, 80, 78, 71]);
		const cid = await blobCid(bytes);
		let seen: { type: string | null; length: number } | undefined;
		own['com.atproto.repo.uploadBlob'] = async (call, request) => {
			seen = {
				type: call.headers.get('content-type'),
				length: (await request.arrayBuffer()).byteLength
			};
			return json({ blob: { $type: 'blob', ref: { $link: cid }, mimeType: 'image/png', size: 4 } });
		};
		expect(await group.uploadPicture(bytes, 'image/png')).toEqual({
			cid,
			mimeType: 'image/png',
			size: 4
		});
		expect(seen).toEqual({ type: 'image/png', length: 4 });
		expect(await group.uploadPicture(new Blob([bytes], { type: 'image/png' }))).toMatchObject({
			cid
		});
		expect((await failure(group.uploadPicture(bytes, 'image/svg+xml')))[1]).toBe('invalid-request');
		expect((await failure(group.uploadPicture(new Uint8Array(2_000_001), 'image/png')))[0]).toBe(
			'too-large'
		);
		own['com.atproto.repo.uploadBlob'] = () => xrpcError(403, 'ScopeMissing');
		expect((await failure(group.uploadPicture(bytes, 'image/png')))[0]).toBe('reauthorize');
		own['com.atproto.repo.uploadBlob'] = () => json({ blob: 'nope' });
		expect((await failure(group.uploadPicture(bytes, 'image/png')))[0]).toBe('unavailable');
		// A host that answers with another file's address is not believed.
		own['com.atproto.repo.uploadBlob'] = () =>
			json({ blob: { $type: 'blob', ref: { $link: CID }, mimeType: 'image/png', size: 4 } });
		expect(await failure(group.uploadPicture(bytes, 'image/png'))).toEqual([
			'unavailable',
			undefined,
			'host',
			'InvalidResponse'
		]);
	});
});

describe('spaces', () => {
	const FORUM = `at:space/${GROUP}/com.example.forum/self`;
	const policy = {
		publicRead: false,
		unlisted: false,
		grants: [{ role: 'member', read: true, write: true, permissions: [] }]
	};

	it('makes a space under a group policy', async () => {
		own['com.atproto.space.createSpace'] = () => json({ space: FORUM });
		expect(await group.createSpace('com.example.forum', policy)).toBe(FORUM);
		expect(calls[0].body).toEqual({
			spaceType: 'com.example.forum',
			skey: 'self',
			policy: {
				$type: 'org.atgrp.policy',
				publicRead: false,
				unlisted: false,
				grants: [{ role: 'member', read: true, write: true }]
			}
		});
		own['com.atproto.space.createSpace'] = () => xrpcError(400, 'SpaceAlreadyExists');
		expect(
			(await failure(group.createSpace('com.example.forum', policy, { key: 'general' })))[1]
		).toBe('already-exists');
		own['com.atproto.space.createSpace'] = () => xrpcError(403, 'NotAuthorized');
		expect((await failure(group.createSpace('com.example.forum', policy)))[1]).toBe(
			'no-permission'
		);
	});

	it("refuses a bad type, the group's two fixed spaces and a policy with two grants for one role", async () => {
		expect((await failure(group.createSpace('forum', policy)))[1]).toBe('invalid-request');
		expect((await failure(group.createSpace('org.atgrp.meta', policy)))[1]).toBe('invalid-request');
		expect((await failure(group.createSpace('org.atgrp.members', policy)))[1]).toBe(
			'invalid-request'
		);
		const twice = { ...policy, grants: [...policy.grants, ...policy.grants] };
		expect((await failure(group.createSpace('com.example.forum', twice)))[1]).toBe(
			'invalid-request'
		);
		expect(calls).toEqual([]);
	});

	it("reads and replaces a space's policy", async () => {
		own['com.atproto.space.getSpace'] = () =>
			json({ space: FORUM, policy: { $type: 'org.atgrp.policy', ...policy } });
		expect(await group.getSpacePolicy(FORUM)).toEqual(policy);
		own['com.atproto.space.getSpace'] = () =>
			json({ space: FORUM, policy: { $type: 'com.atproto.memberspace.policy' } });
		expect(await group.getSpacePolicy(FORUM)).toBeNull();
		own['com.atproto.space.updateSpace'] = () => new Response(null, { status: 200 });
		await group.setSpacePolicy(FORUM, { ...policy, publicRead: true });
		expect(sent('com.atproto.space.updateSpace')[0].body).toMatchObject({
			space: FORUM,
			policy: { publicRead: true }
		});
		own['com.atproto.space.updateSpace'] = () => xrpcError(400, 'MembersSpaceFixed');
		expect((await failure(group.setSpacePolicy(MEMBERS, { ...policy, publicRead: true })))[1]).toBe(
			'members-space-fixed'
		);
	});

	it('ends a space, and only one of its own', async () => {
		own['com.atproto.space.deleteSpace'] = () => new Response(null, { status: 200 });
		await group.deleteSpace(FORUM);
		expect(calls[0].body).toEqual({ space: FORUM });
		expect((await failure(group.deleteSpace(`at:space/${ALICE}/com.example.forum/self`)))[1]).toBe(
			'invalid-request'
		);
		own['com.atproto.space.deleteSpace'] = () => xrpcError(400, 'SpaceNotFound');
		expect((await failure(group.deleteSpace(FORUM)))[1]).toBe('space-not-found');
	});
});

describe("the group's public repo", () => {
	it('puts and deletes a record anyone may read', async () => {
		const put = await group.putPublicRecord('garden.atmo.tabs', 'self', { tabs: ['posts'] });
		expect(put.uri).toBe(`at://${GROUP}/garden.atmo.tabs/self`);
		expect(network.publicRecords.get(`${GROUP}|garden.atmo.tabs|self`)).toEqual({
			$type: 'garden.atmo.tabs',
			tabs: ['posts']
		});
		expect(sent('com.atproto.repo.putRecord')[0].body).toMatchObject({ repo: GROUP, rkey: 'self' });
		expect(sent('com.atproto.repo.putRecord')[0].body).not.toHaveProperty('swapRecord');
		await group.deletePublicRecord('garden.atmo.tabs', 'self');
		expect(network.publicRecords.size).toBe(0);
	});

	it('checks absence or the exact CID, without retrying a conflicting public put', async () => {
		const put = (tabs: string[], swapRecord: string | null) =>
			group.putPublicRecord('garden.atmo.tabs', 'self', { tabs }, { swapRecord });
		const first = await put(['posts'], null);
		const latest = await put(['posts', 'calendar'], first.cid);
		expect(latest.cid).not.toBe(first.cid);
		for (const expected of [null, first.cid]) {
			await expect(put(['chat'], expected)).rejects.toMatchObject({
				kind: 'refused',
				reason: 'invalid-swap',
				source: 'host',
				status: 400,
				error: 'InvalidSwap'
			});
		}
		expect(sent('com.atproto.repo.putRecord').map(({ body }) => body?.swapRecord)).toEqual([
			null,
			first.cid,
			null,
			first.cid
		]);
		expect(network.publicRecords.get(`${GROUP}|garden.atmo.tabs|self`)?.tabs).toEqual([
			'posts',
			'calendar'
		]);
	});

	it('never sends a malformed condition as an unconditional public put', async () => {
		const bad = [
			undefined,
			null,
			{},
			...[undefined, false, 0, '', 'not-a-cid', 'b'.repeat(59), CID].map((swapRecord) => ({
				swapRecord
			}))
		];
		for (const options of bad) {
			await expect(
				group.putPublicRecord('garden.atmo.tabs', 'self', {}, options as never)
			).rejects.toMatchObject({
				kind: 'refused',
				reason: 'invalid-request',
				source: 'local'
			});
		}
		expect(calls).toEqual([]);
	});

	it('refuses a bad collection or key here, and names a missing grant', async () => {
		expect((await failure(group.putPublicRecord('tabs', 'self', {})))[1]).toBe('invalid-request');
		expect((await failure(group.deletePublicRecord('garden.atmo.tabs', '..')))[1]).toBe(
			'invalid-request'
		);
		expect(calls).toEqual([]);
		own['com.atproto.repo.putRecord'] = () => xrpcError(403, 'ScopeMissing');
		expect(
			(await failure(group.putPublicRecord('garden.atmo.tabs', 'self', {}))).slice(0, 2)
		).toEqual(['reauthorize', 'no-permission']);
	});
});

describe('record keys', () => {
	it('are sortable and never repeat', () => {
		const keys = Array.from({ length: 200 }, nextTid);
		expect(new Set(keys).size).toBe(200);
		expect([...keys].sort()).toEqual(keys);
		expect(keys.every((key) => /^[234567a-z]{13}$/.test(key))).toBe(true);
	});
});
