// Service auth tokens a person's server signed, kept a few minutes for the next call to the same
// method at the same host. A group host (0.14.0, `service_caller`) checks a token's signature,
// `exp`, `aud` and `lxm` and keeps no `jti`, so one token holds for every call to its method
// until it lapses. In this instance's memory only: never stored, logged or put in an error.
import { invalidInput } from './errors.js';
import { holdsRpc } from './scopes.js';
import { BoundedCache } from './transport.js';

/** A person's server signs a token for a named method at most an hour ahead of its own clock
 *  (`@atproto/pds`'s `getServiceAuth`), and refuses the whole request past that: a minute less
 *  leaves room for this machine's clock to run ahead of the server's. */
const MAX_TTL_SECONDS = 59 * 60;
/** A kept token is used while more than this is left of it: a host's clock may run ahead. */
const MARGIN_MS = 30_000;
const KEPT = 1024;

export const DEFAULT_SERVICE_AUTH_TTL_SECONDS = 300;

/** What a host answers for a token that a fresh one could fix: lapsed by its clock, or signed
 *  with a key the person's server has since rotated. Host 0.14.0's names (`service_caller`);
 *  `ExpiredToken` is what a PDS says. Not `BadJwtAudience`, `BadJwtLexiconMethod` or a malformed
 *  token: a fresh one would be the same. */
const STALE = new Set(['JwtExpired', 'ExpiredToken', 'BadJwtSignature']);

export function staleToken(answer: { status: number; error: string | null }): boolean {
	return answer.status === 401 && answer.error !== null && STALE.has(answer.error);
}

/** When `token` (a JWT) lapses, in ms, or null when its payload does not say. Read, not checked:
 *  the host checks it. */
function lapses(token: string): number | null {
	const payload = token.split('.')[1];
	if (!payload) return null;
	try {
		const text = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
		const exp = (JSON.parse(text) as { exp?: unknown }).exp;
		return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
	} catch {
		return null;
	}
}

/** The start of every key a person's tokens are kept under: `forget` with it clears them all. */
export function personKeyPrefix(did: string): string {
	return `${did} `;
}

/** Where a token for `nsid` at `audience` is kept for this session, or null when none may be:
 *  its granted scope is known and does not hold the method (or is read differently here than at
 *  the person's server, as `transition:generic` is), so their server decides on every call.
 *  Sessions share a token only when they share the DID, the source (the server through `handle`,
 *  or a custom `serviceAuth`) and the granted scope, the same scope in any order. A session whose
 *  scope is not given shares only with others whose scope is not given. */
export function serviceTokenKey(
	session: { did: string; scope?: string; custom: boolean },
	audience: string,
	nsid: string
): string | null {
	const granted = session.scope?.split(/\s+/).filter(Boolean);
	if (granted && !holdsRpc(granted.join(' '), nsid, audience)) return null;
	const scope = granted ? [...new Set(granted)].sort().join(' ') : '?';
	return `${personKeyPrefix(session.did)}${session.custom ? 'custom' : 'server'} ${audience} ${nsid} ${scope}`;
}

export class ServiceTokens {
	/** How long a token is asked for, in seconds; 0 asks for the server's default and keeps none. */
	readonly ttlSeconds: number;
	readonly #kept = new BoundedCache<string>(KEPT);
	readonly #asking = new Map<string, Promise<string>>();

	constructor(ttlSeconds = DEFAULT_SERVICE_AUTH_TTL_SECONDS) {
		if (
			!Number.isInteger(ttlSeconds) ||
			(ttlSeconds !== 0 && (ttlSeconds < 60 || ttlSeconds > MAX_TTL_SECONDS))
		) {
			throw invalidInput('serviceAuthTtlSeconds is 0, or whole seconds from 60 to 3540');
		}
		this.ttlSeconds = ttlSeconds;
	}

	/** A token for `key`: a kept one, or one `mint` asks for, lapsing at `exp` (seconds; undefined
	 *  when nothing is kept). Calls for the same key at once share one request. `kept` says
	 *  whether it was already here before this call. */
	async get(
		key: string | null,
		mint: (exp: number | undefined) => Promise<string>
	): Promise<{ token: string; kept: boolean }> {
		if (this.ttlSeconds === 0 || key === null) return { token: await mint(undefined), kept: false };
		const kept = this.#kept.get(key);
		if (kept) return { token: kept, kept: true };
		const asking = this.#asking.get(key);
		if (asking) return { token: await asking, kept: false };
		const asked = Date.now();
		const request = mint(Math.floor(asked / 1000) + this.ttlSeconds).then((token) => {
			// Whatever the server made of the `exp` asked for, and never longer than asked.
			const until = Math.min(lapses(token) ?? 0, asked + this.ttlSeconds * 1000);
			if (this.#asking.get(key) === request)
				this.#kept.set(key, token, until - MARGIN_MS - Date.now());
			return token;
		});
		this.#asking.set(key, request);
		try {
			return { token: await request, kept: false };
		} finally {
			if (this.#asking.get(key) === request) this.#asking.delete(key);
		}
	}

	/** Forgets every token kept or being asked for whose key starts with `prefix`. A request in
	 *  flight still answers its callers, but what it brings is not kept. */
	forget(prefix: string): void {
		this.#kept.deleteWhere((key) => key.startsWith(prefix));
		for (const key of [...this.#asking.keys()])
			if (key.startsWith(prefix)) this.#asking.delete(key);
	}

	/** Forgets `token` for `key`, unless a newer one took its place. */
	drop(key: string | null, token: string): void {
		if (key !== null && this.#kept.get(key) === token) this.#kept.delete(key);
	}

	clear(): void {
		this.#kept.clear();
		this.#asking.clear();
	}
}
