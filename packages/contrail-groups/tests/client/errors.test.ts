import { describe, expect, it } from 'vitest';
import {
	answerError,
	describeError,
	GroupsError,
	isGroupsError,
	isRefusal,
	sessionError
} from '../../src/client/errors.js';

const at = (status: number, error: string | null, context: Parameters<typeof answerError>[2]) =>
	answerError('org.atgrp.requestJoin', { status, error }, context);

describe('answerError', () => {
	it('names the refusals a group host makes', () => {
		for (const [error, reason] of [
			['JoinClosed', 'join-closed'],
			['GroupNotFound', 'group-not-found'],
			['LastConfigurer', 'last-admin'],
			['NotAMember', 'not-a-member'],
			['InvalidInvite', 'invalid-invite'],
			['InviteNotFound', 'invite-not-found'],
			['JoinRequestNotFound', 'request-not-found'],
			['RoleInUse', 'role-in-use'],
			['NotAssignable', 'not-assignable'],
			['ScopeNotHeld', 'permission-not-held'],
			['MemberRole', 'member-role-required'],
			['MembersSpaceFixed', 'members-space-fixed'],
			['SpaceNotFound', 'space-not-found'],
			['SpaceDeleted', 'space-deleted'],
			['SpaceAlreadyExists', 'already-exists'],
			['RecordAlreadyExists', 'already-exists'],
			['RepoDeactivated', 'deactivated'],
			['InvalidRequest', 'invalid-request']
		] as const) {
			const e = at(400, error, 'service-auth');
			expect([e.kind, e.reason, e.error], error).toEqual(['refused', reason, error]);
		}
		expect(at(403, 'Forbidden', 'group-session').reason).toBe('no-permission');
		expect(at(403, 'NotAuthorized', 'group-session').reason).toBe('no-permission');
	});

	it("keeps a refusal it has no name for as `other`, with the server's name", () => {
		const e = at(400, 'SomethingNew', 'service-auth');
		expect([e.kind, e.reason, e.error]).toEqual(['refused', 'other', 'SomethingNew']);
	});

	it('asks for a new sign-in when the grant lacks the permission, whoever says so', () => {
		for (const error of ['ScopeMissing', 'ScopeMissingError']) {
			const e = at(403, error, 'group-session');
			expect([e.kind, e.reason]).toEqual(['reauthorize', 'no-permission']);
		}
		expect(at(403, 'ScopeMissingError', 'own-session').source).toBe('own-server');
	});

	it('refuses, without asking for a new sign-in, when a space does not take this app', () => {
		for (const [status, context] of [
			[403, 'group-session'],
			[400, 'credential'],
			[401, 'own-session']
		] as const) {
			const e = at(status, 'AppNotAuthorized', context);
			expect([e.kind, e.reason, e.error]).toEqual([
				'refused',
				'app-not-authorized',
				'AppNotAuthorized'
			]);
		}
		expect(isRefusal(at(403, 'AppNotAuthorized', 'group-session'), 'app-not-authorized')).toBe(
			true
		);
	});

	it('reads a 401 by who was asked', () => {
		expect(at(401, 'invalid_token', 'group-session').kind).toBe('reauthorize');
		expect(at(401, null, 'own-session').kind).toBe('reauthorize');
		expect(at(400, 'InvalidToken', 'own-session').kind).toBe('reauthorize');
		// A service auth or credential the host does not take is not the person's to fix.
		expect(at(401, 'BadJwtSignature', 'service-auth').kind).toBe('unavailable');
		expect(at(401, 'MissingJwt', 'credential').kind).toBe('unavailable');
		// A refusal a host names is one whatever its status: 0.14.0 answers 401 `NotAuthorized` to
		// a signed-in person whose roles do not let them read a space.
		const closed = at(401, 'NotAuthorized', 'service-auth');
		expect([closed.kind, closed.reason]).toEqual(['refused', 'no-permission']);
		// A session's own 401 still means the session, whatever refusal it names (only
		// `AppNotAuthorized` is read as the space's answer, at any status).
		expect(at(401, 'NotAuthorized', 'group-session').kind).toBe('reauthorize');
		// But a revoked credential says its holder reads the space no more.
		const revoked = at(401, 'CredentialRevoked', 'credential');
		expect([revoked.kind, revoked.reason]).toEqual(['refused', 'no-permission']);
	});

	it('takes an outage, a rate limit, a missing method and an unnamed 4xx as unavailable', () => {
		expect(at(500, 'InternalServerError', 'service-auth').kind).toBe('unavailable');
		expect(at(502, null, 'service-auth').kind).toBe('unavailable');
		expect(at(429, 'RateLimitExceeded', 'service-auth').kind).toBe('unavailable');
		expect(at(501, 'MethodNotImplemented', 'service-auth').kind).toBe('unavailable');
		expect(at(404, null, 'service-auth').kind).toBe('unavailable');
		expect(at(403, null, 'service-auth').kind).toBe('unavailable');
	});

	it('never keeps a message, or an error name that is not one word', () => {
		const e = at(400, 'did:plc:someone typed this', 'service-auth');
		expect(e.error).toBeUndefined();
		expect(e.message).not.toContain('did:plc');
		expect(describeError(e)).toBe('refused other host org.atgrp.requestJoin 400');
	});
});

