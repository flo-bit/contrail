import { createActorResolver } from '@svelte-atproto/oauth/network';
import {
	createSpace,
	deleteSpace,
	putSpaceMembers,
	putSpaceRecord,
	removeSpaceMembers,
	type AuthenticatedPdsSession
} from '@atmo-dev/contrail-spaces-alpha/consumer';
import type { SpacePerson } from '@atmo-dev/contrail-spaces-alpha';
import { circleUri, parseCircleUri, CIRCLE, STATUS, STATUS_RKEY } from '../status/ids.js';
import { local, notifications } from './config.js';
import { confirmAccess, inCircle, index } from './spaces.js';

const actors = createActorResolver(local ? { network: local.network } : {});

export interface Person {
	did: string;
	handle: string | null;
	name: string;
	avatar: string | null;
}

function person(did: string, known: SpacePerson | undefined): Person {
	return {
		did,
		handle: known?.handle ?? null,
		name: known?.displayName || known?.handle || did,
		// The public image service any profile page uses. Not on a local test network.
		avatar:
			known?.avatar && !local
				? `https://cdn.bsky.app/img/avatar_thumbnail/plain/${did}/${known.avatar.cid}@jpeg`
				: null
	};
}

export interface CircleSummary {
	uri: string;
	key: string;
	owner: Person;
	mine: boolean;
}

/** The circles this person owns, was let into, or was added to: from the index alone. */
export async function myCircles(did: string): Promise<{ circles: CircleSummary[]; ms: number }> {
	const started = performance.now();
	const runtime = index();
	const { spaces } = await runtime.listSpaces({
		userDid: did,
		spaceType: CIRCLE,
		includeLapsed: true,
		includeInvited: true
	});
	const ms = performance.now() - started;
	const people = await runtime.namePeople(spaces.map((space) => space.authorityDid));
	const circles = spaces.flatMap((space) => {
		const parsed = parseCircleUri(space.uri);
		if (!parsed) return [];
		return {
			uri: space.uri,
			key: parsed.key,
			owner: person(parsed.owner, people[parsed.owner]),
			mine: parsed.owner === did
		};
	});
	return { circles, ms: Math.round(ms * 10) / 10 };
}

export async function createCircle(session: AuthenticatedPdsSession, key: string) {
	// The index only syncs a space whose owner publishes its policy, so it can check that the
	// space is a member list nobody else can read. The member list itself is not published.
	await createSpace(session, {
		spaceType: CIRCLE,
		skey: key,
		policy: { $type: 'com.atproto.memberspace.policy', publishPolicy: true }
	});
	await confirmAccess(session, circleUri(session.did, key));
}

export interface Member extends Person {
	owner: boolean;
	status: string | null;
	since: string | null;
}

export interface CircleView {
	uri: string;
	key: string;
	owner: string;
	mine: boolean;
	members: Member[];
	/** For the owner: the list stopped at its limit. */
	membersCapped: boolean;
	timing: {
		/** Reading every status from the index. */
		readMs: number;
		/** This load also asked the owner's server whether the reader is still let in. */
		confirmed: boolean;
		syncedAt: string | null;
		failedWriters: number;
		/** The members' servers tell the index about changes; the page need not ask them. */
		notified: boolean;
	};
}

interface StatusRow {
	did: string;
	value: { status?: unknown; createdAt?: unknown };
}

/** Everyone's status in a circle, read from the index. Throws NotLetIn. */
export async function readCircle(
	session: AuthenticatedPdsSession,
	owner: string,
	key: string
): Promise<CircleView> {
	const uri = circleUri(owner, key);
	const mine = session.did === owner;
	let readMs = 0;
	const { result, confirmed } = await inCircle(session, uri, async (runtime) => {
		const started = performance.now();
		const page = await runtime.listSpaceRecords<StatusRow>({
			userDid: session.did,
			space: uri,
			collection: STATUS,
			limit: 200
		});
		readMs = performance.now() - started;
		return { page, state: await runtime.getSpaceState({ userDid: session.did, space: uri }) };
	});
	const runtime = index();
	// A server shows a member list to its owner only, so only the owner sees who was added
	// and has not set a status yet.
	const list = mine ? await runtime.listSpaceMembers({ session, space: uri }) : null;
	const statuses = new Map(result.page.records.map((row) => [row.did, row.value]));
	const dids = [
		...new Set([owner, session.did, ...(list?.members.map((m) => m.did) ?? []), ...statuses.keys()])
	];
	const people = await runtime.namePeople(dids);
	return {
		uri,
		key,
		owner,
		mine,
		members: dids.map((did) => {
			const value = statuses.get(did);
			return {
				...person(did, people[did]),
				owner: did === owner,
				status: typeof value?.status === 'string' ? value.status : null,
				since: typeof value?.createdAt === 'string' ? value.createdAt : null
			};
		}),
		membersCapped: list?.capped ?? false,
		timing: {
			readMs: Math.round(readMs * 10) / 10,
			confirmed,
			syncedAt: result.state.lastSyncedAt ?? null,
			failedWriters: result.state.failedWriters.length,
			notified: notifications
		}
	};
}

/** Brings the index up to date with the circle's servers now. */
export async function syncCircle(session: AuthenticatedPdsSession, uri: string, repo?: string) {
	await inCircle(session, uri, (runtime) =>
		runtime.syncSpace({ userDid: session.did, space: uri, wait: true, ...(repo ? { repo } : {}) })
	);
}

/** Written to the person's own server, into their own repo in the circle, then read back
 *  into the index. Never to their public repository. */
export async function setStatus(session: AuthenticatedPdsSession, uri: string, status: string) {
	// Only someone let in may write, and the index must know the circle first.
	await inCircle(session, uri, async () => {});
	await putSpaceRecord(session, {
		space: uri,
		collection: STATUS,
		rkey: STATUS_RKEY,
		record: { $type: STATUS, status, createdAt: new Date().toISOString() }
	});
	await syncCircle(session, uri, session.did);
}

export class NoSuchPerson extends Error {}

async function refreshMembers(session: AuthenticatedPdsSession, uri: string) {
	await index().listSpaceMembers({ session, space: uri, maxAgeMs: 0 });
}

export async function addMember(session: AuthenticatedPdsSession, key: string, handle: string) {
	const uri = circleUri(session.did, key);
	const actor = handle.trim().replace(/^@/, '').toLowerCase();
	const found = await actors.resolve(actor as never).catch(() => null);
	if (!found || found.did === session.did) throw new NoSuchPerson();
	await putSpaceMembers(session, uri, [{ did: found.did, read: true, write: true }]);
	await refreshMembers(session, uri);
}

export async function removeMember(session: AuthenticatedPdsSession, key: string, did: string) {
	const uri = circleUri(session.did, key);
	await removeSpaceMembers(session, uri, [did]);
	// The owner's server now refuses them. Their grant on the index ends with it, not when
	// it would have lapsed, and their status leaves the index with the next sync.
	const runtime = index();
	await runtime.revokeAccess({ userDid: did, space: uri });
	await refreshMembers(session, uri);
	await syncCircle(session, uri);
}

export async function deleteCircle(session: AuthenticatedPdsSession, key: string) {
	const uri = circleUri(session.did, key);
	await deleteSpace(session, uri);
	// The index asks the owner's server itself, and drops its copy only on its word.
	await index().confirmSpaceDeleted({ space: uri });
}
