// The run's network, as the suite reaches it: every name under the network's domain resolves to
// 127.0.0.1 (public DNS for local.snowglobe.at), where its proxy listens on the run's own port.
// Requests keep the real https names; only the port they are sent to changes. TLS is checked
// against the run's own certificate authority (NODE_EXTRA_CA_CERTS, set by `snowglobe run`).
import { webcrypto } from 'node:crypto';
import { MemoryStore, OAuthClient } from '@atcute/oauth-node-client';

function required(name) {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set: run through run.mjs`);
	return value;
}

export const domain = required('GROUPS_DOMAIN');
export const plcUrl = required('GROUPS_PLC_URL');
export const pdsUrl = required('GROUPS_PDS_URL');
export const hostUrl = required('GROUPS_HOST_URL');
const port = required('GROUPS_HTTPS_PORT');
if (!/^[a-z][a-z0-9]{0,30}\.local\.snowglobe\.at$/.test(domain))
	throw new Error('not a local network');

export const account = (name) => ({
	handle: required(`${name}_HANDLE`),
	did: required(`${name}_DID`),
	password: required(`${name}_PASSWORD`)
});

/** `fetch`, with requests to the network's names sent to the port it is published on. Nothing
 *  outside the network's domain is reachable through it. */
export const routed = async (input, init) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	if (!url.hostname.endsWith(`.${domain}`)) throw new Error(`outside the network: ${url.hostname}`);
	if (!url.port) url.port = port;
	const response = await fetch(new Request(url, request));
	// Callers compare response URLs with the network's real origins.
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers
	});
};

async function xrpc(origin, nsid, { body, query, headers = {} } = {}) {
	const url = new URL(`/xrpc/${nsid}`, origin);
	if (query) url.search = new URLSearchParams(query).toString();
	const res = await routed(url, {
		method: body === undefined ? 'GET' : 'POST',
		headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const text = await res.text();
	let data = {};
	try {
		data = JSON.parse(text);
	} catch {
		// Not JSON.
	}
	if (!res.ok) throw new Error(`${nsid} failed: ${res.status} ${data.error ?? ''}`);
	return data;
}

/** A person signed in to their own PDS with their account's password: a session with the
 *  account's full access, which is what `PersonSession.handle` sends requests on. (A scoped OAuth
 *  sign-in needs the PDS's consent screen in a browser; see the README for what that leaves
 *  unverified.) */
export async function signIn({ handle, did, password }) {
	const created = await xrpc(pdsUrl, 'com.atproto.server.createSession', {
		body: { identifier: handle, password }
	});
	if (created.did !== did) throw new Error('signed in as another account');
	const authorization = `Bearer ${created.accessJwt}`;
	return {
		did,
		handle: (pathname, init = {}) =>
			routed(new URL(pathname, pdsUrl), {
				...init,
				headers: { ...init.headers, authorization }
			})
	};
}

/** Service auth from a person's PDS, for calls the suite makes to the host itself (starting a
 *  group, approving an app): never through the package. */
async function serviceAuth(person, audience, lxm) {
	const res = await person.handle(
		`/xrpc/com.atproto.server.getServiceAuth?${new URLSearchParams({ aud: audience, lxm })}`,
		{ method: 'GET' }
	);
	const { token } = await res.json();
	if (!res.ok || !token) throw new Error(`no service auth for ${lxm}: ${res.status}`);
	return { authorization: `Bearer ${token}` };
}

/** Starts a group at the host as `founder`, with the host's own method. */
export async function createGroup(founder, hostDid, input) {
	const nsid = 'org.atgrp.internal.createGroup';
	return xrpc(hostUrl, nsid, { body: input, headers: await serviceAuth(founder, hostDid, nsid) });
}

/** Signs an app in as the group: the real OAuth flow at the group host (PAR, DPoP, a code), as a
 *  loopback client. The one step a browser would do, a member approving the request in the
 *  host's console, is made with the host's own `approveAuthorization` as `member`. */
export async function signInAsGroup({ groupDid, member, hostDid, scope }) {
	const redirect = 'http://127.0.0.1/callback';
	const client = new OAuthClient({
		metadata: { redirect_uris: [redirect], scope },
		actorResolver: {
			// The group's host is the one this network runs; nothing else is looked up.
			resolve: async (actor) => {
				if (actor !== groupDid) throw new Error('only the group is resolved');
				return { did: groupDid, handle: 'handle.invalid', pds: hostUrl };
			}
		},
		stores: { sessions: new MemoryStore(), states: new MemoryStore() },
		fetch: routed
	});
	const { url } = await client.authorize({
		target: { type: 'account', identifier: groupDid },
		scope
	});
	const requestUri = url.searchParams.get('request_uri');
	if (!requestUri) throw new Error('the host gave no request to approve');
	const nsid = 'org.atgrp.internal.approveAuthorization';
	const approved = await xrpc(hostUrl, nsid, {
		body: { requestUri, group: groupDid },
		headers: await serviceAuth(member, hostDid, nsid)
	});
	const { session } = await client.callback(new URL(approved.redirectUrl).searchParams);
	const { scope: granted } = await session.getTokenInfo(false);
	return {
		did: session.did,
		scope: granted,
		handle: (pathname, init) => session.handle(pathname, init),
		signOut: () => session.signOut()
	};
}

/** A 1x1 PNG. */
export const PNG = Uint8Array.from(
	atob(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
	),
	(c) => c.charCodeAt(0)
);

export const random = () =>
	Buffer.from(webcrypto.getRandomValues(new Uint8Array(4))).toString('hex');
