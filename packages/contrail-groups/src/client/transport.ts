// Every request this package sends to a server someone else named: a group host, a member's PDS,
// the domain behind a did:web or a handle. Each goes only where it was addressed (no redirect is
// followed), with a time limit, and its answer is read only up to a size limit. Which origins may
// be asked at all is decided before any request.
import { GroupsError, invalidInput } from './errors.js';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** What a server is asked as: a group host; the host of someone's repo in a space (a member's
 *  PDS, or a group host again); or a did:web's or a handle's own host. */
export type OriginPurpose = 'group-host' | 'repo-host' | 'identity';

export interface TransportOptions {
	/** The `fetch` to send with. Default: the runtime's. */
	fetch?: FetchLike;
	/** Called for every origin that passed the built-in rules, with what it is asked as; return
	 *  false to refuse it (a block list, or an allow list of known group hosts). */
	allowOrigin?: (origin: URL, purpose: OriginPurpose) => boolean;
	/** Origins taken as named, exempt from the built-in rules (not from `allowOrigin`): a group
	 *  host on a local or test network, over http or at a port. */
	trustedOrigins?: readonly string[];
	/** For each request. Default 8000. */
	timeoutMs?: number;
	/** The most read of a JSON answer. Default 1,000,000. */
	maxAnswerBytes?: number;
}

export const DEFAULT_TIMEOUT_MS = 8_000;
export const DEFAULT_ANSWER_LIMIT_BYTES = 1_000_000;

const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

/** Why `url` is not a server this package asks, or null when it is one: https at its default
 *  port, no credentials, no IP address, no localhost, a name with a dot. */
export function originRefusal(url: URL): string | null {
	if (url.username || url.password) return 'an address with credentials';
	if (url.protocol !== 'https:') return 'not https';
	if (url.port) return 'not at its default port';
	const name = url.hostname;
	if (name.startsWith('[') || IPV4.test(name)) return 'an IP address';
	if (name === 'localhost' || name.endsWith('.localhost')) return 'local';
	if (!name.includes('.')) return 'not a public name';
	return null;
}

export interface XrpcAnswer {
	ok: boolean;
	status: number;
	/** The parsed body when it is a JSON object, else `{}`. */
	data: Record<string, unknown>;
	/** The protocol's error name on a failure, when the body had one. */
	error: string | null;
	headers: Headers;
}

function parsed(text: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(text);
		return value && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** The body, read no further than `limit` bytes: past them the rest is never read and `too-large`
 *  is thrown, as it is at once for a declared length over it. */
export async function readBytes(res: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
	const tooLarge = () =>
		new GroupsError('too-large', `the answer is over ${limit} bytes`, { status: res.status });
	if (Number(res.headers.get('content-length')) > limit) {
		await res.body?.cancel().catch(() => {});
		throw tooLarge();
	}
	if (!res.body) return new Uint8Array();
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let read = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			read += value.byteLength;
			if (read > limit) {
				await reader.cancel().catch(() => {});
				throw tooLarge();
			}
			chunks.push(value);
		}
	} catch (e) {
		if (e instanceof GroupsError) throw e;
		throw new GroupsError('unavailable', 'the answer could not be read', { cause: e });
	}
	const bytes = new Uint8Array(read);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes;
}

/** An XRPC answer, its body read up to `limit` bytes. A body that is not a JSON object reads as
 *  empty. */
export async function readAnswer(
	res: Response,
	limit: number,
	requireObject = false
): Promise<XrpcAnswer> {
	const data = parsed(new TextDecoder().decode(await readBytes(res, limit)));
	if (requireObject && res.ok && !data)
		throw new GroupsError('unavailable', 'expected a JSON object');
	return {
		ok: res.ok,
		status: res.status,
		data: data ?? {},
		error: !res.ok && typeof data?.error === 'string' ? data.error : null,
		headers: res.headers
	};
}

export class Transport {
	readonly timeoutMs: number;
	readonly maxAnswerBytes: number;
	readonly #fetch: FetchLike;
	readonly #allow?: (origin: URL, purpose: OriginPurpose) => boolean;
	readonly #trusted: Set<string>;

	constructor(options: TransportOptions = {}) {
		// The runtime's fetch is called bare: workerd throws "Illegal invocation" when it runs as a
		// method of another object.
		this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
		this.#allow = options.allowOrigin;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.maxAnswerBytes = options.maxAnswerBytes ?? DEFAULT_ANSWER_LIMIT_BYTES;
		this.#trusted = new Set();
		for (const origin of options.trustedOrigins ?? []) {
			try {
				this.#trusted.add(new URL(origin).origin);
			} catch {
				throw invalidInput(`trustedOrigins holds something that is not an address`);
			}
		}
	}

