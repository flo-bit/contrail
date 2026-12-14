import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createGroups, type Groups } from '../../src/client/index.js';
import { GroupsError } from '../../src/client/errors.js';
import {
	claimedHandle,
	createIdentityResolver,
	kemKey,
	pdsOrigin,
	serviceOrigin
} from '../../src/client/identity.js';
import { Transport } from '../../src/client/transport.js';
import {
	ALICE,
	FakeNetwork,
	GROUP,
	HOST,
	HOST_DID,
	json,
	PLC,
	xrpcError
} from './fixtures/network.js';

const kind = async (promise: Promise<unknown>) =>
	promise.then(
		() => 'resolved',
		(e: unknown) => (e instanceof GroupsError ? e.kind : `other: ${String(e)}`)
	);

let network: FakeNetwork;
let groups: Groups;
const DESCRIBE = 'com.atproto.server.describeServer';

beforeEach(async () => {
	network = await FakeNetwork.create();
	groups = createGroups({ fetch: network.fetch, plcUrl: PLC, dohUrl: null });
});

describe('checking a group host', () => {
	it('takes a host whose own did:web document names an #atgrp service there', async () => {
		expect(await groups.hostInfo(HOST)).toEqual({ origin: HOST, did: HOST_DID });
		expect(await groups.checkHost(HOST)).toBe('host');
	});

	it('takes a host under another DID whose document names the service at that origin', async () => {
		network.addHost('https://gh.example', 'did:plc:hostdid');
		expect(await groups.hostInfo('https://gh.example')).toEqual({
			origin: 'https://gh.example',
			did: 'did:plc:hostdid'
		});
	});

	it('refuses an ordinary PDS, which names its own DID and no #atgrp service', async () => {
		network.addHost('https://pds.example', 'did:web:pds.example', { atgrp: false });
		expect(await kind(groups.hostInfo('https://pds.example'))).toBe('not-a-group-host');
		expect(await groups.checkHost('https://pds.example')).toBe('not-a-host');
	});

	it("never trusts a host that names another's DID", async () => {
		// evil.example says it is groups.example, whose document names its service elsewhere.
		network.routes.set(`https://evil.example ${DESCRIBE}`, () => json({ did: HOST_DID }));
		expect(await kind(groups.hostInfo('https://evil.example'))).toBe('not-a-group-host');
		network.routes.set(`https://evil2.example ${DESCRIBE}`, () => json({ did: ALICE }));
		expect(await kind(groups.hostInfo('https://evil2.example'))).toBe('not-a-group-host');
		network.routes.set(`https://evil3.example ${DESCRIBE}`, () => json({ did: 'nonsense' }));
		expect(await kind(groups.hostInfo('https://evil3.example'))).toBe('not-a-group-host');
	});

	it('asks nothing of an origin it does not take', async () => {
		for (const origin of [
			'http://groups.example',
			'https://10.0.0.1',
			'https://localhost',
			'https://groups.example:8443'
		]) {
			expect(await kind(groups.hostInfo(origin)), origin).toBe('not-a-group-host');
		}
		expect(network.requests).toEqual([]);
	});

	it('asks the app whether an origin may be contacted at all', async () => {
		const blocked = createGroups({
			fetch: network.fetch,
			plcUrl: PLC,
			dohUrl: null,
			allowOrigin: (origin) => origin.hostname !== 'groups.example'
		});
		expect(await kind(blocked.hostInfo(HOST))).toBe('not-a-group-host');
		expect(blocked.allowedOrigin(HOST)).toBeNull();
		expect(network.requests).toEqual([]);
	});

	it('takes a trusted origin as named: a local host over http', async () => {
		const origin = 'http://localhost:2600';
		network.routes.set(`${origin} ${DESCRIBE}`, () => json({ did: 'did:web:localhost%3A2600' }));
		const local = createGroups({
			fetch: network.fetch,
			plcUrl: PLC,
			dohUrl: null,
			trustedOrigins: [origin]
		});
		expect(await local.hostInfo(origin)).toEqual({ origin, did: 'did:web:localhost%3A2600' });
	});

	it('keeps a checked host, and shares one check between callers', async () => {
		const [a, b] = await Promise.all([groups.hostInfo(HOST), groups.hostInfo(HOST)]);
		expect(a).toEqual(b);
		await groups.hostInfo(HOST);
		expect(network.count(DESCRIBE)).toBe(1);
		groups.clearCaches();
		await groups.hostInfo(HOST);
		expect(network.count(DESCRIBE)).toBe(2);
	});

	it('keeps a failure for a minute, so a host that is down costs one wait', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			let down = true;
			network.routes.set(`${HOST} ${DESCRIBE}`, () =>
				down ? xrpcError(503, 'ServiceUnavailable') : json({ did: HOST_DID })
			);
			expect(await kind(groups.hostInfo(HOST))).toBe('unavailable');
			expect(await groups.checkHost(HOST)).toBe('unknown');
			expect(network.count(DESCRIBE)).toBe(1);
			down = false;
			vi.advanceTimersByTime(61_000);
			expect((await groups.hostInfo(HOST)).did).toBe(HOST_DID);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps nothing when the caller turns the caches off', async () => {
		const uncached = createGroups({
			fetch: network.fetch,
			plcUrl: PLC,
			dohUrl: null,
			hostCacheTtlMs: 0,
			hostFailureTtlMs: 0,
			cacheTtlMs: 0
		});
		await uncached.hostInfo(HOST);
		await uncached.hostInfo(HOST);
		expect(network.count(DESCRIBE)).toBe(2);
	});

	it('refuses an answer too large to be a description', async () => {
		network.routes.set(`${HOST} ${DESCRIBE}`, () =>
			json({ did: HOST_DID, pad: 'x'.repeat(1_100_000) })
		);
		expect(await kind(groups.hostInfo(HOST))).toBe('too-large');
	});
});

