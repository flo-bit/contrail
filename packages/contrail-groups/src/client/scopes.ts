// OAuth permissions for groups: what an app asks a person's server for, what it asks a group host
// for when someone signs it in as a group, and what a granted scope or a role's permissions
// actually allow. Values and pure checks only; apps hand the scope strings to their OAuth library.
//
// A server narrows what was asked and hands back a concrete scope (`include:` sets expanded,
// `authority=self` as the account's DID), so the *granted* scope, not the asked one, says what a
// page may offer. The server still checks every call: these checks decide what to show, not what
// is allowed.
import {
	ABOUT_COLLECTION,
	CANCEL_JOIN_REQUEST,
	CONFIG_COLLECTION,
	CONFIRMATION_COLLECTION,
	DECLINE_INVITE,
	DENY_JOIN_REQUEST,
	GET_ACTOR_GROUPS,
	GET_ACTOR_INVITES,
	GET_GROUP,
	GET_JOIN_REQUEST,
	INBOX_SPACE_TYPE,
	INVITE_COLLECTION,
	LABEL_COLLECTION,
	LABELER_COLLECTION,
	LEAVE_GROUP,
	LIST_INVITES,
	LIST_JOIN_REQUESTS,
	LIST_MEMBERS,
	LIST_SPACE_RECORDS,
	GET_SPACE_BLOB,
	MEMBERS_SPACE_TYPE,
	MEMBERSHIP_COLLECTION,
	META_SPACE_TYPE,
	REQUEST_JOIN,
	ROLE_COLLECTION,
	RULE_COLLECTION,
	SELF_KEY,
	groupHostAudience,
	parseSpaceUri,
	type SpaceRef
} from './ids.js';
import type { GroupPolicy, GroupRole } from './records.js';

// ---- permission sets ----

export const PARTICIPATE_SET = 'org.atgrp.authParticipate';
export const MANAGE_BASIC_SET = 'org.atgrp.authManageBasic';
export const MANAGE_MEMBERS_SET = 'org.atgrp.authManageMembers';
export const MODERATE_SET = 'org.atgrp.authModerate';
export const MANAGE_ADMIN_SET = 'org.atgrp.authManageAdmin';

const MOD_QUEUE = [
	'org.atgrp.mod.querySubjects',
	'org.atgrp.mod.querySubjectHistory',
	'org.atgrp.internal.getModSubjectBlob',
	'org.atgrp.mod.updateSubject'
];
const MEMBER_METHODS = [LIST_JOIN_REQUESTS, DENY_JOIN_REQUEST, LIST_INVITES];
const ALL = 'action=read&action=create&action=update&action=delete';
const rpcs = (methods: readonly string[]) => methods.map((m) => `rpc:${m}?aud=*`);
const own = (type: string, collections: readonly string[], rest: string) =>
	`space:${type}?authority=self&skey=self&${collections.map((c) => `collection=${c}`).join('&')}&${rest}`;
const INVITES_ANYWHERE = `space:${INBOX_SPACE_TYPE}?authority=*&skey=self&collection=${INVITE_COLLECTION}&action=read_self&action=create&action=update&action=delete`;

/** The spec's permission sets as the scopes they list (lexicons at host 0.14.0), for reading a
 *  granted scope that still names a set. `tests/lexicons.test.ts` holds this to the lexicons. */