	/** Why `address` is not asked, or null. */
	refusal(
		address: string | URL | null | undefined,
		purpose: OriginPurpose = 'group-host'
	): string | null {
		if (!address) return 'no address';
		let url: URL;
		try {
			url = new URL(address);
		} catch {
			return 'not an address';
		}
		if (url.username || url.password) return 'an address with credentials';
		if (!/^https?:$/.test(url.protocol)) return 'not http or https';
		if (!this.#trusted.has(url.origin)) {
			const refusal = originRefusal(url);
			if (refusal) return refusal;
		}
		if (this.#allow && !this.#allow(new URL(url.origin), purpose)) return 'not allowed here';
		return null;
	}

	/** The origin of `address` when it may be asked, else null. Checked before any request, since a
	 *  network's own check of an address is no firewall. */
	allowedOrigin(
		address: string | URL | null | undefined,
		purpose: OriginPurpose = 'group-host'
	): string | null {
		return this.refusal(address, purpose) === null ? new URL(address!).origin : null;
	}

	isTrusted(origin: string): boolean {
		return this.#trusted.has(origin);
	}

	/** Sends to an allowed origin only, following no redirect, within the time limit. Throws
	 *  `not-a-group-host` for an origin that is not asked, `unavailable` when nothing answers.
	 *  `configured` skips the origin rules, for a service the caller named itself. */
	async send(
		url: URL,
		init: RequestInit = {},
		{
			configured = false,
			purpose = 'group-host'
		}: { configured?: boolean; purpose?: OriginPurpose } = {}
	): Promise<Response> {
		// A service the caller configured (the PLC directory, a DNS resolver) is taken as named.
		const refusal = configured ? null : this.refusal(url, purpose);
		if (refusal) {
			throw new GroupsError('not-a-group-host', `not asked: ${refusal}`, { source: 'local' });
		}
		let res: Response;
		try {
			res = await this.#fetch(url, {
				...init,
				redirect: 'manual',
				signal: AbortSignal.timeout(this.timeoutMs)
			});
		} catch (e) {
			throw new GroupsError('unavailable', 'the server did not answer', { cause: e });
		}
		// A redirect is never followed: what was sent carries a token or a signature for this server.
		if (res.status >= 300 && res.status < 400) {
			await res.body?.cancel().catch(() => {});
			throw new GroupsError('unavailable', 'the server answered with a redirect', {
				status: res.status
			});
		}
		return res;
	}

	/** One XRPC call to `origin`, its answer read up to the limit. */
	async xrpc(
		origin: string,
		nsid: string,
		request: { query?: Record<string, string>; body?: unknown; headers?: Record<string, string> },
		purpose: OriginPurpose = 'group-host'
	): Promise<XrpcAnswer> {
		const url = new URL(`/xrpc/${nsid}`, origin);
		if (request.query) url.search = new URLSearchParams(request.query).toString();
		const res =
			request.body === undefined
				? await this.send(url, { method: 'GET', headers: request.headers }, { purpose })
				: await this.send(
						url,
						{
							method: 'POST',
							headers: { ...request.headers, 'content-type': 'application/json' },
							body: JSON.stringify(request.body)
						},
						{ purpose }
					);
		return readAnswer(res, this.maxAnswerBytes);
	}
}

/** A small map that forgets: entries expire, and the one set longest ago goes first past `max`. */
export class BoundedCache<T> {
	readonly #entries = new Map<string, { until: number; value: T }>();
	readonly #max: number;

	constructor(max: number) {
		this.#max = max;
	}

	get(key: string): T | undefined {
		const kept = this.#entries.get(key);
		if (!kept) return undefined;
		if (kept.until > Date.now()) return kept.value;
		this.#entries.delete(key);
		return undefined;
	}

	set(key: string, value: T, ttlMs: number): void {
		if (ttlMs <= 0) return;
		this.#entries.delete(key);
		this.#entries.set(key, { until: Date.now() + ttlMs, value });
		while (this.#entries.size > this.#max) this.#entries.delete(this.#entries.keys().next().value!);
	}

	delete(key: string): void {
		this.#entries.delete(key);
	}

	/** Forgets every entry whose key passes `test`. */
	deleteWhere(test: (key: string) => boolean): void {
		for (const key of [...this.#entries.keys()]) if (test(key)) this.#entries.delete(key);
	}

	clear(): void {
		this.#entries.clear();
	}

	get size(): number {
		return this.#entries.size;
	}
}
