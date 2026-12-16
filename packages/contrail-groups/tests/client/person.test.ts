// A person's own acts at a group's host, against a mocked host that checks each call's service
// auth as a real one does: for this host's DID and the exact method.
import { beforeEach, describe, expect, it } from 'vitest';
import { GroupsError } from '../../src/client/errors.js';
import {
	createGroups,
	CREATE_GROUP,
	GET_VIEWER,
	REDEEM_INVITE_CODE,
	hostRpcScope,
	holdsRpc,
	PARTICIPATE_SCOPES,
	type Groups,
	type PersonClient
} from '../../src/client/index.js';
import { inboxSpaceUri, membersSpaceUri, metaSpaceUri } from '../../src/client/ids.js';
import {
	ALICE,
	BOB,
	FakeNetwork,
	GROUP,
	HOST,
	HOST_DID,
	json,
	PLC,
	serviceCaller,
	serviceToken,
	xrpcError,
	type Call
} from './fixtures/network.js';

const failure = async (promise: Promise<unknown>) =>
	promise.then(
		() => ['resolved'],
		(e: unknown) =>
			e instanceof GroupsError ? [e.kind, e.reason, e.source, e.error] : [`other: ${String(e)}`]
	);

const MEMBERS = membersSpaceUri(GROUP);
const CONFIRMATION = `${MEMBERS}|${ALICE}|org.atgrp.confirmation|self`;
const NOW = '2026-12-01T10:00:00.000Z';

let network: FakeNetwork;
let groups: Groups;
let alice: PersonClient;
let session: ReturnType<FakeNetwork['person']>;

/** A host method that answers `answer` to a caller whose service auth holds up. */
function host(nsid: string, answer: (who: string, call: Call) => Response) {
	network.routes.set(`${HOST} ${nsid}`, (call) => {
		const who = serviceCaller(call);
		return typeof who === 'string' ? answer(who, call) : who;
	});
}

beforeEach(async () => {
	network = await FakeNetwork.create();
	groups = createGroups({ fetch: network.fetch, plcUrl: PLC, dohUrl: null });
	session = network.person(ALICE);
	alice = groups.person(session);
});