export const PERMISSION_SETS: Readonly<Record<string, readonly string[]>> = {
	[PARTICIPATE_SET]: [
		`space:${META_SPACE_TYPE}?authority=*&skey=self&action=read`,
		`space:${MEMBERS_SPACE_TYPE}?authority=*&skey=self&collection=${CONFIRMATION_COLLECTION}&${ALL}`,
		`space:${INBOX_SPACE_TYPE}?authority=self&skey=self&action=read&manage=create`,
		...rpcs([
			REQUEST_JOIN,
			CANCEL_JOIN_REQUEST,
			GET_JOIN_REQUEST,
			LEAVE_GROUP,
			GET_ACTOR_INVITES,
			DECLINE_INVITE,
			'org.atgrp.mod.submitReport',
			'org.atgrp.mod.submitAppeal',
			'org.atgrp.mod.querySelfHistory'
		])
	],
	[MANAGE_BASIC_SET]: [
		own(META_SPACE_TYPE, [ABOUT_COLLECTION], ALL),
		own(MEMBERS_SPACE_TYPE, [RULE_COLLECTION], ALL)
	],
	[MANAGE_MEMBERS_SET]: [
		own(MEMBERS_SPACE_TYPE, [MEMBERSHIP_COLLECTION], ALL),
		INVITES_ANYWHERE,
		...rpcs(MEMBER_METHODS)
	],
	[MODERATE_SET]: [
		own(META_SPACE_TYPE, [LABEL_COLLECTION], ALL),
		own(MEMBERS_SPACE_TYPE, [LABEL_COLLECTION], ALL),
		own(MEMBERS_SPACE_TYPE, [MEMBERSHIP_COLLECTION], 'action=read&action=delete'),
		...rpcs(MOD_QUEUE)
	],
	[MANAGE_ADMIN_SET]: [
		own(META_SPACE_TYPE, [ABOUT_COLLECTION, CONFIG_COLLECTION, LABEL_COLLECTION], ALL),
		`space:${META_SPACE_TYPE}?authority=self&skey=self&action=read&manage=update`,
		own(
			MEMBERS_SPACE_TYPE,
			[
				RULE_COLLECTION,
				LABELER_COLLECTION,
				ROLE_COLLECTION,
				MEMBERSHIP_COLLECTION,
				LABEL_COLLECTION
			],
			ALL
		),
		`space:${MEMBERS_SPACE_TYPE}?authority=self&skey=self&action=read&manage=update`,
		INVITES_ANYWHERE,
		...rpcs([...MEMBER_METHODS, ...MOD_QUEUE])
	]
};

// ---- what a person is asked for ----
//
// Every rpc grant is for any audience (`aud=*`), since a group may live at any group host; each
// call's service auth is still minted for the one host being called.

/** The spec's set for a person: read any group's meta space; write their own confirmation in any
 *  group's members space; make and read their own invite inbox; join, cancel a request, read it
 *  back, leave, list and decline invites, and the three moderation methods a person calls. Their
 *  PDS reads the set from its published lexicon, and turns the whole ask away when it can't. */
export const PARTICIPATE_SET_SCOPE = `include:${PARTICIPATE_SET}`;
/** "My groups", by the host's own `getActorGroups`, which the set does not cover. */
export const MY_GROUPS_SCOPE = `rpc:${GET_ACTOR_GROUPS}?aud=*`;
/** Their own request to join read back. In the set at host 0.14.0; asked for by name too, for a
 *  PDS that resolved an older copy of the set. */
export const JOIN_REQUEST_SCOPE = `rpc:${GET_JOIN_REQUEST}?aud=*`;
/** Their invites as the host lists them, and declining one. In the set at host 0.14.0. */
export const INVITES_SCOPE = `rpc:${GET_ACTOR_INVITES}?aud=*`;
export const DECLINE_INVITE_SCOPE = `rpc:${DECLINE_INVITE}?aud=*`;
/** "My groups" also from their own PDS: the members spaces it lists them as having written in
 *  (`com.atproto.space.listSpaces`). A listing names no key, so it needs a grant at any key;
 *  `read_self` lists them and reads only their own records. */
export const CONFIRMED_GROUPS_SCOPE = `space:${MEMBERS_SPACE_TYPE}?authority=*&action=read_self`;

/** What a person is asked for at their first group action (never at sign-in): the set, and beside
 *  it what the set lacks or only newer copies of it hold. */
export const PARTICIPATE_SCOPES: readonly string[] = [
	PARTICIPATE_SET_SCOPE,
	MY_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE,
	INVITES_SCOPE,
	DECLINE_INVITE_SCOPE,
	CONFIRMED_GROUPS_SCOPE
];

/** The same grants one by one, without the set: for a network where the person's PDS cannot
 *  resolve `org.atgrp.authParticipate` (it still has to resolve the three space types). */
export const PARTICIPATE_SCOPES_EXPANDED: readonly string[] = [
	`space:${META_SPACE_TYPE}?authority=*&skey=self&action=read`,
	`space:${MEMBERS_SPACE_TYPE}?authority=*&skey=self&collection=${CONFIRMATION_COLLECTION}&${ALL}`,
	`space:${INBOX_SPACE_TYPE}?authority=self&skey=self&action=read&manage=create`,
	...rpcs([REQUEST_JOIN, CANCEL_JOIN_REQUEST, LEAVE_GROUP]),
	MY_GROUPS_SCOPE,
	JOIN_REQUEST_SCOPE,
	INVITES_SCOPE,
	DECLINE_INVITE_SCOPE,
	CONFIRMED_GROUPS_SCOPE
];

