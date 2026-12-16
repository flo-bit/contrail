import { describe, expect, it, vi } from 'vitest';
import { GroupsError } from '../../src/client/errors.js';
import { BoundedCache, readAnswer, readBytes, Transport } from '../../src/client/transport.js';

const kind = async (promise: Promise<unknown>) =>
	promise.then(
		() => 'resolved',
		(e: unknown) => (e instanceof GroupsError ? e.kind : `other: ${String(e)}`)
	);

describe('which servers are asked', () => {
	const transport = new Transport({ fetch: async () => new Response('{}') });

	it('takes a public https origin at its default port', () => {
		expect(transport.allowedOrigin('https://groups.example/xrpc/x')).toBe('https://groups.example');
		expect(transport.allowedOrigin('https://GROUPS.example')).toBe('https://groups.example');
	});

	it('refuses everything else before any request', () => {
		for (const address of [
			'http://groups.example',
			'https://groups.example:8443',
			'https://user:pass@groups.example',
			'https://127.0.0.1',
			'https://[::1]',
			'https://localhost',
			'https://app.localhost',
			'https://intranet',
			'ftp://groups.example',
			'not an address',
			'',
			null,
			undefined
		]) {
			expect(transport.allowedOrigin(address), String(address)).toBeNull();
		}
	});

	it('takes a trusted origin as named, and still asks the hook', () => {
		const seen: string[] = [];
		const local = new Transport({
			trustedOrigins: ['http://localhost:2600'],
			allowOrigin: (origin, purpose) => {
				seen.push(`${origin.origin} ${purpose}`);
				return origin.hostname !== 'blocked.example';
			}
		});
		expect(local.allowedOrigin('http://localhost:2600/x')).toBe('http://localhost:2600');
		expect(local.allowedOrigin('http://localhost:2601')).toBeNull();
		expect(local.allowedOrigin('https://blocked.example')).toBeNull();
		expect(local.allowedOrigin('https://pds.example', 'repo-host')).toBe('https://pds.example');
		expect(seen).toEqual([
			'http://localhost:2600 group-host',
			'https://blocked.example group-host',
			'https://pds.example repo-host'
		]);
	});

	it('sends nothing to an origin it refuses', async () => {
		const fetch = vi.fn(async () => new Response('{}'));
		const guarded = new Transport({ fetch });
		expect(await kind(guarded.send(new URL('http://10.0.0.1/xrpc/x')))).toBe('not-a-group-host');
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe('how a request is sent', () => {
	it('follows no redirect and has a time limit', async () => {
		const fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
			expect(init?.redirect).toBe('manual');
			expect(init?.signal).toBeInstanceOf(AbortSignal);
			return new Response(null, { status: 302, headers: { location: 'https://evil.example' } });
		});
		const transport = new Transport({ fetch });
		expect(await kind(transport.send(new URL('https://groups.example/xrpc/x')))).toBe(
			'unavailable'
		);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('gives up on a server that does not answer in time', async () => {
		const transport = new Transport({
			timeoutMs: 20,
			fetch: (_url, init) =>
				new Promise((_, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
				})
		});
		expect(await kind(transport.send(new URL('https://groups.example/xrpc/x')))).toBe(
			'unavailable'
		);
	});

	it('takes a network failure as unavailable', async () => {
		const transport = new Transport({
			fetch: async () => {
				throw new TypeError('fetch failed');
			}
		});
		expect(await kind(transport.xrpc('https://groups.example', 'x.y.z', {}))).toBe('unavailable');
	});

	it('writes a query or a JSON body', async () => {
		const seen: [string, RequestInit | undefined][] = [];
		const transport = new Transport({
			fetch: async (url, init) => {
				seen.push([String(url), init]);
				return Response.json({ ok: true });
			}
		});
		await transport.xrpc('https://groups.example', 'x.y.get', { query: { group: 'did:plc:g' } });
		await transport.xrpc('https://groups.example', 'x.y.do', { body: { group: 'did:plc:g' } });
		expect(seen[0][0]).toBe('https://groups.example/xrpc/x.y.get?group=did%3Aplc%3Ag');
		expect(seen[0][1]?.method).toBe('GET');
		expect(seen[1][1]?.method).toBe('POST');
		expect(seen[1][1]?.body).toBe('{"group":"did:plc:g"}');
	});
});

describe('how much of an answer is read', () => {
	it('refuses a declared length over the limit without reading', async () => {
		const res = new Response('x'.repeat(50), { headers: { 'content-length': '50' } });
		expect(await kind(readBytes(res, 10))).toBe('too-large');
	});

	it('stops reading a body that runs past the limit', async () => {
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(new Uint8Array(1000));
			}
		});
		expect(await kind(readBytes(new Response(body), 2500))).toBe('too-large');
		expect(pulled).toBeLessThan(6);
	});

	it('reads an answer that fits, and its error name on a failure', async () => {
		const ok = await readAnswer(Response.json({ a: 1 }), 1000);
		expect([ok.ok, ok.data, ok.error]).toEqual([true, { a: 1 }, null]);
		const failed = await readAnswer(
			Response.json({ error: 'JoinClosed', message: 'private words' }, { status: 400 }),
			1000
		);
		expect([failed.ok, failed.status, failed.error]).toEqual([false, 400, 'JoinClosed']);
	});

	it('reads a body that is not a JSON object as empty', async () => {
		for (const body of ['<html>', '[1,2]', '"text"', '']) {
			const answer = await readAnswer(new Response(body, { status: 502 }), 1000);
			expect([answer.data, answer.error]).toEqual([{}, null]);
		}
	});
});

describe('BoundedCache', () => {
	it('forgets by age and by count', () => {
		vi.useFakeTimers();
		try {
			const cache = new BoundedCache<number>(2);
			cache.set('a', 1, 1000);
			cache.set('b', 2, 1000);
			cache.set('c', 3, 1000);
			expect([cache.get('a'), cache.get('b'), cache.get('c')]).toEqual([undefined, 2, 3]);
			vi.advanceTimersByTime(1001);
			expect(cache.get('b')).toBeUndefined();
			cache.set('d', 4, 0);
			expect(cache.get('d')).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});
});