describe('starting a group as a person', () => {
	const approved = { origin: HOST, did: HOST_DID };
	const input = {
		handle: 'riders.groups.example',
		displayName: 'Riders',
		description: 'Cyclists',
		metaPublicRead: false,
		joinPolicy: 'invite'
	} as const;
	const made = { did: GROUP, meta: metaSpaceUri(GROUP), members: MEMBERS };

	it('uses only exact personal grants, returning no accounts or session and forwarding no extras', async () => {
		const credentials: unknown[] = [];
		alice = createGroups({
			plcUrl: PLC,
			dohUrl: null,
			fetch: (url, init) => {
				if (String(url).includes('org.atgrp.internal.')) credentials.push(init?.credentials);
				return network.fetch(url, init);
			}
		}).person(session);
		host(GET_VIEWER, (who) =>
			json({
				actor: { did: who, canCreateGroup: false },
				accounts: [{ did: BOB, canCreateGroup: true }]
			})
		);
		host(REDEEM_INVITE_CODE, () => json({}));
		host(CREATE_GROUP, () => json({ ...made, session: 'ignored' }));
		expect(await alice.canCreateGroup(approved)).toBe(false);
		expect(network.count(REDEEM_INVITE_CODE)).toBe(0);
		expect(network.last(GET_VIEWER)).toMatchObject({ method: 'GET', query: {} });
		await alice.redeemInviteCode(approved, 'sample-code');
		expect(network.last(REDEEM_INVITE_CODE)).toMatchObject({
			method: 'POST',
			query: {},
			body: { code: 'sample-code' }
		});
		const draft = { ...input, stewards: [{ did: BOB }], code: 'never-forward' };
		expect(await alice.createGroup(approved, draft)).toEqual(made);
		expect(network.last(CREATE_GROUP).body).toEqual(input);
		expect(credentials).toEqual(['omit', 'omit', 'omit']);
		const methods = [GET_VIEWER, REDEEM_INVITE_CODE, CREATE_GROUP];
		expect(session.calls.map((c) => [c.nsid, c.query.aud, c.query.lxm])).toEqual(
			methods.map((nsid) => ['com.atproto.server.getServiceAuth', `${HOST_DID}#atgrp`, nsid])
		);
		for (const nsid of methods) {
			const scope = hostRpcScope(nsid, HOST_DID);
			expect(holdsRpc(scope, nsid, HOST_DID)).toBe(true);
			expect(holdsRpc(scope, nsid, 'did:web:other.example')).toBe(false);
			expect(holdsRpc(PARTICIPATE_SCOPES.join(' '), nsid, HOST_DID)).toBe(false);
		}
	});

	it('checks the current session grant even after success for the same person', async () => {
		host(GET_VIEWER, (who) => json({ actor: { did: who, canCreateGroup: true } }));
		expect(await alice.canCreateGroup(approved)).toBe(true);
		const limited = groups.person(
			network.person(ALICE, {
				'com.atproto.server.getServiceAuth': () => xrpcError(403, 'ScopeMissingError')
			})
		);
		await expect(limited.canCreateGroup(approved)).rejects.toMatchObject({
			kind: 'reauthorize',
			source: 'own-server'
		});
		expect(network.count(GET_VIEWER)).toBe(1);
	});

	it('checks the approved DID before asking for service auth', async () => {
		await expect(
			alice.redeemInviteCode({ ...approved, did: BOB }, 'sample-code')
		).rejects.toMatchObject({ kind: 'not-a-group-host' });
		expect(session.calls).toHaveLength(0);
		expect(network.count(REDEEM_INVITE_CODE)).toBe(0);
	});

	it('requires a boolean on the current actor, never another account', async () => {
		for (const actor of [
			undefined,
			{ did: BOB, canCreateGroup: true },
			{ did: ALICE, canCreateGroup: 'true' }
		]) {
			host(GET_VIEWER, () => json({ actor, accounts: [{ did: ALICE, canCreateGroup: true }] }));
			await expect(alice.canCreateGroup(approved)).rejects.toMatchObject({ kind: 'unavailable' });
		}
	});

	it('requires explicit settings, a full handle and bounded text before any call', async () => {
		for (const patch of [
			{ metaPublicRead: undefined },
			{ joinPolicy: 'maybe' },
			{ handle: 'riders' },
			{ displayName: ' ' },
			{ displayName: 'x'.repeat(65) },
			{ description: 'x'.repeat(2001) }
		]) {
			await expect(
				alice.createGroup(approved, { ...input, ...patch } as typeof input)
			).rejects.toMatchObject({ kind: 'refused', source: 'local' });
		}
		for (const code of [' ', 'é'.repeat(33)])
			await expect(alice.redeemInviteCode(approved, code)).rejects.toMatchObject({
				source: 'local'
			});
		expect(session.calls).toHaveLength(0);
	});

	it.each([
		['HandleTaken', 400, 'handle-taken'],
		['InvalidHandle', 400, 'invalid-handle'],
		['NotAllowed', 403, 'founder-required'],
		['AccountCreationFailed', 502, 'account-creation-failed']
	] as const)('maps createGroup %s without retrying', async (error, status, reason) => {
		host(CREATE_GROUP, () => xrpcError(status, error));
		await expect(alice.createGroup(approved, input)).rejects.toMatchObject({
			kind: status === 502 ? 'unavailable' : 'refused',
			reason
		});
		expect(network.count(CREATE_GROUP)).toBe(1);
	});

	it.each([
		[CREATE_GROUP, 408, 'HandleTaken'],
		[CREATE_GROUP, 403, 'InvalidHandle'],
		[CREATE_GROUP, 400, 'NotAllowed'],
		[CREATE_GROUP, 400, 'AccountCreationFailed'],
		[CREATE_GROUP, 503, 'AccountCreationFailed'],
		[CREATE_GROUP, 429, 'NotAllowed'],
		[CREATE_GROUP, 408, 'ScopeMissing'],
		[CREATE_GROUP, 500, 'ScopeMissingError'],
		[REDEEM_INVITE_CODE, 408, 'InvalidInviteCode'],
		[REDEEM_INVITE_CODE, 403, 'InvalidInviteCode'],
		[REDEEM_INVITE_CODE, 408, 'InvalidRequest'],
		[REDEEM_INVITE_CODE, 400, 'Forbidden']
	] as const)('leaves %s %i %s ambiguous without replay', async (method, status, error) => {
		host(method, () => xrpcError(status, error));
		const result =
			method === CREATE_GROUP
				? alice.createGroup(approved, input)
				: alice.redeemInviteCode(approved, 'sample-code');
		await expect(result).rejects.toMatchObject({ kind: 'unavailable', reason: undefined, status });
		expect(network.count(method)).toBe(1);
	});

	it('does not replay ambiguous writes or retain a code echoed in an error or cause', async () => {
		const code = 'sample-secret';
		for (const [i, response] of [
			() => xrpcError(400, 'InvalidInviteCode', code),
			() => xrpcError(400, code, code),
			() => {
				throw new Error(code);
			},
			() => new Response('broken')
		].entries()) {
			host(REDEEM_INVITE_CODE, response);
			const error = await alice.redeemInviteCode(approved, code).catch((e: unknown) => e);
			expect(error).toMatchObject(i ? { kind: 'unavailable' } : { reason: 'invalid-invite-code' });
			expect((error as Error).cause).toBeUndefined();
			expect(String(error) + JSON.stringify(error)).not.toContain(code);
			expect(network.count(REDEEM_INVITE_CODE)).toBe(i + 1);
		}
		host(CREATE_GROUP, () => json({ ...made, meta: metaSpaceUri(BOB) }));
		await expect(alice.createGroup(approved, input)).rejects.toMatchObject({ kind: 'unavailable' });
		expect(network.count(CREATE_GROUP)).toBe(1);
	});
});

