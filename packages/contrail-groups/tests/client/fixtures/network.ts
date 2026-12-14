// A small made-up network for the unit tests: a PLC directory, a group host and people's PDSes,
// all behind one `fetch`. Nothing here is the package's own code under test.
import { blobCid, recordCid } from '../../../src/client/space/cid.js';
import type { PersonSession } from '../../../src/client/person.js';
import type { AccountSession } from '../../../src/client/session.js';

type Json = Record<string, unknown>;

export const PLC = 'https://plc.test';
export const HOST = 'https://groups.example';
export const HOST_DID = 'did:web:groups.example';
export const GROUP = 'did:plc:group';
export const ALICE = 'did:plc:alice';
export const BOB = 'did:plc:bob';
export const ALICE_PDS = 'https://pds.alice.example';
export const BOB_PDS = 'https://pds.bob.example';

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});
export const xrpcError = (status: number, error: string, message = 'said') =>
	json({ error, message }, status);

export interface Call {
	origin: string;
	nsid: string;
	method: string;
	query: Record<string, string>;
	body: Json | null;
	headers: Headers;
}

type Handler = (call: Call, request: Request) => Response | Promise<Response>;

export class FakeNetwork {
	/** Every request made, in order: `GET https://host/path`. */
	readonly requests: string[] = [];
	readonly calls: Call[] = [];
	readonly documents = new Map<string, Json>();
	readonly handles = new Map<string, string>();
	/** `${origin} ${nsid}` → handler; set by tests to override or add. */
	readonly routes = new Map<string, Handler>();
	/** Space records by `${space}|${repo}|${collection}|${rkey}`. */
	readonly records = new Map<string, Json>();
	readonly blobs = new Map<string, Uint8Array>();
	/** Records in public repos by `${did}|${collection}|${rkey}`. */
	readonly publicRecords = new Map<string, Json>();

	static async create(): Promise<FakeNetwork> {
		const network = new FakeNetwork();
		network.addHost(HOST, HOST_DID);
		network.addAccount(GROUP, HOST, 'riders.groups.example');
		network.addAccount(ALICE, ALICE_PDS, 'alice.example');
		network.addAccount(BOB, BOB_PDS, 'bob.example');
		return network;
	}

	addHost(origin: string, did: string, { atgrp = true }: { atgrp?: boolean } = {}) {
		this.documents.set(did, {
			id: did,
			service: [
				{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: origin },
				...(atgrp ? [{ id: '#atgrp', type: 'AtgrpGroupHost', serviceEndpoint: origin }] : [])
			]
		});
		this.routes.set(`${origin} com.atproto.server.describeServer`, () => json({ did }));
	}

