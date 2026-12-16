// `@atmo-dev/contrail-groups/client`: what an app does to a group at its host. Writes (join,
// leave, invite, admit, remove, roles, rules, spaces, policies, the profile and its picture),
// the sign-in scopes for them, space addresses, record parsers, and finding and checking a
// group's host. Moved from `@atmo-dev/groups` 0.6.0.
//
// It imports nothing from the index or a database and reads no group content: a group is read
// from the local index (`@atmo-dev/contrail-groups`). What is still asked of a host here is
// what only the host has (join requests, invites, a person's groups there, its own view of one
// person) and what a write needs to read first.
//
// Framework-free and runtime-neutral: a `fetch`, sessions and identity resolution are passed in.
import type { Context } from './context.js';
import { createGroupClient, type GroupClient } from './group.js';
import {
	HostDirectory,
	resolveGroup,
	type GroupHostInfo,
	type HostDirectoryOptions,
	type ResolvedGroup
} from './hosts.js';
import {
	createIdentityResolver,
	type CachingIdentityResolver,
	type IdentityOptions,
	type IdentityResolver
} from './identity.js';
import { createPersonClient, type PersonClient, type PersonSession } from './person.js';
import type { AccountSession } from './session.js';
import { personKeyPrefix, ServiceTokens } from './service-auth.js';
import { Transport, type OriginPurpose, type TransportOptions } from './transport.js';

export interface GroupsOptions extends TransportOptions, IdentityOptions, HostDirectoryOptions {
	/** The app's own DID and handle resolver, instead of the one this package makes. */
	identity?: IdentityResolver;
	/** How long a person's service auth token for one method at one host lives, in seconds, and so
	 *  how long it is kept for the next call to the same method there (until 30 s before it lapses).
	 *  Default 300; 60 to 3540; 0 asks for a token on every call and keeps none. A token that
	 *  leaks can make that one call as that person at that host until it lapses. */
	serviceAuthTtlSeconds?: number;
}

export interface Groups {
	/** The account a handle or DID names, with its host's origin and its verified handle. Null when
	 *  it cannot be found or its host is not one that is asked. Says nothing of whether the
	 *  account is a group: `hostInfo(origin)` checks its server. */
	resolveGroup(actor: string): Promise<ResolvedGroup | null>;
	/** The group host at `origin` with its checked DID; throws `not-a-group-host` otherwise. */
	hostInfo(origin: string): Promise<GroupHostInfo>;
	/** The same without throwing: `host`, `not-a-host`, or `unknown` when it could not be asked. */
	checkHost(origin: string): Promise<'host' | 'not-a-host' | 'unknown'>;
	/** The origin of `address` when this instance would ask it at all, else null. */
	allowedOrigin(address: string | URL | null | undefined, purpose?: OriginPurpose): string | null;

	/** Acting as a person, with their session at their own server. */
	person(session: PersonSession): PersonClient;
	/** Acting as the group, with a session on the group's account. */
	group(session: AccountSession): GroupClient;

	/** The resolver this instance looks DIDs and handles up with (the one passed in, or its own
	 *  with its limits and ten-minute memory), for an app that needs the same lookups: a person's
	 *  server with `pdsOrigin`, their handle with `claimedHandle`. */
	readonly identity: IdentityResolver;

	/** Forgets the service auth tokens kept for the person `did`, in every session of theirs, and
	 *  any being asked for: call it when they sign out. Nothing else is forgotten. */
	forgetPerson(did: string): void;

	/** Forgets checked hosts, people's service auth tokens and, for the built-in resolver, DID
	 *  documents and handles. */
	clearCaches(): void;
}

export function createGroups(options: GroupsOptions = {}): Groups {
	const transport = new Transport(options);
	const builtIn: CachingIdentityResolver | null = options.identity
		? null
		: createIdentityResolver(transport, options);
	const identity = options.identity ?? builtIn!;
	const context: Context = {
		transport,
		identity,
		hosts: new HostDirectory(transport, identity, options),
		tokens: new ServiceTokens(options.serviceAuthTtlSeconds)
	};

	return {
		resolveGroup: (actor) => resolveGroup(transport, identity, actor),
		hostInfo: (origin) => context.hosts.info(origin),
		checkHost: (origin) => context.hosts.check(origin),
		allowedOrigin: (address, purpose) => transport.allowedOrigin(address, purpose),
		identity,
		person: (session) => createPersonClient(context, session),
		group: (session) => createGroupClient(context, session),

		forgetPerson(did) {
			context.tokens.forget(personKeyPrefix(did));
		},

		clearCaches() {
			context.hosts.clear();
			context.tokens.clear();
			builtIn?.clear();
		}
	};
}

export type {
	AboutChanges,
	GroupClient,
	Page,
	RoleInput,
	RuleInput,
	SentInvite,
	SentInviteResult
} from './group.js';
export type {
	CreateGroupInput,
	CreatedGroup,
	JoinOptions,
	JoinResult,
	LeaveResult,
	PersonClient,
	PersonSession
} from './person.js';
export { metaOf, type GroupMeta } from './meta.js';
export {
	rosterOf,
	type GroupRoster,
	type RosterMember,
	type RosterRecord,
	type RosterWriter
} from './roster.js';
export type {
	GroupAt,
	GroupHostInfo,
	GroupRef,
	ResolvedGroup,
	HostDirectoryOptions
} from './hosts.js';
export {
	claimedHandle,
	kemKey,
	pdsOrigin,
	serviceOrigin,
	type DidDocument,
	type IdentityOptions,
	type IdentityResolver
} from './identity.js';
export type { AccountSession, SessionFetch } from './session.js';
export {
	DEFAULT_ANSWER_LIMIT_BYTES,
	DEFAULT_TIMEOUT_MS,
	originRefusal,
	type FetchLike,
	type OriginPurpose,
	type TransportOptions
} from './transport.js';
export {
	GroupsError,
	describeError,
	isGroupsError,
	isRefusal,
	type GroupsErrorKind,
	type GroupsErrorSource,
	type RefusalReason
} from './errors.js';
export * from './ids.js';
export * from './records.js';
export * from './scopes.js';
export {
	parseActor,
	parseHostGroup,
	parseHostGroupView,
	parseHostInvite,
	parseHostSentInvite,
	type Actor,
	type HostGroup,
	type HostGroupView,
	type HostInvite,
	type HostSentInvite,
	type HostRole,
	type HostSpace,
	type ViewerState
} from './views.js';
// An account's own records in a space, through its own session: a member's posts in a group's
// space. Never anywhere public, and nothing falls back to a public write.
export {
	createSpaceRepo,
	type SpaceRecord,
	type SpaceRepo,
	type SpaceRepoOptions,
	type WriteResult
} from './space/repo.js';
export { blobCid, recordCid } from './space/cid.js';
export { pictureHeaders, pictureType, type PictureType } from './space/picture.js';