describe('requestJoin', () => {
	it('joins an open group at once, and writes the confirmation', async () => {
		host('org.atgrp.requestJoin', () =>
			json({
				status: 'admitted',
				membership: { uri: `${MEMBERS}/${GROUP}/org.atgrp.membership/${ALICE}`, cid: 'bafyx' }
			})
		);
		const joined = await alice.requestJoin(GROUP);
		expect(joined).toEqual({
			status: 'admitted',
			confirmed: true,
			membership: { uri: `${MEMBERS}/${GROUP}/org.atgrp.membership/${ALICE}`, cid: 'bafyx' }
		});
		expect(network.last('org.atgrp.requestJoin').body).toEqual({ group: GROUP });
		expect(network.records.get(CONFIRMATION)).toMatchObject({ $type: 'org.atgrp.confirmation' });
		// The pass was asked of their own server for the host's checked DID and this method alone.
		const asked = session.calls.find((call) => call.nsid === 'com.atproto.server.getServiceAuth');
		// For the host's `#atgrp` service: what a grant for one host names, and `aud=*` covers.
		expect(asked?.query).toMatchObject({ aud: `${HOST_DID}#atgrp`, lxm: 'org.atgrp.requestJoin' });
	});

	it('queues a request with its message where admins decide', async () => {
		host('org.atgrp.requestJoin', (who, call) =>
			json({
				status: 'pending',
				request: { member: who, createdAt: NOW, message: call.body?.message }
			})
		);
		const asked = await alice.requestJoin(GROUP, { message: '  I ride  ' });
		expect(asked).toEqual({
			status: 'pending',
			confirmed: false,
			request: { member: ALICE, createdAt: NOW, message: 'I ride' }
		});
		expect(network.last('org.atgrp.requestJoin').body).toEqual({ group: GROUP, message: 'I ride' });
		expect(network.records.has(CONFIRMATION)).toBe(false);
	});

	it('redeems a named invite', async () => {
		const invite = `${inboxSpaceUri(ALICE)}/${GROUP}/org.atgrp.invite/3kkkkkkkkkkkk`;
		host('org.atgrp.requestJoin', () => json({ status: 'admitted' }));
		expect((await alice.acceptInvite(GROUP, { invite })).status).toBe('admitted');
		expect(network.last('org.atgrp.requestJoin').body).toEqual({ group: GROUP, invite });
		expect((await failure(alice.requestJoin(GROUP, { invite: 'not-a-uri' })))[1]).toBe(
			'invalid-request'
		);
	});

	it('names each refusal', async () => {
		for (const [error, reason] of [
			['JoinClosed', 'join-closed'],
			['GroupNotFound', 'group-not-found'],
			['InvalidInvite', 'invalid-invite'],
			['RepoDeactivated', 'deactivated']
		]) {
			host('org.atgrp.requestJoin', () => xrpcError(400, error));
			expect(await failure(alice.requestJoin(GROUP)), error).toEqual([
				'refused',
				reason,
				'host',
				error
			]);
		}
	});

	it('keeps the join when the confirmation cannot be written, and can leave it out', async () => {
		host('org.atgrp.requestJoin', () => json({ status: 'admitted' }));
		const broken = groups.person(
			network.person(ALICE, {
				'com.atproto.space.createRecord': () => xrpcError(500, 'InternalServerError')
			})
		);
		expect(await broken.requestJoin(GROUP)).toEqual({ status: 'admitted', confirmed: false });
		expect(await alice.requestJoin(GROUP, { confirm: false })).toEqual({
			status: 'admitted',
			confirmed: false
		});
		expect(network.records.has(CONFIRMATION)).toBe(false);
	});

	it('refuses a message past the limit before asking anyone', async () => {
		expect((await failure(alice.requestJoin(GROUP, { message: 'x'.repeat(2001) })))[1]).toBe(
			'invalid-request'
		);
		expect(network.calls).toEqual([]);
		expect(session.calls).toEqual([]);
	});

	it('does not understand an answer with another status', async () => {
		host('org.atgrp.requestJoin', () => json({ status: 'maybe' }));
		expect((await failure(alice.requestJoin(GROUP)))[0]).toBe('unavailable');
	});
});