	addAccount(did: string, pds: string, handle?: string) {
		this.documents.set(did, {
			id: did,
			...(handle ? { alsoKnownAs: [`at://${handle}`] } : {}),
			service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }]
		});
		if (handle) this.handles.set(handle, did);
	}

	put(space: string, repo: string, collection: string, rkey: string, value: Json) {
		this.records.set(`${space}|${repo}|${collection}|${rkey}`, { $type: collection, ...value });
	}

	remove(space: string, repo: string, collection: string, rkey: string) {
		this.records.delete(`${space}|${repo}|${collection}|${rkey}`);
	}


	count(nsid: string): number {
		return this.calls.filter((call) => call.nsid === nsid).length;
	}

	last(nsid: string): Call {
		const call = this.calls.findLast((c) => c.nsid === nsid);
		if (!call) throw new Error(`no call to ${nsid}`);
		return call;
	}

	/** The `fetch` the package is given. */
	fetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		this.requests.push(`${request.method} ${url.origin}${url.pathname}`);
		if (init.redirect !== 'manual') throw new Error('a request that would follow redirects');
		if (!init.signal) throw new Error('a request with no time limit');
		if (url.origin === PLC) {
			const document = this.documents.get(decodeURIComponent(url.pathname.slice(1)));
			return document ? json(document) : json({ message: 'not found' }, 404);
		}
		if (url.pathname === '/.well-known/did.json') {
			const document = this.documents.get(`did:web:${url.host.replace(':', '%3A')}`);
			return document ? json(document) : new Response('no', { status: 404 });
		}
		if (url.pathname === '/.well-known/atproto-did') {
			const did = this.handles.get(url.hostname);
			return did ? new Response(did) : new Response('no', { status: 404 });
		}
		if (!url.pathname.startsWith('/xrpc/')) return new Response('no', { status: 404 });
		const nsid = url.pathname.slice('/xrpc/'.length);
		const call: Call = {
			origin: url.origin,
			nsid,
			method: request.method,
			query: Object.fromEntries(url.searchParams),
			body:
				request.method === 'POST'
					? ((await request
							.clone()
							.json()
							.catch(() => null)) as Json)
					: null,
			headers: request.headers
		};
		this.calls.push(call);
		const route = this.routes.get(`${url.origin} ${nsid}`);
		if (route) return route(call, request);
		return xrpcError(501, 'MethodNotImplemented');
	};


	async addBlob(repo: string, bytes: Uint8Array): Promise<string> {
		const cid = await blobCid(bytes);
		this.blobs.set(`${repo}|${cid}`, bytes);
		return cid;
	}

	/** A person's session at their own PDS: it signs delegations and service auth for them, and
	 *  keeps their own records in spaces. Tests override single methods through `own`. */
	person(did: string, own: Record<string, Handler> = {}): PersonSession & { calls: Call[] } {
		const calls: Call[] = [];
		const session = this.session(did, calls, {
			'com.atproto.server.getServiceAuth': (call) =>
				json({
					token: serviceToken(
						did,
						call.query.aud,
						call.query.lxm,
						call.query.exp ? Number(call.query.exp) : undefined
					)
				}),
			...own
		});
		return { ...session, calls };
	}

	/** A session on an account's own server, which answers the space CRUD methods from the records
	 *  kept here. */
	session(did: string, calls: Call[] = [], own: Record<string, Handler> = {}): AccountSession {
		const handle = async (pathname: string, init: RequestInit) => {
			const url = new URL(pathname, 'https://own.server');
			const nsid = url.pathname.slice('/xrpc/'.length);
			const request = new Request(url, init);
			const call: Call = {
				origin: 'own',
				nsid,
				method: request.method,
				query: Object.fromEntries(url.searchParams),
				body:
					request.method === 'POST' && request.headers.get('content-type') === 'application/json'
						? ((await request
								.clone()
								.json()
								.catch(() => null)) as Json)
						: null,
				headers: request.headers
			};
			calls.push(call);
			if (own[nsid]) return own[nsid](call, request);
			return this.ownRecords(did, call, request);
		};
		return { did, handle };
	}

	private async ownRecords(did: string, call: Call, request: Request): Promise<Response> {
		const { nsid, query, body } = call;
		const key = (space: unknown, collection: unknown, rkey: unknown) =>
			`${String(space)}|${did}|${String(collection)}|${String(rkey)}`;
		switch (nsid) {
			case 'com.atproto.space.getRecord': {
				const value = this.records.get(key(query.space, query.collection, query.rkey));
				if (!value) return xrpcError(400, 'RecordNotFound');
				return json({
					uri: `${query.space}/${did}/${query.collection}/${query.rkey}`,
					cid: await recordCid(value),
					value
				});
			}
			case 'com.atproto.space.listRecords': {
				const prefix = `${query.space}|${did}|${query.collection}|`;
				const records = await Promise.all(
					[...this.records.entries()]
						.filter(([k]) => k.startsWith(prefix))
						.map(async ([k, value]) => ({
							collection: query.collection,
							rkey: k.split('|')[3],
							cid: await recordCid(value),
							value
						}))
				);
				return json({ records });
			}
			case 'com.atproto.space.createRecord':
			case 'com.atproto.space.putRecord': {
				if (body?.repo !== did) return xrpcError(403, 'Forbidden');
				const rkey = (body.rkey as string | undefined) ?? '3kkkkkkkkkkkk';
				const k = key(body.space, body.collection, rkey);
				if (nsid.endsWith('createRecord') && this.records.has(k)) {
					return xrpcError(400, 'RecordAlreadyExists');
				}
				this.put(String(body.space), did, String(body.collection), rkey, body.record as Json);
				return json({
					uri: `${String(body.space)}/${did}/${String(body.collection)}/${rkey}`,
					cid: await recordCid(body.record)
				});
			}
			case 'com.atproto.space.applyWrites': {
				for (const write of (body?.writes ?? []) as Json[]) {
					const k = key(body?.space, write.collection, write.rkey);
					if (write.$type === 'com.atproto.space.applyWrites#update') {
						if (!this.records.has(k)) return xrpcError(400, 'RecordNotFound');
						this.records.set(k, write.value as Json);
					}
				}
				return json({ results: [] });
			}
			case 'com.atproto.space.deleteRecord':
				this.records.delete(key(body?.space, body?.collection, body?.rkey));
				return json({});
			case 'com.atproto.repo.uploadBlob': {
				const bytes = new Uint8Array(await request.arrayBuffer());
				const cid = await this.addBlob(did, bytes);
				return json({
					blob: {
						$type: 'blob',
						ref: { $link: cid },
						mimeType: request.headers.get('content-type'),
						size: bytes.byteLength
					}
				});
			}
			case 'com.atproto.repo.putRecord': {
				if (body?.repo !== did) return xrpcError(403, 'Forbidden');
				const key = `${did}|${String(body.collection)}|${String(body.rkey)}`;
				if ('swapRecord' in body) {
					const current = this.publicRecords.get(key);
					if (body.swapRecord !== (current ? await recordCid(current) : null)) {
						return xrpcError(400, 'InvalidSwap');
					}
				}
				this.publicRecords.set(key, { ...(body.record as Json) });
				return json({
					uri: `at://${did}/${String(body.collection)}/${String(body.rkey)}`,
					cid: await recordCid(body.record)
				});
			}
			case 'com.atproto.repo.deleteRecord':
				this.publicRecords.delete(`${did}|${String(body?.collection)}|${String(body?.rkey)}`);
				return json({});
			default:
				return xrpcError(501, 'MethodNotImplemented');
		}
	}
}