/** One host method, for one group host only: for an app that works with a single host and asks
 *  for no more. `hostDid` is the host's own DID (`hostInfo(origin).did`); the grant names its
 *  `#atgrp` service, which is what the person's server is asked to vouch to. */
export function hostRpcScope(nsid: string, hostDid: string): string {
	return `rpc:${nsid}?aud=${encodeURIComponent(groupHostAudience(hostDid))}`;
}

/** The group as its host shows it to the person (`getGroup`): their standing, what their roles
 *  let them do, the member count. Not in the participate set. */
export const GROUP_VIEW_SCOPE = `rpc:${GET_GROUP}?aud=*`;

/** The roster a page at a time, with handles and a search, by the host's own `listMembers`: for
 *  an app that does not read the members space itself. Not in the participate set. */
export const MEMBER_LIST_SCOPE = `rpc:${LIST_MEMBERS}?aud=*`;
/** The records in a group's content spaces from the host's own index (`listSpaceRecords`), for
 *  an app that does not gather members' records itself. Not in the participate set. */
export const SPACE_RECORDS_SCOPE = `rpc:${LIST_SPACE_RECORDS}?aud=*`;
/** The files those records cite, served by the host (`getSpaceBlob`). Not in the participate
 *  set. */
export const SPACE_BLOB_SCOPE = `rpc:${GET_SPACE_BLOB}?aud=*`;
/** Uploading pictures to the person's own server, to cite in their own records: PNG, JPEG and
 *  WebP and nothing else. A PDS has no narrower blob grant: an upload is not tied to a space
 *  until a record there cites it, and one no record cites is swept. */
export const PICTURE_UPLOAD_SCOPE = 'blob?accept=image/png&accept=image/jpeg&accept=image/webp';
/** For a member who may invite, admit or deny as themselves, without a group session: the
 *  host's methods take a member's own service auth too, and check their roles. */
export const MEMBER_MANAGE_SCOPES: readonly string[] = rpcs([
	LIST_JOIN_REQUESTS,
	DENY_JOIN_REQUEST,
	LIST_INVITES
]);

/** Reading a group's members space (the roster, roles, rules, the space index) with the person's
 *  own access. Not in the participate set, which reads only their own confirmation there. */
export const MEMBERS_READ_SCOPE = `space:${MEMBERS_SPACE_TYPE}?authority=*&skey=self&action=read`;

// ---- what a group session is asked for ----
//
// The host narrows each scope to what the approving member's roles allow. Every scope for one
// space names the same key (`self`): the host's approval page shows one row per space type, owner
// and key, and two rows for one space break it.

/** Read the group's meta space. Its own scope, so a member whose roles grant no writes keeps it. */
export const GROUP_META_READ_SCOPE = `space:${META_SPACE_TYPE}?authority=self&skey=self&action=read`;
/** Read the group's members space as the group: every member's records, not only one's own. */
export const GROUP_MEMBERS_READ_SCOPE = `space:${MEMBERS_SPACE_TYPE}?authority=self&skey=self&action=read`;
/** Edit `about` and rules. */
export const GROUP_MANAGE_BASIC_SCOPE = `include:${MANAGE_BASIC_SET}`;
/** Admit, change roles of, and remove members; invite; list and deny join requests. */
export const GROUP_MANAGE_MEMBERS_SCOPE = `include:${MANAGE_MEMBERS_SET}`;
/** Labels in meta and members, removing members, the moderation queue. */
export const GROUP_MODERATE_SCOPE = `include:${MODERATE_SET}`;
/** Everything above, plus `config`, the labeler, roles, and the meta and members policies. */
export const GROUP_MANAGE_ADMIN_SCOPE = `include:${MANAGE_ADMIN_SET}`;
/** Create and delete the group's modality spaces. */
export const GROUP_SPACES_CREATE_DELETE_SCOPE = 'space:*?manage=create&manage=delete';
/** Change any of the group's spaces' policies. */
export const GROUP_SPACES_UPDATE_SCOPE = 'space:*?manage=update';
/** Write labels in any of the group's spaces. */
export const GROUP_LABEL_SCOPE = `space:*?collection=${LABEL_COLLECTION}`;
/** Upload the group's picture. */
export const GROUP_PICTURE_UPLOAD_SCOPE = PICTURE_UPLOAD_SCOPE;