describe('who is asked, and who is not', () => {
	it("asks the person's server for nothing when the host is not a group host", async () => {
		network.addHost(HOST, HOST_DID, { atgrp: false });
		expect((await failure(alice.requestJoin(GROUP)))[0]).toBe('not-a-group-host');
		expect(session.calls).toEqual([]);
		expect(network.count('org.atgrp.requestJoin')).toBe(0);
	});

	it('asks nobody for a group at a host that is not asked', async () => {
		network.addAccount('did:plc:elsewhere', 'http://192.168.1.5');
		expect((await failure(alice.leaveGroup('did:plc:elsewhere')))[0]).toBe('not-a-group-host');
		expect(
			(await failure(alice.requestJoin({ did: GROUP, origin: 'http://localhost:1' })))[0]
		).toBe('not-a-group-host');
		expect(network.calls).toEqual([]);
		expect(session.calls).toEqual([]);
	});

	it('mints the pass for the DID the host was checked to hold, not one it merely claims', async () => {
		// The group moved to a host under its own did:plc.
		network.addHost('https://gh2.example', 'did:plc:hostkey');
		network.addAccount('did:plc:other', 'https://gh2.example');
		network.routes.set('https://gh2.example org.atgrp.leaveGroup', (call) => {
			const who = serviceCaller(call, 'did:plc:hostkey');
			return typeof who === 'string' ? json({}) : who;
		});
		await alice.leaveGroup('did:plc:other');
		expect(session.calls[0].query).toMatchObject({
			aud: 'did:plc:hostkey#atgrp',
			lxm: 'org.atgrp.leaveGroup'
		});
	});

	it('says the person must allow the app again when their server will not vouch', async () => {
		for (const refusal of [
			xrpcError(403, 'ScopeMissingError'),
			new Response('', { status: 403 }),
			xrpcError(400, 'ScopeMissingError')
		]) {
			const person = groups.person(
				network.person(ALICE, { 'com.atproto.server.getServiceAuth': () => refusal.clone() })
			);
			const failed = await failure(person.requestJoin(GROUP));
			expect(failed.slice(0, 3)).toEqual(['reauthorize', 'no-permission', 'own-server']);
		}
		expect(network.count('org.atgrp.requestJoin')).toBe(0);
	});

	it("names the person's own server when it fails, and a dead session", async () => {
		const down = groups.person(
			network.person(ALICE, {
				'com.atproto.server.getServiceAuth': () => xrpcError(502, 'UpstreamFailure')
			})
		);
		expect((await failure(down.requestJoin(GROUP))).slice(0, 3)).toEqual([
			'unavailable',
			undefined,
			'own-server'
		]);
		const expired = groups.person(
			network.person(ALICE, {
				'com.atproto.server.getServiceAuth': () => xrpcError(401, 'invalid_token')
			})
		);
		expect((await failure(expired.requestJoin(GROUP))).slice(0, 3)).toEqual([
			'reauthorize',
			undefined,
			'own-server'
		]);
		class TokenRefreshError extends Error {
			override name = 'TokenRefreshError';
		}
		const gone = groups.person({
			did: ALICE,
			handle: async () => {
				throw new TokenRefreshError('no');
			}
		});
		expect((await failure(gone.requestJoin(GROUP))).slice(0, 3)).toEqual([
			'reauthorize',
			undefined,
			'own-server'
		]);
	});

	it("gives up on a person's own server that never answers", async () => {
		const slow = createGroups({ fetch: network.fetch, plcUrl: PLC, dohUrl: null, timeoutMs: 30 });
		const hanging = slow.person({
			did: ALICE,
			handle: (_path, init) =>
				new Promise((_, reject) => {
					init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
				})
		});
		expect((await failure(hanging.requestJoin(GROUP))).slice(0, 3)).toEqual([
			'unavailable',
			undefined,
			'own-server'
		]);
	});

	it('takes a custom source of service auth', async () => {
		host('org.atgrp.leaveGroup', () => json({}));
		const asked: string[][] = [];
		const custom = groups.person({
			...network.person(ALICE),
			serviceAuth: async (audience, method, exp) => {
				asked.push([audience, method]);
				return serviceToken(ALICE, audience, method, exp);
			}
		});
		await custom.leaveGroup(GROUP);
		await custom.leaveGroup(GROUP);
		// Asked once: the token is kept for the next call.
		expect(asked).toEqual([[`${HOST_DID}#atgrp`, 'org.atgrp.leaveGroup']]);
	});

	it('treats a host without one of its own methods as failing: there is no fallback', async () => {
		// No route: the fake answers 501 MethodNotImplemented, as the reference servers do.
		expect(await failure(alice.getJoinRequest(GROUP))).toEqual([
			'unavailable',
			undefined,
			'host',
			'MethodNotImplemented'
		]);
		expect(await failure(alice.getGroups(HOST))).toEqual([
			'unavailable',
			undefined,
			'host',
			'MethodNotImplemented'
		]);
		network.routes.set(
			`${HOST} org.atgrp.internal.getJoinRequest`,
			() => new Response('Not Found', { status: 404 })
		);
		expect((await failure(alice.getJoinRequest(GROUP)))[0]).toBe('unavailable');
		// And it is asked again next time: nothing remembers that it lacked the method.
		await failure(alice.getJoinRequest(GROUP));
		expect(network.count('org.atgrp.internal.getJoinRequest')).toBe(3);
	});

	it("reads a host's refusal of the pass as an outage, not the person's fault", async () => {
		network.routes.set(`${HOST} org.atgrp.requestJoin`, () => xrpcError(401, 'BadJwtSignature'));
		expect((await failure(alice.requestJoin(GROUP))).slice(0, 3)).toEqual([
			'unavailable',
			undefined,
			'host'
		]);
	});
});

