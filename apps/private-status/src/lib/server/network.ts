import { XrpcHandleResolver } from '@atcute/identity-resolver';
import { createAtprotoNetwork, type AtprotoNetwork } from '@svelte-atproto/oauth/network';

export interface LocalNetwork {
	network: AtprotoNetwork;
	plc: string;
	hosts: string[];
}

/** A local Snowglobe network for development and tests: every lookup, sign-in and private
 *  read goes to it and nowhere else. Undefined on the public network. */
export function snowglobeNetwork(
	env: Record<string, string | undefined>,
	transport: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init)
): LocalNetwork | undefined {
	if (!env.STATUS_NETWORK) return undefined;
	if (env.STATUS_NETWORK !== 'snowglobe') throw new Error('Unknown network');
	const domain = env.STATUS_DOMAIN;
	if (!domain || !/^[a-z][a-z0-9]{0,30}\.local\.snowglobe\.at$/.test(domain))
		throw new Error('A local Snowglobe domain is required');
	const plc = `https://plc.${domain}`;
	const pdsUrls = (env.STATUS_PDS_URLS ?? '').split(',').filter(Boolean);
	const inDomain = (url: string) => {
		const { protocol, hostname, port, pathname } = new URL(url);
		return protocol === 'https:' && !port && pathname === '/' && hostname.endsWith(`.${domain}`);
	};
	if (env.STATUS_PLC_URL !== plc || !pdsUrls.length || !pdsUrls.every(inDomain))
		throw new Error('Snowglobe endpoints do not match the selected network');
	// Every name under the domain resolves to 127.0.0.1. When the network is not on port 443,
	// requests follow it to the port it is on.
	const port = env.SG_HTTPS_PORT && env.SG_HTTPS_PORT !== '443' ? env.SG_HTTPS_PORT : '';
	if (port && !/^\d{4,5}$/.test(port)) throw new Error('Invalid Snowglobe port');
	const routed: typeof globalThis.fetch = async (input, init) => {
		if (!port) return transport(input, init);
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.port || !url.hostname.endsWith(`.${domain}`)) return transport(request);
		url.port = port;
		const response = await transport(new Request(url, request));
		// Callers compare response URLs with the network's real origins.
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers
		});
	};
	// `name=host` pairs for handles that are not under a host's own name.
	const fixtures = new Map(
		(env.STATUS_HANDLES ?? '')
			.split(',')
			.filter(Boolean)
			.map((pair) => pair.split('=') as [string, string])
	);
	const byLength = [...pdsUrls].sort((a, b) => b.length - a.length);
	const network: AtprotoNetwork = createAtprotoNetwork({
		mode: 'isolated',
		namespace: `private-status:${domain}`,
		allowedOrigins: [plc, ...pdsUrls],
		plc,
		fetch: routed,
		handleResolver: {
			// Real handles, resolved by the server that hosts them; never by public DNS.
			async resolve(handle, options) {
				const serviceUrl =
					fixtures.get(handle) ??
					byLength.find((url) => handle.endsWith(`.${new URL(url).hostname}`));
				if (!serviceUrl || !pdsUrls.includes(serviceUrl))
					throw new Error('Handle is outside this network');
				return new XrpcHandleResolver({ serviceUrl, fetch: network.fetch }).resolve(
					handle,
					options
				);
			}
		},
		slingshot: false,
		ufo: false,
		constellation: false,
		appview: false,
		cdn: false
	});
	return { network, plc, hosts: pdsUrls.map((url) => new URL(url).hostname) };
}