/** Write records of `collections` as the group in its space of `spaceType` (and read it). */
export function groupSpaceWriteScope(
	spaceType: string,
	collections: readonly string[],
	key: string = SELF_KEY
): string {
	const named = collections.map((c) => `collection=${encodeURIComponent(c)}`).join('&');
	return `space:${spaceType}?authority=self&skey=${encodeURIComponent(key)}&${named}`;
}

/** Read the group's space of `spaceType` as the group. */
export function groupSpaceReadScope(spaceType: string, key: string = SELF_KEY): string {
	return `space:${spaceType}?authority=self&skey=${encodeURIComponent(key)}&action=read`;
}

/** Write records of `collection` in the group's public repo. */
export function groupRepoWriteScope(collection: string): string {
	return `repo:${collection}`;
}

// ---- reading a granted scope ----

interface Token {
	resource: string;
	positional: string | null;
	params: URLSearchParams;
}

function tokens(scope: string): Token[] {
	const out: Token[] = [];
	const add = (raw: string, depth: number) => {
		const match = /^([a-z]+)(?::([^?]*))?(?:\?(.*))?$/.exec(raw);
		if (!match) return;
		let positional: string | null;
		try {
			positional = match[2] === undefined ? null : decodeURIComponent(match[2]);
		} catch {
			return;
		}
		const token = { resource: match[1], positional, params: new URLSearchParams(match[3] ?? '') };
		// One of the spec's sets counts as the scopes it lists.
		const set = token.resource === 'include' && positional ? PERMISSION_SETS[positional] : null;
		if (set && depth === 0) for (const listed of set) add(listed, 1);
		else out.push(token);
	};
	for (const raw of scope.split(/\s+/)) if (raw) add(raw, 0);
	return out;
}

function values(token: Token, name: string): string[] {
	return token.positional === null ? token.params.getAll(name) : [token.positional];
}

/** Whether `scope` lets the account's server vouch for it to call `nsid`: an rpc grant for the
 *  method (`rpc:<method>` or `rpc?lxm=<method>`), for `audience` or any audience; for any audience
 *  at all when `audience` is left out. `audience` is a group host's DID, with or without its
 *  service (`#atgrp`): a grant names the host either way. */
export function holdsRpc(scope: string, nsid: string, audience?: string): boolean {
	const wanted =
		audience === undefined
			? null
			: [audience.toLowerCase(), groupHostAudience(audience).toLowerCase()];
	return tokens(scope).some((token) => {
		if (token.resource !== 'rpc') return false;
		const auds = token.params.getAll('aud');
		const forAudience =
			wanted === null
				? auds.length > 0
				: auds.some((aud) => aud === '*' || wanted.includes(aud.toLowerCase()));
		return values(token, 'lxm').includes(nsid) && forAudience;
	});
}

const DEFAULT_ACTIONS: readonly string[] = ['read', 'create', 'update', 'delete'];

export type SpaceAction = 'read' | 'read_self' | 'create' | 'update' | 'delete';
export type SpaceManage = 'create' | 'update' | 'delete';

export interface SpaceGrantQuery {
	/** The space: a URI, or its parts. `*` for `authority` or `key` asks for a grant that covers
	 *  every one (as a listing needs). */
	space: string | SpaceRef;
	/** The account the scope was granted to, which `authority=self` (the default) stands for.
	 *  Left out, only grants that name an authority or `*` count. */
	self?: string;
	action?: SpaceAction;
	/** For a write: the record's collection. */
	collection?: string;
	manage?: SpaceManage;
}

/** Whether `scope` holds a `space:` grant for what `query` asks, read as atproto reads one: no
 *  `authority` is the account's own, no `skey` any key, no `action` all four, no `collection`
 *  no write at all, and `read` covers `read_self`. */
