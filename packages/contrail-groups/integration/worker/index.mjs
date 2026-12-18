// The application under test: Contrail Spaces with the groups index, as a Worker. It holds no
// sessions of its own: delegation tokens come from the suite's own server (MINT_URL), which
// stands in for an application's session store. Every request this Worker makes to anything
// is written down, so the suite can ask what a page cost.
//
// A test fixture, never a deployable app: `/sql` runs whatever it is given.
import { createSpacesWorker } from '../../../contrail-spaces/dist/worker.js';
import { createGroupsIndex, takenDown, withoutTakenDown } from '../../dist/index.js';

const CALENDAR = 'community.lexicon.calendar.collection';
const EVENT = 'community.lexicon.calendar.event';
const eventLexicon = {
	lexicon: 1,
	id: EVENT,
	defs: {
		main: {
			type: 'record',
			key: 'tid',
			record: {
				type: 'object',
				required: ['name', 'createdAt'],
				properties: {
					name: { type: 'string' },
					startsAt: { type: 'string', format: 'datetime' },
					createdAt: { type: 'string', format: 'datetime' }
				}
			}
		}
	}
};

/** Every request made since the last `/outbound`: host and method name. */
const outbound = [];
const real = globalThis.fetch.bind(globalThis);
const counted = (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	outbound.push(`${url.hostname.split('.')[0]} ${url.pathname.split('/').at(-1)}`);
	return real(input, init);
};

let app;
let movedGroup;
function build(env) {
	const domain = env.GROUPS_DOMAIN;
	if (!/^[a-z][a-z0-9]{0,30}\.local\.snowglobe\.at$/.test(domain)) throw new Error('not local');
	// Names under the network's domain resolve to 127.0.0.1; requests follow it to its port.
	const routed = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (!url.hostname.endsWith(`.${domain}`)) {
			outbound.push(`blocked ${url.hostname}`);
			throw new Error(`outside the network: ${url.hostname}`);
		}
		if (!url.port) url.port = env.GROUPS_HTTPS_PORT;
		let response;
		try {
			response = await counted(new Request(url, request));
		} catch (error) {
			outbound.push(`failed ${url.host}: ${error?.message}`);
			throw error;
		}
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers
		});
	};
	const mint = async (did, space) => {
		const response = await counted(
			`${env.MINT_URL}/mint?${new URLSearchParams({ did, space })}`
		);
		if (response.status === 404) return null;
		if (!response.ok) throw new Error(`mint failed: ${response.status}`);
		return (await response.json()).token;
	};
	const number = (name) => (env[name] ? Number(env[name]) : undefined);
	const otherHost = `https://home.${domain}`;
	const groups = createGroupsIndex({
		hosts: [env.GROUPS_HOST_URL, otherHost],
		rosterMaxAgeMs: number('ROSTER_MAX_AGE_MS'),
		membersWarmMs: number('MEMBERS_WARM_MS'),
	});
	const spaces = createSpacesWorker(
		groups.extend({
			projection: {
				namespace: 'test.contrail.groups',
				profiles: [],
				constellation: false,
				collections: { event: { collection: EVENT, validate: true } },
				validation: { verifyCid: true, strict: true }
			},
			lexicons: [eventLexicon],
			spaceTypes: { [CALENDAR]: groups.contentType([EVENT]) },
			protocol: {
				plcUrl: env.GROUPS_PLC_URL,
				fetch: routed,
				hostFor: (did, resolved) => did === movedGroup ? otherHost : resolved
			},
			logger: { log() {}, warn: (line) => console.warn(line), error: (line) => console.error(line) }
		})
	);
	groups.attach(spaces);
	return { groups, spaces, mint };
}

const routes = {
	move: (_, { group }) => { movedGroup = group; },
	open: ({ groups, mint }, { userDid, space, delegate = true }) =>
		groups.open({
			userDid,
			space,
			...(userDid && delegate
				? {
						delegation: async (target) => {
							const token = await mint(userDid, target);
							if (!token) throw new Error('no session');
							return token;
						}
					}
				: {})
		}),
	standing: ({ groups }, input) => groups.standing(input),
	info: ({ groups }, input) => groups.info(input),
	roster: ({ groups }, input) => groups.roster(input),
	groups: ({ groups }, input) => groups.groups(input),
	changed: ({ groups }, input) => groups.changed(input),
	removed: ({ groups }, input) => groups.removed(input),
	access: ({ spaces }, input) => spaces.getAccess(input),
	/** A Space's records as a page shows them: read as `as`, takedowns left out. */
	async read({ groups, spaces }, { as, space, collection = EVENT }) {
		const { records } = await spaces.listSpaceRecords({ userDid: as, space, collection });
		const group = space.split('/')[1];
		let shown;
		if (as) {
			const found = await groups.read({ userDid: as, group, space, takedowns: true, lists: [{ collection }] });
			if (!found.read) throw Error(found.reason);
			shown = found.lists[0].records;
		} else {
			const labels = async (reader) => {
				const page = await reader.listRecords({ collection: 'com.atproto.label.record', did: group });
				if (page.cursor) throw Error('Fixture label limit');
				return page.records;
			};
			const accounts = await spaces.readSpace({ userDid: group, space: `at:space/${group}/org.atgrp.members/self` }, labels);
			shown = await spaces.readSpace({ space }, async (reader) => withoutTakenDown(
				(await reader.listRecords({ collection })).records, takenDown(group, await labels(reader), accounts)
			));
		}
		return { all: records.length, uris: shown.map((record) => record.uri).sort() };
	},
	/** A full sync pass now, as the group: an explicit maintenance request. */
	async sync({ spaces }, { space }) {
		const group = space.split('/')[1];
		try {
			await spaces.syncSpace({ userDid: group, space, wait: true });
			return { synced: true };
		} catch (error) {
			return { synced: false, code: error.code };
		}
	}
};

export default {
	async fetch(request, env, ctx) {
		const { pathname } = new URL(request.url);
		const name = pathname.slice(1);
		try {
			if (name === 'outbound') return Response.json(outbound.splice(0));
			app ??= build(env);
			const input = request.method === 'POST' ? await request.json() : {};
			if (name === 'sql') {
				const statement = env.DB.prepare(input.sql).bind(...(input.params ?? []));
				return Response.json((await statement.all()).results);
			}
			if (!routes[name]) return new Response('not found', { status: 404 });
			const pending = [];
			const runtime = {
				groups: app.groups.integrated(env, {
					waitUntil: (work) => void pending.push(work),
					passThroughOnException() {}
				}),
				spaces: app.spaces.integrated(env, ctx),
				mint: app.mint
			};
			const start = outbound.length;
			const result = await routes[name](runtime, input);
			const answered = outbound.length;
			// Background work finishes before the reply, so the suite sees all a page caused:
			// what it made before it had its answer, and what it left running behind it.
			await Promise.all(pending);
			return Response.json({
				result: result ?? null,
				foreground: outbound.slice(start, answered),
				background: outbound.slice(answered)
			});
		} catch (error) {
			return Response.json(
				{
					error: error?.code ?? error?.message ?? 'failed',
					outcome: error?.outcome,
					// A Spaces error keeps what went wrong on `cause` only.
					detail: String(error?.cause?.message ?? error?.message ?? '')
				},
				{ status: 500 }
			);
		}
	}
};
