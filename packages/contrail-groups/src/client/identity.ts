// DIDs and handles: the document a DID names, and the DID a handle names. An app that already has
// a resolver (for instance `@svelte-atproto/oauth/network`'s) passes its own; the one made here
// asks the PLC directory, a did:web's own host and a handle's own host through the transport, so
// each lookup has the same time and size limits as any other request.
import { GroupsError } from './errors.js';
import { isDid } from './ids.js';
import { isHandle } from './records.js';
import { BoundedCache, readAnswer, readBytes, type Transport } from './transport.js';

export interface DidDocument {
	id: string;
	alsoKnownAs?: string[];
	verificationMethod?: {
		id: string;
		type?: string;
		controller?: string;
		publicKeyMultibase?: string;
	}[];
	service?: { id: string; type?: string; serviceEndpoint?: unknown }[];
}

/** What this package needs of identity. Both throw when they cannot say. */
export interface IdentityResolver {
	/** The DID's document. `fresh` skips any cache, for a key that may have rotated. */
	resolveDid(did: string, options?: { fresh?: boolean }): Promise<DidDocument>;
	/** The DID a handle names. Not checked against the DID's document: callers do that. */
	resolveHandle(handle: string): Promise<string>;
}

export interface IdentityOptions {
	/** Default `https://plc.directory`. Taken as named: a local directory may be http. */
	plcUrl?: string;
	/** A DNS-over-HTTPS endpoint asked for a handle's `_atproto` TXT record when the handle's own
	 *  host does not name a DID. Default `https://cloudflare-dns.com/dns-query`; `null` asks none. */
	dohUrl?: string | null;
	/** How long a document or a handle's DID is kept, in ms. Default 10 minutes; 0 keeps nothing. */
	cacheTtlMs?: number;
}

const DOCUMENT_LIMIT_BYTES = 262_144;
const KEPT = 512;

function unavailable(message: string, cause?: unknown): GroupsError {
	return new GroupsError('unavailable', message, { source: 'local', cause });
}

/** The host a did:web is read at; null for one with a path, which atproto does not use. */
function didWebHost(did: string): string | null {
	const rest = did.slice('did:web:'.length);
	if (!rest || rest.includes(':')) return null;
	try {
		return decodeURIComponent(rest);
	} catch {
		return null;
	}
}

export interface CachingIdentityResolver extends IdentityResolver {
	clear(): void;
}

