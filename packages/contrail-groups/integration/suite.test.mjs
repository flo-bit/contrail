// The groups index against a real group host and a real PDS. The index (Contrail Spaces with
// `@atmo-dev/contrail-groups`) runs as a Worker in workerd; this process is the people: it
// holds their sessions, writes to the group with the built client, and asks the host itself
// what it would answer, to compare with what the index computed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { authorizeSpaceSync } from '../../contrail-spaces/dist/index.js';
import {
	GROUP_MANAGE_ADMIN_SCOPE,
	GROUP_MEMBERS_READ_SCOPE,
	GROUP_META_READ_SCOPE,
	GROUP_SPACES_CREATE_DELETE_SCOPE,
	GROUP_SPACES_UPDATE_SCOPE,
	LABEL_COLLECTION,
	createGroups,
	groupSpaceReadScope,
	groupSpaceWriteScope,
	membersSpaceUri,
	metaSpaceUri
} from '@atmo-dev/groups';
import { createSpaceRepo } from '@atmo-dev/groups/space';
import { account, hostUrl, plcUrl, random, routed, signIn, signInAsGroup } from './network.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const CALENDAR = 'community.lexicon.calendar.collection';
const EVENT = 'community.lexicon.calendar.event';
const now = () => new Date().toISOString();
const freePort = () =>
	new Promise((done, fail) => {
		const probe = createNetServer();
		probe.once('error', fail);
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address();
			probe.close(() => done(port));
		});
	});

// ---- the application's session store, as the Worker reaches it ----

/** did -> session. A DID missing from `restorable` has no session the app can restore. */
const sessions = new Map();
const restorable = new Set();
const minted = [];
async function delegationOf(session, space) {
	const res = await session.handle(
		`/xrpc/com.atproto.space.getDelegationToken?${new URLSearchParams({ space })}`,
		{ method: 'GET' }
	);
	const body = await res.json().catch(() => ({}));
	if (!res.ok || !body.token)
		throw new Error(`no delegation token: ${res.status} ${body.error ?? ''}`);
	return body.token;
}
const mintServer = createServer(async (request, response) => {
	const url = new URL(request.url, 'http://127.0.0.1');
	const did = url.searchParams.get('did');
	const space = url.searchParams.get('space');
	const session = restorable.has(did) ? sessions.get(did) : undefined;
	minted.push(`${names.get(did) ?? did} ${space.split('/').slice(2).join('/')}${session ? '' : ' (none)'}`);
	if (!session) return void response.writeHead(404).end();
	try {
		const token = await delegationOf(session, space);
		response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token }));
	} catch (error) {
		minted.push(`  failed: ${error.message}`);
		response.writeHead(404).end();
	}
});
const names = new Map();

// ---- the Worker ----

const stateDir = process.env.GROUPS_STATE_DIR;
const encryptionKey = randomBytes(32).toString('base64');
let worker;
let workerUrl;
let workerLog = '';
async function startWorker() {
	const port = await freePort();
	const vars = {
		GROUPS_DOMAIN: process.env.GROUPS_DOMAIN,
		GROUPS_PLC_URL: plcUrl,
		GROUPS_HOST_URL: hostUrl,
		GROUPS_HTTPS_PORT: process.env.GROUPS_HTTPS_PORT,
		MINT_URL: `http://127.0.0.1:${mintServer.address().port}`,
		SPACES_CREDENTIAL_ENCRYPTION_KEY: encryptionKey
	};
	worker = spawn(
		resolve(root, '../node_modules/.bin/wrangler'),
		[
			...['dev', '--local', '--config', 'worker/wrangler.jsonc', '--ip', '127.0.0.1'],
			...['--port', String(port), '--inspector-port', String(await freePort())],
			...['--persist-to', stateDir, '--show-interactive-dev-session=false'],
			...Object.entries(vars).flatMap(([name, value]) => ['--var', `${name}:${value}`])
		],
		{
			cwd: root,
			env: { ...process.env, CI: 'true', NO_COLOR: '1', WRANGLER_SEND_METRICS: 'false' },
			stdio: ['ignore', 'pipe', 'pipe'],
			detached: true
		}
	);
	for (const stream of [worker.stdout, worker.stderr]) {
		stream.setEncoding('utf8');
		stream.on('data', (chunk) => (workerLog += chunk));
	}
	workerUrl = `http://127.0.0.1:${port}`;
	for (let attempt = 0; ; attempt++) {
		if (worker.exitCode !== null) throw new Error(`wrangler exited:\n${workerLog.slice(-3000)}`);
		try {
			if ((await fetch(`${workerUrl}/outbound`)).ok) return;
		} catch {
			// Not up yet.
		}
		if (attempt > 240) throw new Error(`the Worker did not start:\n${workerLog.slice(-3000)}`);
		await new Promise((done) => setTimeout(done, 250));
	}
}
async function stopWorker() {
	if (!worker || worker.exitCode !== null) return;
	const gone = new Promise((done) => worker.once('exit', done));
	try {
		process.kill(-worker.pid, 'SIGTERM');
	} catch {
		// Already gone.
	}
	await gone;
}
/** One call to the index. Its answer, and the requests it made for it: before it had the
 *  answer (`foreground`) and behind it (`background`), as `host method` lines. */
