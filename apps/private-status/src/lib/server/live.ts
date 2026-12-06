// The same circle read live from its members' servers, the way an app without an index reads
// it: a fresh credential from the owner's server, the list of writers, then one verified
// record from each writer's own server. Used only to show the difference in time. The page
// never falls back to it.
import {
	authorizeSpaceSync,
	getVerifiedSpaceRecord,
	listWriters,
	SpaceIdentityResolver
} from '@atmo-dev/contrail-spaces-alpha';
import {
	getDelegationToken,
	type AuthenticatedPdsSession
} from '@atmo-dev/contrail-spaces-alpha/consumer';
import { STATUS, STATUS_RKEY } from '../status/ids.js';
import { local, networkFetch } from './config.js';

export interface LiveRead {
	ms: number;
	requests: number;
	statuses: Record<string, string>;
}

export async function readLive(session: AuthenticatedPdsSession, space: string): Promise<LiveRead> {
	const started = performance.now();
	let requests = 0;
	const counted: typeof globalThis.fetch = (input, init) => {
		requests++;
		return networkFetch(input, init);
	};
	const identities = new SpaceIdentityResolver({
		fetch: counted,
		...(local ? { plcUrl: local.plc } : {})
	});
	const owner = space.split('/')[1];
	const ownerHost = await identities.resolvePds(owner);
	requests++; // the delegation token, asked of the reader's own server
	const transport = await authorizeSpaceSync({
		authorityPds: ownerHost,
		spaceUri: space,
		delegationToken: await getDelegationToken(session, space),
		fetch: counted
	});
	const writers = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await listWriters(transport, ownerHost, { space, limit: 100, cursor });
		for (const entry of page.repos) {
			if (entry.$type === 'com.atproto.space.defs#repoWrite') writers.add(entry.repo);
			else writers.delete(entry.repo);
		}
		cursor = page.repos.length ? page.cursor : undefined;
	} while (cursor);
	const statuses: Record<string, string> = {};
	await Promise.all(
		[...writers].map(async (repo) => {
			const [host, kemDidKey] = await Promise.all([
				identities.resolvePds(repo),
				identities.resolveKemKey(repo)
			]);
			const record = await getVerifiedSpaceRecord(
				transport,
				host,
				{ space, repo, collection: STATUS, rkey: STATUS_RKEY },
				{ kemDidKey }
			);
			const status = (record?.value as { status?: unknown } | undefined)?.status;
			if (typeof status === 'string') statuses[repo] = status;
		})
	);
	return { ms: Math.round(performance.now() - started), requests, statuses };
}