/** The caller a service auth token names, when it is for this host and method; else a 401. */
const base64url = (text: string) =>
	btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

let minted = 0;

/** A service auth token as a person's server signs one, in shape: `exp` defaults to a minute from
 *  now, as `@atproto/pds` does, and every token has its own `jti`. Not signed. */
export function serviceToken(iss: string, aud: string, lxm: string, exp?: number): string {
	const claims = {
		iss,
		aud,
		lxm,
		exp: exp ?? Math.floor(Date.now() / 1000) + 60,
		iat: Math.floor(Date.now() / 1000),
		jti: String(++minted)
	};
	return `${base64url('{"alg":"ES256K","typ":"JWT"}')}.${base64url(JSON.stringify(claims))}.sig`;
}

/** Who a call's service auth says calls, checked as host 0.14.0's `service_caller` checks it (the
 *  signature aside): `exp` in the future, the host's audience, this method. No `jti` is kept. */
export function serviceCaller(call: Call, hostDid = HOST_DID): string | Response {
	const [scheme, token] = (call.headers.get('authorization') ?? '').split(' ');
	if (scheme !== 'Bearer') return xrpcError(401, 'MissingJwt');
	const payload = (token ?? '').split('.')[1];
	let claims: { iss?: string; aud?: string; lxm?: string; exp?: number };
	try {
		claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
	} catch {
		return xrpcError(401, 'BadJwt');
	}
	if (typeof claims.exp !== 'number') return xrpcError(401, 'BadJwt');
	if (claims.exp <= Date.now() / 1000) return xrpcError(401, 'JwtExpired');
	const { aud, lxm, iss } = claims;
	// The host's DID, or one of its services, as host 0.14.0 takes it (`for_host`).
	if (aud !== hostDid && !aud?.startsWith(`${hostDid}#`)) return xrpcError(401, 'BadJwtAudience');
	if (lxm !== call.nsid) return xrpcError(401, 'BadJwtLexiconMethod');
	return iss ?? '';
}
