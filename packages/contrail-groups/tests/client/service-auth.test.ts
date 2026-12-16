// A person's service auth tokens, kept for the next call to the same method at the same host:
// host 0.14.0 keeps no `jti`, so a token holds until its `exp`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeError, GroupsError } from '../../src/client/errors.js';
import { createGroups, type Groups } from '../../src/client/index.js';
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

const GET_SERVICE_AUTH = 'com.atproto.server.getServiceAuth';
const START = Date.parse('2026-12-10T12:00:00.000Z');

let network: FakeNetwork;
let groups: Groups;

function host(nsid: string, answer: (who: string, call: Call) => Response, origin = HOST) {
	network.routes.set(`${origin} ${nsid}`, (call) => {
		const who = serviceCaller(call, origin === HOST ? HOST_DID : 'did:plc:hostkey');
		return typeof who === 'string' ? answer(who, call) : who;
	});
}

const asked = (calls: Call[]) => calls.filter((call) => call.nsid === GET_SERVICE_AUTH);
const tokensSent = (nsid: string) =>
	network.calls
		.filter((call) => call.nsid === nsid)
		.map((call) => call.headers.get('authorization'));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(START);
	network = await FakeNetwork.create();
	groups = createGroups({ fetch: network.fetch, plcUrl: PLC, dohUrl: null });
	host('org.atgrp.leaveGroup', () => json({}));
	host('org.atgrp.cancelJoinRequest', () => json({}));
});

afterEach(() => {
	vi.useRealTimers();
});