describe('cancel, leave and the request read back', () => {
	it('cancels a waiting request, and says when none waited', async () => {
		host('org.atgrp.cancelJoinRequest', () => json({}));
		expect(await alice.cancelJoinRequest(GROUP)).toBe('cancelled');
		host('org.atgrp.cancelJoinRequest', () => xrpcError(400, 'JoinRequestNotFound'));
		expect(await alice.cancelJoinRequest(GROUP)).toBe('not-waiting');
		host('org.atgrp.cancelJoinRequest', () => xrpcError(400, 'GroupNotFound'));
		expect((await failure(alice.cancelJoinRequest(GROUP)))[1]).toBe('group-not-found');
	});

	it('leaves, then deletes the confirmation', async () => {
		network.put(MEMBERS, ALICE, 'org.atgrp.confirmation', 'self', { createdAt: NOW });
		host('org.atgrp.leaveGroup', () => json({}));
		expect(await alice.leaveGroup(GROUP)).toEqual({
			alreadyGone: false,
			confirmationDeleted: true
		});
		expect(network.records.has(CONFIRMATION)).toBe(false);
		expect(session.calls.map((call) => call.nsid)).toEqual([
			'com.atproto.server.getServiceAuth',
			'com.atproto.space.deleteRecord'
		]);
	});

	it('keeps the confirmation of a leave the host refuses', async () => {
		network.put(MEMBERS, ALICE, 'org.atgrp.confirmation', 'self', { createdAt: NOW });
		host('org.atgrp.leaveGroup', () => xrpcError(400, 'LastConfigurer'));
		expect(await failure(alice.leaveGroup(GROUP))).toEqual([
			'refused',
			'last-admin',
			'host',
			'LastConfigurer'
		]);
		expect(network.records.has(CONFIRMATION)).toBe(true);
		host('org.atgrp.leaveGroup', () => xrpcError(500, 'InternalServerError'));
		expect((await failure(alice.leaveGroup(GROUP)))[0]).toBe('unavailable');
		expect(network.records.has(CONFIRMATION)).toBe(true);
	});

	it('takes "not a member" as left, and still deletes the confirmation', async () => {
		network.put(MEMBERS, ALICE, 'org.atgrp.confirmation', 'self', { createdAt: NOW });
		host('org.atgrp.leaveGroup', () => xrpcError(400, 'NotAMember'));
		expect(await alice.leaveGroup(GROUP)).toEqual({ alreadyGone: true, confirmationDeleted: true });
		expect(network.records.has(CONFIRMATION)).toBe(false);
	});

	it('does not undo a leave when the confirmation cannot be deleted', async () => {
		host('org.atgrp.leaveGroup', () => json({}));
		const stuck = groups.person(
			network.person(ALICE, { 'com.atproto.space.deleteRecord': () => xrpcError(500, 'X') })
		);
		expect(await stuck.leaveGroup(GROUP)).toEqual({
			alreadyGone: false,
			confirmationDeleted: false
		});
	});

	it('reads the request back while it waits, and null once it is decided', async () => {
		host('org.atgrp.internal.getJoinRequest', (who) =>
			json({ request: { member: who, createdAt: NOW } })
		);
		expect(await alice.getJoinRequest(GROUP)).toEqual({ member: ALICE, createdAt: NOW });
		expect(network.last('org.atgrp.internal.getJoinRequest').query).toEqual({ group: GROUP });
		host('org.atgrp.internal.getJoinRequest', () => json({}));
		expect(await alice.getJoinRequest(GROUP)).toBeNull();
	});
});