export function holdsSpace(scope: string, query: SpaceGrantQuery): boolean {
	const ref = typeof query.space === 'string' ? parseSpaceUri(query.space) : query.space;
	if (!ref) return false;
	return tokens(scope).some((token) => {
		if (token.resource !== 'space') return false;
		const [type] = values(token, 'spaceType');
		if (type !== '*' && type !== ref.type) return false;
		const authority = token.params.get('authority') ?? 'self';
		const resolved = authority === 'self' ? query.self : authority;
		if (resolved !== '*' && (resolved === undefined || resolved !== ref.authority)) return false;
		const skey = token.params.get('skey') ?? '*';
		if (skey !== '*' && skey !== ref.key) return false;
		if (query.manage) return token.params.getAll('manage').includes(query.manage);
		const granted = token.params.getAll('action');
		const actions = granted.length > 0 ? granted : DEFAULT_ACTIONS;
		const action = query.action ?? 'read';
		if (action === 'read') return actions.includes('read');
		if (action === 'read_self') return actions.includes('read') || actions.includes('read_self');
		if (!actions.includes(action)) return false;
		const collections = token.params.getAll('collection');
		return (
			collections.includes('*') ||
			(query.collection !== undefined && collections.includes(query.collection))
		);
	});
}

const RECORD_WRITES = ['create', 'update', 'delete'] as const;

/** Whether `scope` lets a session make, change and delete records of `collection` in its public
 *  repo (`repo:<collection>` or `repo?collection=…`; no `action` is all three). */
export function holdsRepoWrites(scope: string, collection: string): boolean {
	const grants = tokens(scope)
		.filter((token) => token.resource === 'repo')
		.map((token) => ({
			collections: values(token, 'collection'),
			actions: token.params.getAll('action')
		}))
		.filter((grant) => grant.collections.includes('*') || grant.collections.includes(collection));
	return RECORD_WRITES.every((action) =>
		grants.some((grant) => grant.actions.length === 0 || grant.actions.includes(action))
	);
}

/** Whether `scope` takes an upload of `mimeType` (`blob:image/*`, `blob?accept=image/png`). */
export function holdsBlob(scope: string, mimeType: string): boolean {
	const [kind] = mimeType.split('/');
	return tokens(scope).some(
		(token) =>
			token.resource === 'blob' &&
			values(token, 'accept').some((a) => a === '*/*' || a === mimeType || a === `${kind}/*`)
	);
}

// ---- a person's sign-in ----

const anyGroup = (type: string): SpaceRef => ({ authority: '*', type, key: SELF_KEY });
const inGroup = (type: string, groupDid?: string): SpaceRef =>
	groupDid ? { authority: groupDid, type, key: SELF_KEY } : anyGroup(type);

/** Any group's meta space read. A PDS without spaces drops a space grant it does not know, so
 *  this also says the person's PDS has spaces. */
export function holdsMetaRead(scope: string): boolean {
	return holdsSpace(scope, { space: anyGroup(META_SPACE_TYPE), action: 'read' });
}

/** The person's own confirmation in a group's members space; in any group's when `groupDid` is
 *  left out. */
export function holdsConfirmationGrant(
	scope: string,
	action: 'create' | 'delete',
	groupDid?: string
): boolean {
	const query = { action, collection: CONFIRMATION_COLLECTION };
	return (
		holdsSpace(scope, { ...query, space: anyGroup(MEMBERS_SPACE_TYPE) }) ||
		(groupDid !== undefined &&
			holdsSpace(scope, { ...query, space: inGroup(MEMBERS_SPACE_TYPE, groupDid) }))
	);
}

/** Whether their PDS lists the members spaces they wrote in (`CONFIRMED_GROUPS_SCOPE`). */
export function holdsConfirmedGroups(scope: string): boolean {
	return holdsSpace(scope, {
		space: { authority: '*', type: MEMBERS_SPACE_TYPE, key: '*' },
		action: 'read_self'
	});
}

/** Reading a group's members space with the person's own access (`MEMBERS_READ_SCOPE`). */
export function holdsMembersRead(scope: string, groupDid?: string): boolean {
	return (
		holdsSpace(scope, { space: anyGroup(MEMBERS_SPACE_TYPE), action: 'read' }) ||
		(groupDid !== undefined &&
			holdsSpace(scope, { space: inGroup(MEMBERS_SPACE_TYPE, groupDid), action: 'read' }))
	);
}