describe('service auth tokens', () => {
	it('asks for five minutes, and uses the token again for the same method at the same host', async () => {
		const session = network.person(ALICE);
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		await alice.leaveGroup(GROUP);
		// Another client for the same person shares the instance's tokens.
		await groups.person(session).leaveGroup(GROUP);
		expect(asked(session.calls).map((call) => call.query)).toEqual([
			{
				aud: `${HOST_DID}#atgrp`,
				lxm: 'org.atgrp.leaveGroup',
				exp: String(START / 1000 + 300)
			}
		]);
		const sent = tokensSent('org.atgrp.leaveGroup');
		expect(sent).toHaveLength(3);
		expect(new Set(sent).size).toBe(1);
	});

	it('asks again once less than 30 seconds of a token are left', async () => {
		const session = network.person(ALICE);
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		vi.setSystemTime(START + 269_000);
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(1);
		vi.setSystemTime(START + 271_000);
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
		expect(asked(session.calls)[1].query.exp).toBe(String((START + 271_000) / 1000 + 300));
		const sent = tokensSent('org.atgrp.leaveGroup');
		expect(sent[2]).not.toBe(sent[1]);
	});

	it('keeps a token no longer than its server made it live, whatever was asked', async () => {
		// A server that ignores `exp` and signs for its default minute.
		const session = network.person(ALICE, {
			[GET_SERVICE_AUTH]: (call) =>
				json({ token: serviceToken(ALICE, call.query.aud, call.query.lxm) })
		});
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		vi.setSystemTime(START + 29_000);
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(1);
		vi.setSystemTime(START + 31_000);
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
	});

	it('shares one request among calls made at once', async () => {
		const session = network.person(ALICE);
		const alice = groups.person(session);
		await Promise.all([alice.leaveGroup(GROUP), alice.leaveGroup(GROUP), alice.leaveGroup(GROUP)]);
		expect(asked(session.calls)).toHaveLength(1);
		expect(new Set(tokensSent('org.atgrp.leaveGroup')).size).toBe(1);
	});

	it('shares no token across people, hosts or methods', async () => {
		const aliceSession = network.person(ALICE);
		const bobSession = network.person(BOB);
		const alice = groups.person(aliceSession);
		const bob = groups.person(bobSession);
		network.addHost('https://gh2.example', 'did:plc:hostkey');
		network.addAccount('did:plc:other', 'https://gh2.example');
		host('org.atgrp.leaveGroup', () => json({}), 'https://gh2.example');

		await alice.leaveGroup(GROUP);
		await bob.leaveGroup(GROUP);
		await alice.leaveGroup('did:plc:other');
		await alice.cancelJoinRequest(GROUP);
		await alice.leaveGroup(GROUP);
		await bob.leaveGroup(GROUP);
		await alice.leaveGroup('did:plc:other');

		expect(asked(aliceSession.calls).map((call) => [call.query.aud, call.query.lxm])).toEqual([
			[`${HOST_DID}#atgrp`, 'org.atgrp.leaveGroup'],
			['did:plc:hostkey#atgrp', 'org.atgrp.leaveGroup'],
			[`${HOST_DID}#atgrp`, 'org.atgrp.cancelJoinRequest']
		]);
		expect(asked(bobSession.calls)).toHaveLength(1);
		// Each host took a token for itself and for this method; each person's says who they are.
		const callers = network.calls
			.filter((call) => call.nsid.startsWith('org.atgrp.'))
			.map((call) => serviceCaller(call, call.origin === HOST ? HOST_DID : 'did:plc:hostkey'));
		expect(callers).toEqual([ALICE, BOB, ALICE, ALICE, ALICE, BOB, ALICE]);
	});

	it('asks again, once, when the host says a kept token has lapsed', async () => {
		const session = network.person(ALICE);
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		// The host's clock runs ahead, or it rotated nothing but refuses anyway.
		let refusals = 1;
		network.routes.set(`${HOST} org.atgrp.leaveGroup`, (call) =>
			refusals-- > 0 ? xrpcError(401, 'JwtExpired') : json({ who: serviceCaller(call) })
		);
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
		const sent = tokensSent('org.atgrp.leaveGroup');
		expect(sent).toHaveLength(3);
		expect(sent[1]).toBe(sent[0]);
		expect(sent[2]).not.toBe(sent[1]);
		// The fresh token is the one kept.
		network.routes.set(`${HOST} org.atgrp.leaveGroup`, () => json({}));
		await alice.leaveGroup(GROUP);
		expect(tokensSent('org.atgrp.leaveGroup')[3]).toBe(sent[2]);
		expect(asked(session.calls)).toHaveLength(2);
	});

	it('retries a bad signature too, but never more than once', async () => {
		const session = network.person(ALICE);
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		network.routes.set(`${HOST} org.atgrp.leaveGroup`, () => xrpcError(401, 'BadJwtSignature'));
		const failed = await alice.leaveGroup(GROUP).catch((e: unknown) => e);
		expect(failed).toBeInstanceOf(GroupsError);
		expect((failed as GroupsError).error).toBe('BadJwtSignature');
		expect(tokensSent('org.atgrp.leaveGroup')).toHaveLength(3);
		expect(asked(session.calls)).toHaveLength(2);
	});

	it('does not retry a fresh token, or any other failure', async () => {
		const session = network.person(ALICE);
		const alice = groups.person(session);
		// A fresh token refused: a fresh one again would be the same.
		network.routes.set(`${HOST} org.atgrp.leaveGroup`, () => xrpcError(401, 'JwtExpired'));
		await expect(alice.leaveGroup(GROUP)).rejects.toThrow(GroupsError);
		expect(tokensSent('org.atgrp.leaveGroup')).toHaveLength(1);
		// Nor is it kept.
		await expect(alice.leaveGroup(GROUP)).rejects.toThrow(GroupsError);
		expect(asked(session.calls)).toHaveLength(2);

		for (const answer of [
			() => xrpcError(401, 'BadJwtAudience'),
			() => xrpcError(401, 'BadJwtLexiconMethod'),
			() => xrpcError(401, 'NotAuthorized'),
			() => xrpcError(401, 'BadJwt'),
			() => new Response('', { status: 401 }),
			() => xrpcError(500, 'InternalServerError'),
			() => xrpcError(400, 'GroupNotFound')
		]) {
			network.calls.length = 0;
			host('org.atgrp.cancelJoinRequest', () => json({}));
			await alice.cancelJoinRequest(GROUP); // a kept token for the next call
			network.routes.set(`${HOST} org.atgrp.cancelJoinRequest`, answer);
			await expect(alice.cancelJoinRequest(GROUP)).rejects.toThrow(GroupsError);
			expect(tokensSent('org.atgrp.cancelJoinRequest')).toHaveLength(2);
		}
	});

	it('keeps tokens out of errors', async () => {
		const alice = groups.person(network.person(ALICE));
		await alice.leaveGroup(GROUP);
		const token = tokensSent('org.atgrp.leaveGroup')[0]!.slice('Bearer '.length);
		network.routes.set(`${HOST} org.atgrp.leaveGroup`, () =>
			xrpcError(401, 'JwtExpired', `bad token ${token}`)
		);
		const failed = (await alice.leaveGroup(GROUP).catch((e: unknown) => e)) as GroupsError;
		for (const text of [failed.message, describeError(failed), JSON.stringify(failed)]) {
			expect(text).not.toContain(token);
		}
	});

	it('forgets them on clearCaches', async () => {
		const session = network.person(ALICE);
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		groups.clearCaches();
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
	});

	it('asks for one on every call, with no exp, when the lifetime is 0', async () => {
		const off = createGroups({
			fetch: network.fetch,
			plcUrl: PLC,
			dohUrl: null,
			serviceAuthTtlSeconds: 0
		});
		const session = network.person(ALICE);
		const alice = off.person(session);
		await alice.leaveGroup(GROUP);
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls).map((call) => call.query)).toEqual([
			{ aud: `${HOST_DID}#atgrp`, lxm: 'org.atgrp.leaveGroup' },
			{ aud: `${HOST_DID}#atgrp`, lxm: 'org.atgrp.leaveGroup' }
		]);
		// And a custom source is asked without one.
		const exps: (number | undefined)[] = [];
		await off
			.person({
				...network.person(ALICE),
				serviceAuth: async (audience, method, exp) => {
					exps.push(exp);
					return serviceToken(ALICE, audience, method, exp);
				}
			})
			.leaveGroup(GROUP);
		expect(exps).toEqual([undefined]);
	});

	it('takes a lifetime a person’s server allows', () => {
		const make = (serviceAuthTtlSeconds: number) => () =>
			createGroups({ fetch: network.fetch, serviceAuthTtlSeconds });
		for (const ok of [0, 60, 300, 3540]) expect(make(ok)).not.toThrow();
		for (const bad of [-1, 1, 59, 3541, 3600, 1.5, Number.NaN])
			expect(make(bad)).toThrow(GroupsError);
	});

	it('treats 401 ExpiredToken as a lapsed token', async () => {
		const session = network.person(ALICE);
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		let refusals = 1;
		network.routes.set(`${HOST} org.atgrp.leaveGroup`, () =>
			refusals-- > 0 ? xrpcError(401, 'ExpiredToken') : json({})
		);
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
		expect(tokensSent('org.atgrp.leaveGroup')).toHaveLength(3);
	});

	it('keeps neither token after a retry the host refuses too', async () => {
		const session = network.person(ALICE);
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		network.routes.set(`${HOST} org.atgrp.leaveGroup`, () => xrpcError(401, 'JwtExpired'));
		await expect(alice.leaveGroup(GROUP)).rejects.toThrow(GroupsError);
		expect(asked(session.calls)).toHaveLength(2);
		network.calls.length = 0;
		host('org.atgrp.leaveGroup', () => json({}));
		await alice.leaveGroup(GROUP);
		// One host call, on one fresh token.
		expect(tokensSent('org.atgrp.leaveGroup')).toHaveLength(1);
		expect(asked(session.calls)).toHaveLength(3);
	});

	it('keeps a token that names no exp for no call after', async () => {
		const session = network.person(ALICE, {
			[GET_SERVICE_AUTH]: () => json({ token: 'not.a-jwt-payload.sig' })
		});
		network.routes.set(`${HOST} org.atgrp.leaveGroup`, () => json({}));
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
	});

	it('keeps a token no longer than asked for, whatever the server signed', async () => {
		const session = network.person(ALICE, {
			[GET_SERVICE_AUTH]: (call) =>
				json({ token: serviceToken(ALICE, call.query.aud, call.query.lxm, START / 1000 + 3000) })
		});
		const alice = groups.person(session);
		await alice.leaveGroup(GROUP);
		vi.setSystemTime(START + 271_000);
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
	});

	it('keeps nothing from a shared first request that failed', async () => {
		let fail = true;
		const session = network.person(ALICE, {
			[GET_SERVICE_AUTH]: (call) =>
				fail
					? xrpcError(502, 'UpstreamFailure')
					: json({ token: serviceToken(ALICE, call.query.aud, call.query.lxm) })
		});
		const alice = groups.person(session);
		const failed = await Promise.allSettled([alice.leaveGroup(GROUP), alice.leaveGroup(GROUP)]);
		expect(failed.map((r) => r.status)).toEqual(['rejected', 'rejected']);
		expect(asked(session.calls)).toHaveLength(1);
		fail = false;
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
	});

	it('does not keep what a request brings after clearCaches', async () => {
		let release!: () => void;
		const gate = new Promise<void>((done) => (release = done));
		const session = network.person(ALICE, {
			[GET_SERVICE_AUTH]: async (call) => {
				await gate;
				return json({
					token: serviceToken(
						ALICE,
						call.query.aud,
						call.query.lxm,
						call.query.exp ? Number(call.query.exp) : undefined
					)
				});
			}
		});
		const alice = groups.person(session);
		const pending = alice.leaveGroup(GROUP);
		await vi.waitFor(() => expect(asked(session.calls)).toHaveLength(1));
		groups.clearCaches();
		release();
		await pending;
		await alice.leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
	});
});