describe('finding a group', () => {
	it('resolves a DID or a handle to the group, its host and its verified handle', async () => {
		const expected = { did: GROUP, handle: 'riders.groups.example', origin: HOST };
		expect(await groups.resolveGroup(GROUP)).toEqual(expected);
		expect(await groups.resolveGroup('riders.groups.example')).toEqual(expected);
		expect(await groups.resolveGroup('@Riders.Groups.Example')).toEqual(expected);
	});

	it('shows no handle that does not point back at the DID', async () => {
		network.handles.set('riders.groups.example', ALICE);
		expect((await groups.resolveGroup(GROUP))?.handle).toBeNull();
		// And a handle that names a DID whose document claims another handle is not that DID's.
		network.handles.set('fake.example', GROUP);
		expect((await groups.resolveGroup('fake.example'))?.handle).toBeNull();
	});

	it('finds nothing for an unknown account, or one at a host that is not asked', async () => {
		expect(await groups.resolveGroup('did:plc:nobody')).toBeNull();
		expect(await groups.resolveGroup('nobody.example')).toBeNull();
		expect(await groups.resolveGroup('not a handle')).toBeNull();
		network.addAccount('did:plc:local', 'http://localhost:2583');
		expect(await groups.resolveGroup('did:plc:local')).toBeNull();
	});
});

describe('the built-in identity resolver', () => {
	it('reads did:plc from the directory and did:web from its own host, within the limits', async () => {
		const transport = new Transport({ fetch: network.fetch });
		const identity = createIdentityResolver(transport, { plcUrl: PLC, dohUrl: null });
		expect((await identity.resolveDid(GROUP)).id).toBe(GROUP);
		expect((await identity.resolveDid(HOST_DID)).id).toBe(HOST_DID);
		await identity.resolveDid(GROUP);
		expect(network.requests.filter((r) => r.includes(PLC))).toHaveLength(1);
		await identity.resolveDid(GROUP, { fresh: true });
		expect(network.requests.filter((r) => r.includes(PLC))).toHaveLength(2);
		expect(await kind(identity.resolveDid('did:web:example.com:path'))).toBe('unavailable');
		expect(await kind(identity.resolveDid('did:key:z6Mk'))).toBe('unavailable');
		expect(await kind(identity.resolveDid('did:web:10.0.0.1'))).toBe('not-a-group-host');
	});

	it('refuses a document that is for another DID', async () => {
		network.documents.set('did:plc:liar', { id: GROUP });
		const identity = createIdentityResolver(new Transport({ fetch: network.fetch }), {
			plcUrl: PLC,
			dohUrl: null
		});
		expect(await kind(identity.resolveDid('did:plc:liar'))).toBe('unavailable');
	});

	it('falls back to a DNS-over-HTTPS TXT lookup for a handle, when one is set', async () => {
		const fetch = vi.fn(async (input: string | URL) => {
			const url = new URL(input);
			if (url.hostname === 'doh.example') {
				expect(url.searchParams.get('name')).toBe('_atproto.dns.example');
				return json({ Answer: [{ data: '"did=did:plc:fromdns"' }] });
			}
			return new Response('no', { status: 404 });
		});
		const identity = createIdentityResolver(new Transport({ fetch }), {
			dohUrl: 'https://doh.example/dns-query'
		});
		expect(await identity.resolveHandle('dns.example')).toBe('did:plc:fromdns');
	});

	it('reads what a document names', () => {
		const document = {
			id: GROUP,
			alsoKnownAs: ['https://x.example', 'at://Riders.Example'],
			verificationMethod: [
				{
					id: `${GROUP}#atproto_kem`,
					publicKeyMultibase: 'zDnaeiPK4mnqKdJ5rMEEzGDcdeSmJJtPhuH8eSwzFtgc2bdDX'
				}
			],
			service: [
				{ id: '#atproto_pds', serviceEndpoint: 'https://groups.example/' },
				{ id: `${GROUP}#atgrp`, serviceEndpoint: 'https://groups.example' },
				{ id: '#bad', serviceEndpoint: { uri: 'x' } }
			]
		};
		expect(pdsOrigin(document)).toBe('https://groups.example');
		expect(serviceOrigin(document, '#atgrp')).toBe('https://groups.example');
		expect(serviceOrigin(document, '#bad')).toBeNull();
		expect(serviceOrigin(document, '#none')).toBeNull();
		expect(claimedHandle(document)).toBe('riders.example');
		expect(kemKey(document)).toBe('did:key:zDnaeiPK4mnqKdJ5rMEEzGDcdeSmJJtPhuH8eSwzFtgc2bdDX');
		expect(kemKey({ id: GROUP })).toBeNull();
	});
});