describe('sessionError', () => {
	it("tells a session that cannot be used from a network failure, by the error's name", () => {
		class TokenRefreshError extends Error {
			override name = 'TokenRefreshError';
		}
		expect(sessionError('x.y.z', new TokenRefreshError('did:plc:secret'), 'own-session').kind).toBe(
			'reauthorize'
		);
		const failed = sessionError('x.y.z', new TypeError('fetch failed'), 'group-session');
		expect([failed.kind, failed.source]).toEqual(['unavailable', 'host']);
		expect(failed.message).not.toContain('fetch failed');
	});

	// Shaped like @atcute/oauth-node-client's: `status` is a getter on the token endpoint's
	// response, `error` the OAuth error code (`unknown_error` when the answer was not OAuth JSON),
	// and a refresh that fails wraps it as `cause`.
	class OAuthResponseError extends Error {
		override name = 'OAuthResponseError';
		constructor(
			private readonly response: { status: number },
			readonly error?: string
		) {
			super(`OAuth ${error ?? 'unknown'} error`);
		}
		get status() {
			return this.response.status;
		}
	}
	class TokenRefreshError extends Error {
		override name = 'TokenRefreshError';
	}
	// @atcute/oauth-browser-client's: `status` is a code of its own, the answer's is on `response`.
	class FetchResponseError extends Error {
		override name = 'FetchResponseError';
		constructor(
			readonly response: { status: number },
			readonly status: number
		) {
			super('unexpected content-type');
		}
	}
	const fromToken = (status: number, error?: string) =>
		sessionError('x.y.z', new OAuthResponseError({ status }, error), 'group-session');
	const wrap = (cause: Error) => new TokenRefreshError('refresh failed', { cause });

	it('takes a token endpoint that is down, slow, redirects or limits requests as unavailable', () => {
		for (const status of [500, 502, 503, 429, 408, 302]) {
			const e = fromToken(status, 'invalid_grant');
			expect([e.kind, e.status], String(status)).toEqual(['unavailable', status]);
		}
		const wrapped = sessionError(
			'x.y.z',
			wrap(new OAuthResponseError({ status: 503 })),
			'own-session'
		);
		expect([wrapped.kind, wrapped.status]).toEqual(['unavailable', 503]);
		// Two levels down.
		const deep = sessionError(
			'x.y.z',
			wrap(new Error('outer', { cause: new OAuthResponseError({ status: 502 }) })),
			'own-session'
		);
		expect([deep.kind, deep.status]).toEqual(['unavailable', 502]);
	});

	it('takes an OAuth answer that names an outage, or is not OAuth at all, as unavailable', () => {
		for (const error of ['temporarily_unavailable', 'server_error', 'unknown_error', undefined]) {
			expect(fromToken(400, error).kind, String(error)).toBe('unavailable');
		}
		// A proxy's or a firewall's page instead of the token endpoint's JSON.
		expect(fromToken(403, 'unknown_error').kind).toBe('unavailable');
		expect(fromToken(404).kind).toBe('unavailable');
	});

	it('still asks for a new sign-in when the token endpoint refuses the session', () => {
		expect(fromToken(400, 'invalid_grant').kind).toBe('reauthorize');
		expect(fromToken(401, 'invalid_client').kind).toBe('reauthorize');
		expect(fromToken(401).kind).toBe('reauthorize');
		const wrapped = sessionError(
			'x.y.z',
			wrap(new OAuthResponseError({ status: 400 }, 'invalid_grant')),
			'own-session'
		);
		expect([wrapped.kind, wrapped.status]).toEqual(['reauthorize', 400]);
	});

	it('keeps only an HTTP status', () => {
		const withStatus = (status: unknown) =>
			Object.assign(new TokenRefreshError('refresh failed'), { status });
		for (const status of [2, 0, 999, Number.NaN, '503']) {
			const e = sessionError('x.y.z', withStatus(status), 'own-session');
			expect([e.kind, e.status], String(status)).toEqual(['reauthorize', undefined]);
		}
		const fetched = sessionError(
			'x.y.z',
			new FetchResponseError({ status: 502 }, 2),
			'group-session'
		);
		expect([fetched.kind, fetched.status]).toEqual(['unavailable', 502]);
		const none = sessionError('x.y.z', new TokenRefreshError('refresh failed'), 'own-session');
		expect([none.kind, none.status]).toEqual(['reauthorize', undefined]);
	});
});

describe('the checks', () => {
	it('narrow by kind and reason', () => {
		const e = new GroupsError('refused', 'no', { reason: 'join-closed' });
		expect(isGroupsError(e)).toBe(true);
		expect(isGroupsError(e, 'unavailable')).toBe(false);
		expect(isRefusal(e)).toBe(true);
		expect(isRefusal(e, 'join-closed')).toBe(true);
		expect(isRefusal(e, 'last-admin')).toBe(false);
		expect(isRefusal(new Error('no'))).toBe(false);
		expect(describeError(new TypeError('secret'))).toBe('TypeError');
		expect(describeError('text')).toBe('unknown');
	});
});