describe('which sessions share a token', () => {
	it('never shares one between sessions granted different scopes', async () => {
		const wide = network.person(ALICE);
		const narrow = network.person(ALICE);
		const a = groups.person({ ...wide, scope: `atproto rpc:org.atgrp.leaveGroup?aud=*` });
		const b = groups.person({
			...narrow,
			scope: `atproto rpc:org.atgrp.leaveGroup?aud=* rpc:org.atgrp.requestJoin?aud=*`
		});
		await a.leaveGroup(GROUP);
		await b.leaveGroup(GROUP);
		expect(asked(wide.calls)).toHaveLength(1);
		expect(asked(narrow.calls)).toHaveLength(1);
		// The same grant, written in another order, does.
		const c = network.person(ALICE);
		await groups
			.person({
				...c,
				scope: `rpc:org.atgrp.requestJoin?aud=*  rpc:org.atgrp.leaveGroup?aud=* atproto`
			})
			.leaveGroup(GROUP);
		expect(asked(c.calls)).toHaveLength(0);
	});

	it('keeps nothing for a session whose scope does not hold the method: its server decides', async () => {
		const first = network.person(ALICE);
		await groups.person(first).leaveGroup(GROUP); // a token kept for a session of unknown scope
		const revoked = network.person(ALICE, {
			[GET_SERVICE_AUTH]: () => xrpcError(403, 'ScopeMissingError')
		});
		const person = groups.person({ ...revoked, scope: 'atproto rpc:org.atgrp.requestJoin?aud=*' });
		for (let i = 0; i < 2; i++) {
			const failed = (await person.leaveGroup(GROUP).catch((e: unknown) => e)) as GroupsError;
			expect([failed.kind, failed.reason]).toEqual(['reauthorize', 'no-permission']);
		}
		expect(asked(revoked.calls)).toHaveLength(2);
		// And a scope this package reads differently than the server: asked every time.
		const generic = network.person(ALICE);
		const other = groups.person({ ...generic, scope: 'atproto transition:generic' });
		await other.leaveGroup(GROUP);
		await other.leaveGroup(GROUP);
		expect(asked(generic.calls)).toHaveLength(2);
	});

	it('never shares one between a custom source and the person’s server', async () => {
		const server = network.person(ALICE);
		await groups.person(server).leaveGroup(GROUP);
		const minted: string[] = [];
		const custom = groups.person({
			...network.person(ALICE),
			serviceAuth: async (audience, method, exp) => {
				minted.push(method);
				return serviceToken(ALICE, audience, method, exp);
			}
		});
		await custom.leaveGroup(GROUP);
		await custom.leaveGroup(GROUP);
		expect(minted).toEqual(['org.atgrp.leaveGroup']);
		await groups.person(server).leaveGroup(GROUP);
		expect(asked(server.calls)).toHaveLength(1);
	});
});