/** Reading the person's own invite inbox. */
export function holdsInboxRead(scope: string, personDid: string): boolean {
	return holdsSpace(scope, {
		space: { authority: personDid, type: INBOX_SPACE_TYPE, key: SELF_KEY },
		self: personDid,
		action: 'read'
	});
}

/** Making the person's own invite inbox. */
export function holdsInboxCreate(scope: string, personDid: string): boolean {
	return holdsSpace(scope, {
		space: { authority: personDid, type: INBOX_SPACE_TYPE, key: SELF_KEY },
		self: personDid,
		manage: 'create'
	});
}

/** Whether a person's sign-in holds what joining and leaving need: the meta read, their own
 *  confirmation (create and delete), and `requestJoin`, `cancelJoinRequest` and `leaveGroup`. The
 *  host's own methods ("my groups", the request read back, invites) are checked one by one with
 *  `holdsRpc`, so a sign-in granted before one was asked for is not sent back for it. */
export function holdsParticipate(scope: string): boolean {
	return (
		holdsMetaRead(scope) &&
		holdsConfirmationGrant(scope, 'create') &&
		holdsConfirmationGrant(scope, 'delete') &&
		[REQUEST_JOIN, CANCEL_JOIN_REQUEST, LEAVE_GROUP].every((nsid) => holdsRpc(scope, nsid))
	);
}

// ---- a group session ----

/** What a group session's granted scope lets an app do. The host checks the approving member's
 *  roles again at each call, so a role taken away since is still refused then. */
export interface GroupAbilities {
	readMeta: boolean;
	readMembers: boolean;
	editAbout: boolean;
	editConfig: boolean;
	editRules: boolean;
	editRoles: boolean;
	/** Write a membership for someone waiting to join. */
	admit: boolean;
	/** Change a member's roles. */
	assignRoles: boolean;
	/** Delete a membership. */
	removeMembers: boolean;
	/** Write and take back invites in people's inboxes. */
	invite: boolean;
	/** Read back the invites the group sent, with `GroupClient.listInvites` (it reads the invite
	 *  records in each inbox). Not the host's own `listInvites`, which takes no group session at
	 *  0.14.0 though the session's scope names it. */
	listInvites: boolean;
	listJoinRequests: boolean;
	denyJoinRequests: boolean;
	createSpaces: boolean;
	deleteSpaces: boolean;
	/** Change the policy of any of the group's spaces. */
	updateSpaces: boolean;
	uploadPicture: boolean;
}

export function groupAbilities(scope: string, groupDid: string): GroupAbilities {
	const self = groupDid;
	const meta = inGroup(META_SPACE_TYPE, groupDid);
	const members = inGroup(MEMBERS_SPACE_TYPE, groupDid);
	const writes = (space: SpaceRef, collection: string, action: 'create' | 'update' | 'delete') =>
		holdsSpace(scope, { space, self, action, collection });
	const edits = (space: SpaceRef, collection: string) =>
		RECORD_WRITES.every((action) => writes(space, collection, action));
	const any: SpaceRef = { authority: groupDid, type: 'x.any.space', key: 'any' };
	return {
		readMeta: holdsSpace(scope, { space: meta, self, action: 'read' }),
		readMembers: holdsSpace(scope, { space: members, self, action: 'read' }),
		editAbout: writes(meta, ABOUT_COLLECTION, 'update'),
		editConfig: writes(meta, CONFIG_COLLECTION, 'update'),
		editRules: edits(members, RULE_COLLECTION),
		editRoles: edits(members, ROLE_COLLECTION),
		admit: writes(members, MEMBERSHIP_COLLECTION, 'create'),
		assignRoles: writes(members, MEMBERSHIP_COLLECTION, 'update'),
		removeMembers: writes(members, MEMBERSHIP_COLLECTION, 'delete'),
		invite: RECORD_WRITES.every((action) =>
			holdsSpace(scope, {
				space: { authority: '*', type: INBOX_SPACE_TYPE, key: SELF_KEY },
				self,
				action,
				collection: INVITE_COLLECTION
			})
		),
		listInvites: holdsSpace(scope, {
			space: { authority: '*', type: INBOX_SPACE_TYPE, key: SELF_KEY },
			self,
			action: 'read_self'
		}),
		listJoinRequests: holdsRpc(scope, LIST_JOIN_REQUESTS),
		denyJoinRequests: holdsRpc(scope, DENY_JOIN_REQUEST),
		createSpaces: holdsSpace(scope, { space: any, self, manage: 'create' }),
		deleteSpaces: holdsSpace(scope, { space: any, self, manage: 'delete' }),
		updateSpaces: holdsSpace(scope, { space: any, self, manage: 'update' }),
		uploadPicture: holdsBlob(scope, 'image/png')
	};
}