export function createIdentityResolver(
	transport: Transport,
	options: IdentityOptions = {}
): CachingIdentityResolver {
	const plcUrl = (options.plcUrl ?? 'https://plc.directory').replace(/\/+$/, '');
	const dohUrl =
		options.dohUrl === undefined ? 'https://cloudflare-dns.com/dns-query' : options.dohUrl;
	const ttl = options.cacheTtlMs ?? 10 * 60 * 1000;
	const documents = new BoundedCache<DidDocument>(KEPT);
	const handles = new BoundedCache<string>(KEPT);

	async function document(url: URL, did: string, configured: boolean): Promise<DidDocument> {
		const res = await transport.send(
			url,
			{ headers: { accept: 'application/json' } },
			{ configured, purpose: 'identity' }
		);
		const answer = await readAnswer(res, DOCUMENT_LIMIT_BYTES);
		if (!answer.ok) throw unavailable(`no document for the DID: ${answer.status}`);
		if (answer.data.id !== did) throw unavailable('the document is for another DID');
		return answer.data as unknown as DidDocument;
	}

	async function wellKnown(handle: string): Promise<string | null> {
		try {
			const res = await transport.send(
				new URL(`https://${handle}/.well-known/atproto-did`),
				{},
				{ purpose: 'identity' }
			);
			if (!res.ok) {
				await res.body?.cancel().catch(() => {});
				return null;
			}
			const did = new TextDecoder().decode(await readBytes(res, 4096)).trim();
			return isDid(did) ? did : null;
		} catch {
			return null;
		}
	}

	async function dns(handle: string): Promise<string | null> {
		if (!dohUrl) return null;
		try {
			const url = new URL(dohUrl);
			url.searchParams.set('name', `_atproto.${handle}`);
			url.searchParams.set('type', 'TXT');
			const res = await transport.send(
				url,
				{ headers: { accept: 'application/dns-json' } },
				{ configured: true }
			);
			const answer = await readAnswer(res, 65_536);
			const records = Array.isArray(answer.data.Answer) ? answer.data.Answer : [];
			const dids = new Set<string>();
			for (const record of records) {
				const data = (record as { data?: unknown } | null)?.data;
				if (typeof data !== 'string') continue;
				const text = data.replace(/^"|"$/g, '').replaceAll('" "', '');
				if (text.startsWith('did=') && isDid(text.slice(4))) dids.add(text.slice(4));
			}
			// Two records naming different DIDs name none.
			return dids.size === 1 ? [...dids][0] : null;
		} catch {
			return null;
		}
	}

	return {
		async resolveDid(did, { fresh = false } = {}) {
			if (!isDid(did)) throw unavailable('not a DID');
			const kept = fresh ? undefined : documents.get(did);
			if (kept) return kept;
			let found: DidDocument;
			if (did.startsWith('did:plc:')) {
				found = await document(new URL(`${plcUrl}/${encodeURIComponent(did)}`), did, true);
			} else if (did.startsWith('did:web:')) {
				const host = didWebHost(did);
				if (!host) throw unavailable('a did:web with a path is not read');
				found = await document(new URL(`https://${host}/.well-known/did.json`), did, false);
			} else {
				throw unavailable('only did:plc and did:web are read');
			}
			documents.set(did, found, ttl);
			return found;
		},
		async resolveHandle(handle) {
			const name = handle.replace(/^@/, '').toLowerCase();
			if (!isHandle(name)) throw unavailable('not a handle');
			const kept = handles.get(name);
			if (kept) return kept;
			const did = (await wellKnown(name)) ?? (await dns(name));
			if (!did) throw unavailable('the handle names no DID');
			handles.set(name, did, ttl);
			return did;
		},
		clear() {
			documents.clear();
			handles.clear();
		}
	};
}

function serviceOf(document: DidDocument, id: string) {
	return (document.service ?? []).find(
		(service) => service.id === id || service.id === `${document.id}${id}`
	);
}

/** The origin of the service `id` (`#atproto_pds`, `#atgrp`) a document names; null when it names
 *  none, or one that is no http(s) URL. */
export function serviceOrigin(document: DidDocument, id: string): string | null {
	const endpoint = serviceOf(document, id)?.serviceEndpoint;
	if (typeof endpoint !== 'string') return null;
	try {
		const url = new URL(endpoint);
		return /^https?:$/.test(url.protocol) ? url.origin : null;
	} catch {
		return null;
	}
}

/** The account's host: the origin of its `#atproto_pds` service. */
export function pdsOrigin(document: DidDocument): string | null {
	return serviceOrigin(document, '#atproto_pds');
}

/** The account's `#atproto_kem` key as a did:key, which checks the MACs on its space records. */
export function kemKey(document: DidDocument): string | null {
	const method = (document.verificationMethod ?? []).find(
		(m) => m.id === '#atproto_kem' || m.id === `${document.id}#atproto_kem`
	);
	const multibase = method?.publicKeyMultibase;
	return typeof multibase === 'string' && /^z[1-9A-HJ-NP-Za-km-z]{20,200}$/.test(multibase)
		? `did:key:${multibase}`
		: null;
}

/** The handle a document claims (its first `at://` name), lower case; null when it claims none.
 *  A claim only: `resolveHandle` must name this DID before it is shown. */
export function claimedHandle(document: DidDocument): string | null {
	for (const name of document.alsoKnownAs ?? []) {
		if (typeof name !== 'string' || !name.startsWith('at://')) continue;
		const handle = name.slice('at://'.length).toLowerCase();
		return isHandle(handle) ? handle : null;
	}
	return null;
}