describe('the confirmation', () => {
	it('is a create, so an existing one keeps its date', async () => {
		expect(network.records.has(CONFIRMATION)).toBe(false);
		expect(await alice.confirmMembership(GROUP)).toBe('written');
		const first = network.records.get(CONFIRMATION);
		expect(await alice.confirmMembership(GROUP)).toBe('present');
		expect(network.records.get(CONFIRMATION)).toBe(first);
		expect(network.records.has(CONFIRMATION)).toBe(true);
		await alice.deleteConfirmation(GROUP);
		expect(network.records.has(CONFIRMATION)).toBe(false);
		const written = session.calls.find((call) => call.nsid === 'com.atproto.space.createRecord');
		expect(written?.body).toMatchObject({
			space: MEMBERS,
			repo: ALICE,
			collection: 'org.atgrp.confirmation',
			rkey: 'self'
		});
	});

	it('asks for a new sign-in when the grant is missing', async () => {
		const scoped = groups.person(
			network.person(ALICE, {
				'com.atproto.space.createRecord': () => xrpcError(403, 'ScopeMissingError')
			})
		);
		expect((await failure(scoped.confirmMembership(GROUP))).slice(0, 3)).toEqual([
			'reauthorize',
			'no-permission',
			'own-server'
		]);
	});
});