async function index(name, input = {}) {
	const response = await fetch(`${workerUrl}/${name}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(input)
	});
	const body = await response.json();
	if (!response.ok)
		throw Object.assign(new Error(`${name}: ${body.error} (${body.detail})`), {
			code: body.error,
			outcome: body.outcome
		});
	return body;
}
const sql = async (text, params = []) =>
	(
		await fetch(`${workerUrl}/sql`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ sql: text, params })
		})
	).json();
const outbound = async () => (await fetch(`${workerUrl}/outbound`)).json();
/** Requests that went to the group host or a PDS, not to the session store. */
const toNetwork = (calls) => calls.filter((call) => !call.startsWith('127 '));

// ---- the host's own answers ----

/** Whether the host itself lets `person` read `space`: it issues a credential for their own
 *  delegation, or refuses. Nothing of the index is involved. */
async function hostLetsRead(person, space) {
	try {
		await authorizeSpaceSync({
			authorityPds: hostUrl,
			spaceUri: space,
			delegationToken: await delegationOf(person, space),
			fetch: routed
		});
		return true;
	} catch (error) {
		if (error?.outcome === 'refused') return false;
		throw error;
	}
}
/** The records the host's own index shows `person` in `space`. */
async function hostLists(person, hostDid, group, space) {
	const nsid = 'org.atgrp.internal.listSpaceRecords';
	const auth = await person.handle(
		`/xrpc/com.atproto.server.getServiceAuth?${new URLSearchParams({ aud: `${hostDid}#atgrp`, lxm: nsid })}`,
		{ method: 'GET' }
	);
	const { token } = await auth.json();
	const url = new URL(`/xrpc/${nsid}`, hostUrl);
	url.search = new URLSearchParams({ group, space, collection: EVENT }).toString();
	const res = await routed(url, { headers: { authorization: `Bearer ${token}` } });
	if (!res.ok) throw new Error(`${nsid}: ${res.status} ${await res.text()}`);
	return (await res.json()).records.map((record) => record.uri).sort();
}

describe('a group read from the local index', { concurrency: false }, () => {
	const groups = createGroups({ fetch: routed, plcUrl, dohUrl: null, timeoutMs: 20_000 });
	const people = {};
	const clients = {};
	let host;
	let group; // DID
	let groupSession;
	let asGroup;
	let members, meta, forum, staff; // Space URIs
	let post; // bob's event in the forum
	const memberPolicy = {
		publicRead: false,
		unlisted: false,
		grants: [{ role: 'member', read: true, write: true, permissions: [] }]
	};

	before(async () => {
		for (const name of ['alice', 'bob', 'carol', 'dave', 'erin']) {
			const who = account(name.toUpperCase());
			people[name] = await signIn(who);
			clients[name] = groups.person(people[name]);
			sessions.set(who.did, people[name]);
			restorable.add(who.did);
			names.set(who.did, name);
		}
		await new Promise((done) => mintServer.listen(0, '127.0.0.1', done));
		await startWorker();
	});
	after(async () => {
		await stopWorker();
		// What the Worker logged, beside its database: for reading after a failure.
		await writeFile(resolve(stateDir, '..', 'worker.log'), workerLog);
		await new Promise((done) => mintServer.close(done));
		await groupSession?.signOut().catch(() => {});
	});

	const open = (name, space, extra = {}) =>
		index('open', { ...(name ? { userDid: people[name].did } : {}), space, ...extra });

	test('a group with an admin, a moderator, a member, someone to remove, and two Spaces', async () => {
		host = await groups.hostInfo(hostUrl);
		const made = await clients.alice.createGroup(host, {
			handle: `riders${random()}.${new URL(hostUrl).host}`,
			metaPublicRead: true,
			displayName: 'Riders',
			joinPolicy: 'approval'
		});
		group = made.did;
		names.set(group, 'group');
		members = membersSpaceUri(group);
		meta = metaSpaceUri(group);
		groupSession = await signInAsGroup({
			groupDid: group,
			member: people.alice,
			hostDid: host.did,
			scope: [
				'atproto',
				GROUP_META_READ_SCOPE,
				GROUP_MEMBERS_READ_SCOPE,
				GROUP_MANAGE_ADMIN_SCOPE,
				GROUP_SPACES_CREATE_DELETE_SCOPE,
				GROUP_SPACES_UPDATE_SCOPE,
				// Labels: in the members Space by the admin set, in a content Space by naming it.
				groupSpaceWriteScope(CALENDAR, [LABEL_COLLECTION]),
				groupSpaceReadScope(CALENDAR),
				groupSpaceReadScope(CALENDAR, 'staff')
			].join(' ')
		});
		sessions.set(group, groupSession);
		asGroup = groups.group(groupSession);
		for (const name of ['bob', 'carol', 'dave']) {
			assert.equal((await clients[name].requestJoin(group)).status, 'pending');
			await asGroup.admit(people[name].did);
		}
		await asGroup.createRole('moderator', {
			displayName: 'Moderator',
			permissions: ['include:org.atgrp.authModerate']
		});
		await asGroup.setMemberRoles(people.bob.did, ['moderator']);
		forum = await asGroup.createSpace(CALENDAR, memberPolicy);
		staff = await asGroup.createSpace(
			CALENDAR,
			{
				...memberPolicy,
				grants: ['moderator', 'admin'].map((role) => ({ ...memberPolicy.grants[0], role }))
			},
			{ key: 'staff' }
		);
		post = await createSpaceRepo(people.bob, { timeoutMs: 20_000 }).create(forum, EVENT, {
			name: 'Ride out',
			startsAt: '2027-01-01T10:00:00.000Z',
			createdAt: now()
		});
		await createSpaceRepo(people.alice, { timeoutMs: 20_000 }).create(staff, EVENT, {
			name: 'Staff only',
			createdAt: now()
		});
	});

	test('each member proves access to the exact Space before local reuse', async () => {
		// The first visit to anything of the group: the roster, with the visitor's own delegation.
		const first = await open('alice', members);
		assert.deepEqual(first.result, { read: true, as: people.alice.did, via: 'host' });
		assert.ok(toNetwork(first.foreground).includes('gh com.atproto.space.authorizeSpaceSync'));
		// The forum is not here yet: the host is asked for it once, by whoever comes first.
		assert.equal((await open('alice', forum)).result.via, 'host');
		assert.equal((await open('alice', meta)).result.via, 'host');
		assert.equal((await open('bob', staff)).result.via, 'host');
		// A different member cannot borrow Alice's acceptance.
		for (const name of ['carol', 'dave']) {
			const opened = await open(name, forum);
			assert.deepEqual(opened.result, { read: true, as: people[name].did, via: 'host' });
			assert.equal(
				opened.foreground.filter((call) => call === 'gh com.atproto.space.authorizeSpaceSync').length,
				2,
				'members and forum'
			);
			assert.deepEqual(minted.at(-2), `${name} org.atgrp.members/self`);
		}
		assert.equal((await open('alice', staff)).result.via, 'host');
		assert.equal((await open('bob', forum)).result.via, 'host');
		for (const name of ['bob', 'carol']) assert.equal((await open(name, meta)).result.read, true);
		// Someone who never joined proves nothing, with or without a session.
		assert.deepEqual((await open('erin', forum)).result, { read: false, reason: 'refused' });
		assert.deepEqual((await open(null, forum)).result, { read: false, reason: 'refused' });
		const read = await index('read', { as: people.carol.did, space: forum });
		assert.deepEqual(read.result.uris, [post.uri]);
	});

	test('standing and read access equal the host own answer, for all five', async () => {
		// A synced external removal beats the still-live forum lease, before
		// explicit local invalidation or expiry.
		await asGroup.removeMember(people.dave.did);
		await index('changed', { group });
		assert.equal((await sql('SELECT 1 FROM spaces_access_leases WHERE user_did = ? AND space_uri = ?', [people.dave.did, forum])).length, 1);
		assert.equal((await index('access', { userDid: people.dave.did, space: forum })).result.read, false);
		await index('removed', { userDid: people.dave.did, group });
		// Only the computed grant may answer below: no grant the host issued earlier is left.
		await sql('DELETE FROM spaces_access_leases');
		const table = [];
		for (const name of ['alice', 'bob', 'carol', 'dave', 'erin']) {
			const person = people[name];
			const theirs = (await clients[name].getGroupView(group)).viewer;
			const here = (await index('standing', { userDid: person.did, group })).result;
			assert.equal(here.fresh, true);
			assert.equal(here.member, theirs.member, `${name} member`);
			assert.deepEqual([...here.roles].sort(), [...theirs.roles].sort(), `${name} roles`);
			assert.deepEqual([...here.actions].sort(), [...theirs.actions].sort(), `${name} actions`);
			for (const [label, space] of [['members', members], ['meta', meta], ['forum', forum], ['staff', staff]]) {
				// What the roster alone says, before anything is asked of the host.
				const computed = (await index('access', { userDid: person.did, space })).result.read;
				const hosts = await hostLetsRead(person, space);
				const opened = await open(name, space);
				table.push({ who: name, space: label, host: hosts, computed, index: opened.result.read, via: opened.result.via ?? '' });
				assert.equal(opened.result.read, hosts, `${name} ${label}`);
				if (theirs.member) {
					// For a member the computed answer is the host's, and it costs no request.
					assert.equal(computed, hosts, `${name} ${label} computed`);
					if (hosts) {
						assert.equal(opened.result.via, 'roster', `${name} ${label}`);
						assert.deepEqual(toNetwork(opened.foreground), [], `${name} ${label}`);
					}
				} else {
					// Nobody else is ever given a computed grant.
					assert.equal(computed, false, `${name} ${label} computed`);
				}
				// A grant the host just issued must not answer for the next row.
				await sql('DELETE FROM spaces_access_leases');
			}
		}
		console.table(table);
		const dave = (await index('standing', { userDid: people.dave.did, group })).result;
		assert.deepEqual([dave.member, dave.roles], [false, []]);
		assert.deepEqual((await index('groups', { userDid: people.dave.did })).result, []);
		assert.ok((await index('groups', { userDid: people.carol.did })).result.includes(group));
		const roster = (await index('roster', { userDid: people.alice.did, group })).result;
		assert.deepEqual(
			roster.members.map((member) => member.did).sort(),
			[people.alice.did, people.bob.did, people.carol.did].sort()
		);
		assert.deepEqual(roster.spaces.map((entry) => entry.space).sort(), [forum, staff].sort());
		assert.equal((await index('info', { userDid: people.carol.did, group })).result.name, 'Riders');
	});

	test('a warm read in a fresh isolate asks nobody anything', async () => {
		await index('changed', { group });
		await index('changed', { group, space: forum });
		await stopWorker();
		await startWorker();
		assert.deepEqual(await outbound(), []);
		const opened = await open('carol', forum);
		assert.deepEqual(opened.result, { read: true, as: people.carol.did, via: 'roster' });
		const read = await index('read', { as: people.carol.did, space: forum });
		assert.deepEqual(read.result.uris, [post.uri]);
		const standing = await index('standing', { userDid: people.carol.did, group });
		assert.equal(standing.result.member, true);
		await index('info', { userDid: people.carol.did, group });
		for (const call of [opened, read, standing])
			assert.deepEqual([...call.foreground, ...call.background], []);
		// Not the host, not a PDS, not the directory, not the session store.
		assert.deepEqual(await outbound(), []);
	});

	test('a roster past the window is refreshed with the visitor own delegation first', async () => {
		await sql('UPDATE groups_spaces SET checked_at = 0 WHERE space_uri = ?', [members]);
		await sql('UPDATE spaces_watches SET last_reconciled_at = 1 WHERE space_uri = ?', [members]);
		await sql('UPDATE spaces_authority_sync SET synced_at = 1 WHERE space_uri = ?', [members]);
		minted.length = 0;
		const opened = await open('carol', forum);
		assert.deepEqual(opened.result, { read: true, as: people.carol.did, via: 'roster' });
		assert.deepEqual(minted, ['carol org.atgrp.members/self']);
		assert.ok(opened.foreground.includes('gh com.atproto.space.authorizeSpaceSync'));
		// And without a way to ask (no delegation), nothing private is served from a stale roster.
		await sql('UPDATE groups_spaces SET checked_at = 0 WHERE space_uri = ?', [members]);
		await sql('UPDATE spaces_watches SET last_reconciled_at = 1 WHERE space_uri = ?', [members]);
		await sql('UPDATE spaces_authority_sync SET synced_at = 1 WHERE space_uri = ?', [members]);
		await sql('DELETE FROM spaces_access_leases');
		assert.equal((await open('carol', forum, { delegate: false })).result.read, false);
		assert.equal((await open('carol', forum)).result.read, true);
	});

	test('a newly entitled role requires an exact host acceptance', async () => {
		await sql('DELETE FROM spaces_access_leases');
		assert.equal((await open('carol', staff)).result.read, false);
		assert.equal(await hostLetsRead(people.carol, staff), false);
		await asGroup.setMemberRoles(people.carol.did, ['moderator']);
		await index('changed', { group });
		await sql('DELETE FROM spaces_access_leases');
		assert.equal((await index('access', { userDid: people.carol.did, space: staff })).result.read, false);
		const opened = await open('carol', staff);
		assert.deepEqual(opened.result, { read: true, as: people.carol.did, via: 'host' });
		assert.ok(toNetwork(opened.foreground).includes('gh com.atproto.space.authorizeSpaceSync'));
		assert.equal(await hostLetsRead(people.carol, staff), true);
		const standing = (await index('standing', { userDid: people.carol.did, group })).result;
		assert.deepEqual(
			[...standing.actions].sort(),
			[...(await clients.carol.getGroupView(group)).viewer.actions].sort()
		);
		await asGroup.setMemberRoles(people.carol.did, []);
		await index('changed', { group });
		await sql('DELETE FROM spaces_access_leases');
		assert.equal((await index('access', { userDid: people.carol.did, space: staff })).result.read, false);
		assert.equal((await open('carol', staff)).result.read, false);
		assert.equal(await hostLetsRead(people.carol, staff), false);
	});

	test('a Space turned public is read by anyone, and by nobody new once private again', async () => {
		await asGroup.setSpacePolicy(forum, { ...memberPolicy, publicRead: true });
		await index('changed', { group, space: forum });
		assert.deepEqual((await open(null, forum)).result, { read: true, via: 'public' });
		assert.deepEqual((await index('read', { space: forum })).result.uris, [post.uri]);
		assert.equal((await open('erin', forum)).result.read, true);
		assert.equal(await hostLetsRead(people.erin, forum), true);
		await asGroup.setSpacePolicy(forum, memberPolicy);
		await index('changed', { group, space: forum });
		await sql('DELETE FROM spaces_access_leases');
		assert.equal((await open(null, forum)).result.read, false);
		await assert.rejects(index('read', { space: forum }), { code: 'Forbidden' });
		assert.equal((await open('erin', forum)).result.read, false);
		assert.equal(await hostLetsRead(people.erin, forum), false);
		// Restoring the same policy CID and roles can reuse Carol's original
		// acceptance. A different CID must be accepted before local reuse.
		assert.equal((await open('carol', forum)).result.read, true);
		await sql('DELETE FROM spaces_access_leases');
		assert.equal((await open('carol', forum)).result.via, 'roster');
	});

	test('a takedown hides a record here as at the host, and its removal shows it again', async () => {
		const labels = createSpaceRepo(groupSession, { timeoutMs: 20_000 });
		const shown = async () => (await index('read', { as: people.carol.did, space: forum })).result;
		const atHost = () => hostLists(people.carol, host.did, group, forum);
		assert.deepEqual((await shown()).uris, [post.uri]);
		assert.deepEqual(await atHost(), [post.uri]);
		// One record.
		const label = await labels.create(forum, LABEL_COLLECTION, {
			uri: post.uri,
			val: '!takedown',
			cts: now()
		});
		await index('changed', { group, space: forum });
		assert.deepEqual(await shown(), { all: 1, uris: [] });
		assert.deepEqual(await atHost(), []);
		await labels.delete(forum, LABEL_COLLECTION, label.rkey);
		await index('changed', { group, space: forum });
		assert.deepEqual((await shown()).uris, [post.uri]);
		assert.deepEqual(await atHost(), [post.uri]);
		// A whole account, labelled in the members Space: gone from every Space.
		const account = await labels.create(members, LABEL_COLLECTION, {
			uri: people.bob.did,
			val: '!takedown',
			cts: now()
		});
		await index('changed', { group });
		assert.deepEqual((await shown()).uris, []);
		assert.deepEqual(await atHost(), []);
		await labels.delete(members, LABEL_COLLECTION, account.rkey);
		await index('changed', { group });
		assert.deepEqual((await shown()).uris, [post.uri]);
		assert.deepEqual(await atHost(), [post.uri]);
	});

	test('a Space nobody opened goes idle, is still served, and wakes on the next visit', async () => {
		// A day passes without a visit to the forum, and its sync credential runs out.
		await sql('UPDATE groups_spaces SET visited_at = 0 WHERE space_uri = ?', [forum]);
		await sql('DELETE FROM spaces_credentials WHERE space_uri = ?', [forum]);
		minted.length = 0;
		assert.deepEqual((await index('sync', { space: forum })).result, {
			synced: false,
			code: 'CredentialMissing'
		});
		// Past the warm limit nobody is asked to pay for it.
		assert.deepEqual(minted, []);
		const status = async () =>
			(await sql('SELECT status FROM spaces_watches WHERE space_uri = ?', [forum]))[0].status;
		assert.equal(await status(), 'idle');
		// Meanwhile bob posts again; the index cannot know.
		const second = await createSpaceRepo(people.bob, { timeoutMs: 20_000 }).create(forum, EVENT, {
			name: 'Second ride',
			createdAt: now()
		});
		// Age a clean copy, not a local write newer than its last sync.
		await sql('UPDATE groups_spaces SET checked_at = 0, wrote_at = 0 WHERE space_uri = ?', [forum]);
		await sql('UPDATE spaces_watches SET last_reconciled_at = 1 WHERE space_uri = ?', [forum]);
		await sql('UPDATE spaces_authority_sync SET synced_at = 1 WHERE space_uri = ?', [forum]);
		await sql('DELETE FROM spaces_access_leases');
		// The visit is answered from what is stored, with no request; the refresh runs behind it,
		// with the visitor's own delegation, and wakes the Space.
		const opened = await open('carol', forum);
		assert.deepEqual(opened.result, { read: true, as: people.carol.did, via: 'roster' });
		assert.deepEqual(opened.foreground, []);
		assert.ok(opened.background.includes('gh com.atproto.space.authorizeSpaceSync'));
		assert.equal(await status(), 'active');
		assert.deepEqual(
			(await index('read', { as: people.carol.did, space: forum })).result.uris,
			[post.uri, second.uri].sort()
		);
	});

	test('a sponsor the host refuses is dropped and the next one pays', async () => {
		// Only bob and carol have sessions the application can restore; bob proved himself last.
		restorable.clear();
		for (const name of ['bob', 'carol']) restorable.add(people[name].did);
		await open('bob', forum);
		await sql('UPDATE groups_proofs SET proven_at = proven_at + 60000 WHERE user_did = ?', [people.bob.did]);
		assert.deepEqual((await index('groups', { userDid: people.bob.did })).result, [group]);
		// Another application removes bob. The roster here still names him, for now.
		await asGroup.removeMember(people.bob.did);
		await sql('DELETE FROM spaces_credentials WHERE space_uri = ?', [forum]);
		minted.length = 0;
		assert.deepEqual((await index('sync', { space: forum })).result, { synced: true });
		assert.deepEqual(minted, [
			// The group's own session and the admin come first; the application holds neither.
			`group ${CALENDAR}/self (none)`,
			`alice ${CALENDAR}/self (none)`,
			`bob ${CALENDAR}/self`,
			// The host refused bob: asked again, with him left out.
			`group ${CALENDAR}/self (none)`,
			`alice ${CALENDAR}/self (none)`,
			`carol ${CALENDAR}/self`
		]);
		const [credential] = await sql('SELECT viewer_did FROM spaces_credentials WHERE space_uri = ?', [forum]);
		assert.equal(credential.viewer_did, people.carol.did);
		// Bob lost what let him read the forum here: any grant for it, and the roster no
		// longer counts for him there. One Space's refusal does not put him out of the group.
		assert.equal((await index('access', { userDid: people.bob.did, space: forum })).result.read, false);
		assert.deepEqual((await index('groups', { userDid: people.bob.did })).result, [group]);
		assert.deepEqual(await sql('SELECT user_did FROM groups_refusals WHERE space_uri = ?', [forum]), [
			{ user_did: people.bob.did }
		]);
		// The roster does: synced, it no longer names him, and the host says the same.
		await index('changed', { group });
		assert.equal((await open('bob', forum, { delegate: false })).result.read, false);
		assert.deepEqual((await open('bob', forum)).result, { read: false, reason: 'refused' });
		assert.deepEqual((await index('groups', { userDid: people.bob.did })).result, []);
	});

	test('the group own session pays first when the application holds one', async () => {
		restorable.clear();
		restorable.add(group);
		restorable.add(people.carol.did);
		await sql('DELETE FROM spaces_credentials WHERE space_uri = ?', [members]);
		minted.length = 0;
		const { result } = await index('sync', { space: members });
		const [credential] = await sql('SELECT viewer_did FROM spaces_credentials WHERE space_uri = ?', [members]);
		// The host mints a delegation for the group's own session, and accepts it.
		assert.deepEqual(minted, ['group org.atgrp.members/self']);
		assert.equal(result.synced, true);
		assert.equal(credential.viewer_did, group);
	});

	test('a move to another approved origin quarantines every Space across restarts', async () => {
		const input = { userDid: people.alice.did, space: staff };
		assert.equal((await open('alice', staff)).result.read, true);
		await index('move', { group });
		const sync = await index('sync', { space: members });
		assert.equal(sync.result.synced, false);
		assert.equal((await index('access', input)).result.read, false);
		await stopWorker();
		await startWorker();
		assert.equal((await index('access', input)).result.read, false);
		await assert.rejects(index('read', { as: group, space: forum }), { code: 'Forbidden' });
	});
});