describe('forgetPerson', () => {
	it("forgets one person's tokens, in every session, and no one else's", async () => {
		const alice = network.person(ALICE);
		const aliceScoped = network.person(ALICE);
		const bob = network.person(BOB);
		const scope = 'atproto rpc:org.atgrp.leaveGroup?aud=*';
		await groups.person(alice).leaveGroup(GROUP);
		await groups.person({ ...aliceScoped, scope }).leaveGroup(GROUP);
		await groups.person(bob).leaveGroup(GROUP);
		groups.forgetPerson(ALICE);
		await groups.person(alice).leaveGroup(GROUP);
		await groups.person({ ...aliceScoped, scope }).leaveGroup(GROUP);
		await groups.person(bob).leaveGroup(GROUP);
		expect(asked(alice.calls)).toHaveLength(2);
		expect(asked(aliceScoped.calls)).toHaveLength(2);
		expect(asked(bob.calls)).toHaveLength(1);
	});

	it('keeps nothing a request in flight brings, and leaves a DID that merely starts the same', async () => {
		let release!: () => void;
		const gate = new Promise<void>((done) => (release = done));
		const longer = `${ALICE}x`;
		network.addAccount(longer, 'https://pds.alice.example');
		const other = network.person(longer);
		await groups.person(other).leaveGroup(GROUP);
		const session = network.person(ALICE, {
			[GET_SERVICE_AUTH]: async (call) => {
				await gate;
				return json({
					token: serviceToken(ALICE, call.query.aud, call.query.lxm, Number(call.query.exp))
				});
			}
		});
		const pending = groups.person(session).leaveGroup(GROUP);
		await vi.waitFor(() => expect(asked(session.calls)).toHaveLength(1));
		groups.forgetPerson(ALICE);
		release();
		await pending;
		await groups.person(session).leaveGroup(GROUP);
		expect(asked(session.calls)).toHaveLength(2);
		await groups.person(other).leaveGroup(GROUP);
		expect(asked(other.calls)).toHaveLength(1);
	});
});