describe('my groups', () => {
	const group = (n: number) => ({
		did: `did:plc:g${n}`,
		handle: `g${n}.groups.example`,
		displayName: ` Group ${n} `
	});

	it("pages through the host's list", async () => {
		host('org.atgrp.internal.getActorGroups', (who, call) => {
			expect(call.query.actor).toBe(who);
			const from = Number(call.query.cursor ?? 0);
			const page = [group(from), group(from + 1), { did: 'nope' }, null];
			return json({ groups: page, ...(from < 4 ? { cursor: String(from + 2) } : {}) });
		});
		const mine = await alice.getGroups(HOST);
		expect(mine.cutOff).toBe(false);
		expect(mine.groups.map((g) => g.did)).toEqual([
			'did:plc:g0',
			'did:plc:g1',
			'did:plc:g2',
			'did:plc:g3',
			'did:plc:g4',
			'did:plc:g5'
		]);
		expect(mine.groups[0]).toEqual({
			did: 'did:plc:g0',
			handle: 'g0.groups.example',
			displayName: 'Group 0'
		});
		expect(network.count('org.atgrp.internal.getActorGroups')).toBe(3);
	});

	it('says when the list was cut off: a limit, or a cursor that leads nowhere', async () => {
		host('org.atgrp.internal.getActorGroups', () =>
			json({ groups: [group(1), group(2)], cursor: 'same' })
		);
		expect((await alice.getGroups(HOST)).cutOff).toBe(true);
		expect(network.count('org.atgrp.internal.getActorGroups')).toBe(2);
		expect(await alice.getGroups(HOST, { max: 1 })).toEqual({
			groups: [expect.objectContaining({ did: 'did:plc:g1' })],
			cutOff: true
		});
		host('org.atgrp.internal.getActorGroups', () => json({ groups: [], cursor: 'more' }));
		expect(await alice.getGroups(HOST)).toEqual({ groups: [], cutOff: true });
	});

	it('asks only a checked group host', async () => {
		network.addHost('https://pds.example', 'did:web:pds.example', { atgrp: false });
		expect((await failure(alice.getGroups('https://pds.example')))[0]).toBe('not-a-group-host');
		expect(session.calls).toEqual([]);
	});

	it('reads the group as the host shows it to the person', async () => {
		host('org.atgrp.internal.getGroup', () =>
			json({
				group: {
					did: GROUP,
					handle: 'riders.groups.example',
					displayName: 'Riders',
					joinPolicy: 'approval',
					avatar: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
					memberCount: 12,
					viewer: {
						member: true,
						roles: [{ role: 'member' }, { role: 'host' }],
						actions: ['admit', 'fly'],
						accepted: false
					}
				},
				roles: [{ key: 'host', name: 'Host', default: false }],
				bindings: [{ role: 'host', actions: ['admit'], canAssign: [{ role: 'member' }] }],
				spaces: [
					{
						uri: metaSpaceUri(GROUP),
						spaceType: 'org.atgrp.meta',
						policy: { $type: 'org.atgrp.policy', publicRead: true, grants: [] }
					}
				]
			})
		);
		const view = await alice.getGroupView(GROUP);
		expect(view).toMatchObject({
			did: GROUP,
			displayName: 'Riders',
			joinPolicy: 'approval',
			memberCount: 12,
			deactivated: false,
			viewer: { member: true, roles: ['member', 'host'], actions: ['admit'], confirmed: false },
			roles: [{ id: 'host', name: 'Host', actions: ['admit'], canAssign: ['member'] }],
			spaces: [{ uri: metaSpaceUri(GROUP), type: 'org.atgrp.meta', policy: { publicRead: true } }]
		});
		host('org.atgrp.internal.getGroup', () =>
			json({ group: { did: 'did:plc:another', handle: 'x.example' } })
		);
		expect((await failure(alice.getGroupView(GROUP)))[0]).toBe('unavailable');
	});
});