// ---- what a role allows ----

export const GROUP_ACTIONS = [
	'mod.read',
	'mod.resolve',
	'label',
	'invite',
	'admit',
	'eject',
	'role.assign',
	'space.create',
	'space.configure',
	'space.delete',
	'group.configure'
] as const;
/** What the group host's methods ask a member's roles for. */
export type GroupAction = (typeof GROUP_ACTIONS)[number];

/** The actions a list of role permissions grants, as the group host reads them (its `rbac.rs`):
 *  a permission set as the permissions it lists, `authManageAdmin` also `group.configure`. Check
 *  this, not a role's name: a group may rename `admin` or give its powers to another role. */
export function actionsOf(permissions: readonly string[]): Set<GroupAction> {
	const out = new Set<GroupAction>();
	for (const raw of permissions) {
		if (raw === `include:${MANAGE_ADMIN_SET}`) out.add('group.configure');
		for (const token of tokens(raw)) {
			if (token.resource === 'rpc') {
				const methods = values(token, 'lxm');
				if (
					methods.some(
						(m) => m === 'org.atgrp.mod.querySubjects' || m === 'org.atgrp.mod.querySubjectHistory'
					)
				) {
					out.add('mod.read');
				}
				if (methods.includes('org.atgrp.mod.updateSubject')) out.add('mod.resolve');
				continue;
			}
			if (token.resource !== 'space') continue;
			const [type] = values(token, 'spaceType');
			const collections = token.params.getAll('collection');
			const manage = token.params.getAll('manage');
			const granted = token.params.getAll('action');
			const actions = granted.length > 0 ? granted : DEFAULT_ACTIONS;
			const names = (collection: string) =>
				collections.length === 0 || collections.includes('*') || collections.includes(collection);
			if (
				(type === '*' || type === MEMBERS_SPACE_TYPE) &&
				manage.length === 0 &&
				names(MEMBERSHIP_COLLECTION)
			) {
				if (actions.includes('create')) out.add('admit');
				if (actions.includes('update')) out.add('role.assign');
				if (actions.includes('delete')) out.add('eject');
			}
			if (type === INBOX_SPACE_TYPE && collections.includes(INVITE_COLLECTION)) out.add('invite');
			if (type === '*') {
				if (manage.includes('create')) out.add('space.create');
				if (manage.includes('update')) out.add('space.configure');
				if (manage.includes('delete')) out.add('space.delete');
				if (manage.length === 0 && names(LABEL_COLLECTION)) out.add('label');
			}
		}
	}
	return out;
}

type RoleGrant = Pick<GroupRole, 'id' | 'permissions' | 'canAssign'>;

/** Every action a holder of `held` role IDs has across the group, by union: no deny, no order. */
export function memberActions(
	roles: readonly RoleGrant[],
	held: readonly string[]
): Set<GroupAction> {
	return actionsOf(
		roles.filter((role) => held.includes(role.id)).flatMap((role) => role.permissions)
	);
}

/** Whether a holder of `held` may give, take or remove a holder of `roleId`, for `action`: the
 *  role is in the `canAssign` union of their roles that grant the action (`*` is every role). */
export function mayAssign(
	roles: readonly RoleGrant[],
	held: readonly string[],
	roleId: string,
	action: 'admit' | 'role.assign' | 'eject'
): boolean {
	return roles
		.filter((role) => held.includes(role.id) && actionsOf(role.permissions).has(action))
		.some((role) => role.canAssign.includes('*') || role.canAssign.includes(roleId));
}

/** Whether members holding `held` may read a space under `policy`: it is public, or one of their
 *  roles is granted `read`. */
export function mayRead(policy: GroupPolicy, held: readonly string[]): boolean {
	return policy.publicRead || policy.grants.some((g) => g.read && held.includes(g.role));
}

/** Whether members holding `held` are writers of a space under `policy`. */
export function mayWrite(policy: GroupPolicy, held: readonly string[]): boolean {
	return policy.grants.some((g) => g.write && held.includes(g.role));
}