describe('as a member whose roles allow it, without a group session', () => {
	it('lists and denies join requests, naming the group', async () => {
		host('org.atgrp.listJoinRequests', () =>
			json({ requests: [{ member: BOB, createdAt: NOW, message: 'hi' }], cursor: '7' })
		);
		expect(await alice.listJoinRequests(GROUP)).toEqual({
			requests: [{ member: BOB, createdAt: NOW, message: 'hi' }],
			cursor: '7'
		});
		expect(network.last('org.atgrp.listJoinRequests').query).toEqual({ group: GROUP, limit: '50' });
		host('org.atgrp.denyJoinRequest', () => json({}));
		await alice.denyJoinRequest(GROUP, BOB);
		expect(network.last('org.atgrp.denyJoinRequest').body).toEqual({ group: GROUP, member: BOB });
		host('org.atgrp.denyJoinRequest', () => xrpcError(403, 'Forbidden'));
		expect((await failure(alice.denyJoinRequest(GROUP, BOB)))[1]).toBe('no-permission');
	});

	it('lists the invites the group sent', async () => {
		const uri = `${inboxSpaceUri(BOB)}/${GROUP}/org.atgrp.invite/3aaaaaaaaaaaa`;
		host('org.atgrp.internal.listInvites', () =>
			json({
				invites: [
					{
						uri,
						invitee: BOB,
						createdAt: NOW,
						message: 'Come',
						actor: { did: BOB, handle: 'bob.example' }
					},
					{ uri }
				]
			})
		);
		expect(await alice.listSentInvites(GROUP)).toEqual({
			invites: [{ uri, invitee: BOB, handle: 'bob.example', createdAt: NOW, message: 'Come' }]
		});
	});
});

describe('the groups a person confirmed in, from their own server', () => {
	it('lists the members spaces their server says they wrote in', async () => {
		const asked: unknown[] = [];
		const person = groups.person(
			network.person(ALICE, {
				'com.atproto.space.listSpaces': (call) => {
					asked.push(call.query);
					return call.query.cursor
						? json({
								spaces: [
									{ space: membersSpaceUri('did:plc:two') },
									{ space: membersSpaceUri(GROUP) }
								]
							})
						: json({
								spaces: [
									{ space: membersSpaceUri(GROUP) },
									{ space: metaSpaceUri(GROUP) },
									{ space: 'x' },
									null
								],
								cursor: 'next'
							});
				}
			})
		);
		expect(await person.listConfirmedGroups()).toEqual({
			groups: [GROUP, 'did:plc:two'],
			cutOff: false
		});
		expect(asked).toEqual([
			{ spaceType: 'org.atgrp.members', limit: '100' },
			{ spaceType: 'org.atgrp.members', limit: '100', cursor: 'next' }
		]);
		expect(await person.listConfirmedGroups({ max: 1 })).toEqual({ groups: [GROUP], cutOff: true });
	});
});

describe('invites', () => {
	const INBOX = inboxSpaceUri(ALICE);

	it('makes the inbox any group may write in and only its owner reads', async () => {
		const made: unknown[] = [];
		const person = groups.person(
			network.person(ALICE, {
				'com.atproto.space.createSpace': (call) => {
					made.push(call.body);
					return made.length === 1 ? json({ space: INBOX }) : xrpcError(400, 'SpaceAlreadyExists');
				}
			})
		);
		expect(await person.ensureInbox()).toBe('created');
		expect(await person.ensureInbox()).toBe('present');
		expect(made[0]).toEqual({
			spaceType: 'org.atgrp.inbox',
			skey: 'self',
			policy: { $type: 'com.atproto.memberspace.policy', publicWrite: true }
		});
	});

	it('lists and declines invites through the host', async () => {
		host('org.atgrp.internal.getActorInvites', (_, call) =>
			json({
				invites: [
					{
						group: { did: GROUP, handle: 'riders.groups.example', displayName: 'Riders' },
						createdAt: NOW,
						message: 'Come'
					},
					{ group: { did: 'bad' }, createdAt: NOW }
				],
				asked: call.query
			})
		);
		expect(await alice.getInvites(HOST, { group: GROUP })).toEqual([
			{
				group: { did: GROUP, handle: 'riders.groups.example', displayName: 'Riders' },
				createdAt: NOW,
				message: 'Come'
			}
		]);
		expect(network.last('org.atgrp.internal.getActorInvites').query).toEqual({ group: GROUP });
		host('org.atgrp.internal.declineInvite', () => json({}));
		await alice.declineInvite(GROUP);
		expect(network.last('org.atgrp.internal.declineInvite').body).toEqual({ group: GROUP });
		host('org.atgrp.internal.declineInvite', () => xrpcError(400, 'InviteNotFound'));
		expect((await failure(alice.declineInvite(GROUP)))[1]).toBe('invite-not-found');
	});
});
