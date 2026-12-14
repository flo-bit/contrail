// Acting as the group: an authenticated session on the group's own account, which an app gets
// when a member approves it at the group host (the two-sided OAuth flow; with
// `@svelte-atproto/oauth`, a delegated session). This package never does OAuth. The host narrows
// the session to what the approving member's roles allow, and checks those roles again at every
// call, so anything here can be refused `no-permission` after a role change.
//
// Roles, memberships, rules, `about` and `config` are ordinary records in the group's own repo in
// its meta and members spaces, written with `com.atproto.space.*`. Join requests and the list of
// sent invites are the host's private state, behind its own methods.
import { CODEC_DCBOR, fromString, toString as cidString } from '@atcute/cid';
import type { Context } from './context.js';
import { GroupsError, invalidAnswer, invalidInput } from './errors.js';
import {
	ABOUT_COLLECTION,
	CONFIG_COLLECTION,
	DENY_JOIN_REQUEST,
	GROUP_POLICY_TYPE,
	INBOX_SPACE_TYPE,
	INVITE_COLLECTION,
	LIST_JOIN_REQUESTS,
	MEMBER_ROLE,
	MEMBERS_SPACE_TYPE,
	MEMBERSHIP_COLLECTION,
	META_SPACE_TYPE,
	ROLE_COLLECTION,
	RULE_COLLECTION,
	SELF_KEY,
	SPACE_POLICY_COLLECTION,
	assertDid,
	inboxSpaceUri,
	isNsid,
	isRecordKey,
	membershipRkey,
	membersSpaceUri,
	metaSpaceUri,
	parseSpaceRecordUri,
	parseSpaceUri
} from './ids.js';
import {
	deleteOwnRecord,
	getOwnRecord,
	listOwnRecords,
	updateOwnRecord,
	uploadOwnBlob,
	writeOwnRecord,
	type SessionIo
} from './space/repo.js';
import { metaOf, type GroupMeta } from './meta.js';
import {
	NAME_MAX_BYTES,
	NAME_MAX_GRAPHEMES,
	PERMISSIONS_MAX,
	PICTURE_MAX_BYTES,
	PICTURE_TYPES,
	ROLES_MAX,
	TEXT_MAX_BYTES,
	TEXT_MAX_GRAPHEMES,
	blobJson,
	inviteExpired,
	isRoleId,
	parseBlob,
	parseInvite,
	parseJoinPolicy,
	parseJoinRequest,
	parseMembership,
	parsePolicy,
	parseRole,
	parseRule,
	parseWebsite,
	policyJson,
	withinLimits,
	type BlobRef,
	type GroupInvite,
	type GroupMembership,
	type GroupPolicy,
	type GroupRole,
	type GroupRule,
	type JoinPolicy,
	type JoinRequest,
} from './records.js';
import { sessionXrpc, type AccountSession } from './session.js';

/** Changes to `about`. A field left out stays as it is; `null` clears it. */
export interface AboutChanges {
	displayName?: string;
	description?: string | null;
	website?: string | null;
	/** A blob from `uploadPicture`, or null for none. */
	avatar?: BlobRef | null;
}

export interface RoleInput {
	displayName?: string | null;
	description?: string | null;
	default?: boolean;
	bot?: boolean;
	/** Group-wide permissions, in OAuth permission syntax. The member approving the session must
	 *  hold each one added (`permission-not-held` otherwise). */
	permissions?: string[];
	/** IDs of roles holders may assign; `*` for every role. */
	canAssign?: string[];
}

export interface RuleInput {
	title: string;
	text: string;
	order?: number;
}

export interface Page<T> {
	items: T[];
	/** For the next page; absent on the last. */
	cursor?: string;
}

/** An invite the group has sent that still waits. */
export interface SentInvite extends GroupInvite {
	/** The invite record's URI, in the invitee's inbox: what `revokeInvite` takes. */
	uri: string;
	invitee: string;
	expired: boolean;
}

export interface SentInviteResult {
	/** The invite record's URI, in the invitee's inbox: what `revokeInvite` takes. */
	uri: string;
	rkey: string;
	/** An invite to this person was waiting already, and is the one answered: nothing was
	 *  written, and its message and expiry are the earlier ones. */
	alreadyWaiting: boolean;
}

export interface GroupClient {
	readonly did: string;

	// ---- join requests (the host's private state) ----
	/** Waiting requests, newest first. */
	listJoinRequests(options?: { limit?: number; cursor?: string }): Promise<Page<JoinRequest>>;
	/** Lets someone who asked in, by writing their membership. `roles` default to the group's
	 *  default roles; `member` is always among them. Refused `request-not-found` for someone who
	 *  has not asked, `already-exists` for a member, `not-assignable` for a role the approving
	 *  member may not give. */
	admit(memberDid: string, options?: { roles?: string[] }): Promise<GroupMembership>;
	/** Turns a request down; the person may ask again. Refused `request-not-found`. */
	denyJoinRequest(memberDid: string): Promise<void>;

	// ---- members ----
	/** Replaces a member's roles (`member` is kept). Refused `record-not-found` for a non-member,
	 *  `not-assignable`, `last-admin`. */
	setMemberRoles(memberDid: string, roles: string[]): Promise<GroupMembership>;
	/** Puts a member out by deleting their membership. Refused `not-assignable`, `last-admin`. */
	removeMember(memberDid: string): Promise<void>;

	// ---- invites ----
	/** Invites someone by writing an invite into their inbox space. A group has one waiting invite
	 *  per person: inviting again answers with the one that waits. Refused `invalid-request` for a
	 *  member or an expiry in the past. The invitee's inbox need not exist: the host keeps its own
	 *  list, and `requestJoin` redeems from that. */
	invite(
		personDid: string,
		options?: { message?: string; expiresAt?: Date | string }
	): Promise<SentInviteResult>;
	/** Takes an invite back, by its record URI (from `invite` or `listInvites`). Refused
	 *  `invite-not-found`. */
	revokeInvite(inviteUri: string): Promise<void>;
	/** The group's invites that still wait, newest first, read from the group's own records in
	 *  each inbox it wrote in: one request per invitee, at most `max` of them (default 200). An
	 *  expired invite stays listed, marked, until the host sweeps it (within the hour). */
	listInvites(options?: { max?: number }): Promise<{ invites: SentInvite[]; cutOff: boolean }>;

	// ---- roles ----
	/** Refused `already-exists`, `permission-not-held`, `not-assignable`. */
	createRole(id: string, role?: RoleInput): Promise<GroupRole>;
	/** Changes the fields given; the rest stay. Refused `record-not-found`. */
	updateRole(id: string, changes: RoleInput): Promise<GroupRole>;
	/** Refused `role-in-use` while someone holds it. */
	deleteRole(id: string): Promise<void>;

	// ---- rules ----
	createRule(rule: RuleInput): Promise<GroupRule>;
	updateRule(rkey: string, rule: RuleInput): Promise<GroupRule>;
	deleteRule(rkey: string): Promise<void>;

	// ---- about and config ----
	updateAbout(changes: AboutChanges): Promise<GroupMeta>;
	setJoinPolicy(joinPolicy: JoinPolicy): Promise<void>;
	/** Uploads a picture for `updateAbout({ avatar })`: PNG, JPEG or WebP, 2 MB at most. A blob no
	 *  record takes within a day is swept by the host. */
	uploadPicture(bytes: Uint8Array | Blob, mimeType?: string): Promise<BlobRef>;

	// ---- spaces ----
	/** Makes a space of `spaceType` under `policy`; the key defaults to `self`. Refused
	 *  `already-exists`. A member's PDS lets an app use the space only once it can resolve the
	 *  type's published space lexicon. */
	createSpace(spaceType: string, policy: GroupPolicy, options?: { key?: string }): Promise<string>;
	/** A space's policy; null when the space is under a baseline atproto policy, not a group one. */
	getSpacePolicy(space: string): Promise<GroupPolicy | null>;
	/** Replaces a space's policy whole. Refused `members-space-fixed` for a members policy that
	 *  takes `read` or `write` from `member` or makes it public. */
	setSpacePolicy(space: string, policy: GroupPolicy): Promise<void>;
	/** Ends a space. `meta` and `members` are never deleted (`no-permission`). Members' own
	 *  records stay in their repos. */
	deleteSpace(space: string): Promise<void>;

	// ---- the group's public repo ----
	/** Puts a record in the group's public repo (not a space): something anyone may read, such as
	 *  an app's own record about the group. Needs `groupRepoWriteScope(collection)`.
	 *  Omit options for an unconditional put. `swapRecord` requires that exact record CID,
	 *  or absence for null. A mismatch is refused `invalid-swap`, never retried. */
	putPublicRecord(
		collection: string,
		rkey: string,
		record: Record<string, unknown>,
		options?: { swapRecord: string | null }
	): Promise<{ uri: string; cid: string }>;
	/** Deletes one; a record that is not there is no error. */
	deletePublicRecord(collection: string, rkey: string): Promise<void>;
}

function checkText(value: string, what: string, name = false): string {
	const trimmed = value.trim();
	const ok = name
		? withinLimits(trimmed, NAME_MAX_GRAPHEMES, NAME_MAX_BYTES)
		: withinLimits(trimmed, TEXT_MAX_GRAPHEMES, TEXT_MAX_BYTES);
	if (!trimmed || !ok) throw invalidInput(`${what} is empty or too long`);
	return trimmed;
}

function checkRoles(roles: readonly string[]): string[] {
	if (roles.length > ROLES_MAX || !roles.every(isRoleId))
		throw invalidInput('not a list of role IDs');
	return [...new Set([MEMBER_ROLE, ...roles])];
}

function checkPolicy(policy: GroupPolicy): Record<string, unknown> {
	const parsed = parsePolicy(policyJson(policy));
	if (!parsed || parsed.grants.length !== policy.grants.length) {
		throw invalidInput('the policy has a grant without a role, or two for one role');
	}
	return policyJson(parsed);
}

const clampLimit = (limit: number | undefined) =>
	String(Math.min(100, Math.max(1, Math.trunc(limit ?? 50))));

/** `origin` is the group's host, as already checked, where reads with the group's credential go
 *  whatever its DID document says now; without it, the group's document is asked. */
export function createGroupClient(
	context: Context,
	session: AccountSession,
	options: { origin?: string } = {}
): GroupClient {
	assertDid(session.did, "group's DID");
	const { transport } = context;
	const did = session.did;
	const io: SessionIo = { session, context: 'group-session', limits: transport };
	const meta = metaSpaceUri(did);
	const members = membersSpaceUri(did);
	const call = (nsid: string, request: { query?: Record<string, string>; body?: unknown }) =>
		sessionXrpc(session, nsid, request, 'group-session', transport);

	function ownSpace(space: string) {
		const ref = parseSpaceUri(space);
		if (!ref || ref.authority !== did) throw invalidInput("not one of this group's spaces");
		return ref;
	}

	async function listAll<T>(
		space: string,
		collection: string,
		parse: (rkey: string, value: unknown) => T | null
	) {
		const { records } = await listOwnRecords(io, space, collection);
		return records.flatMap((record) => parse(record.rkey, record.value) ?? []);
	}

	async function membership(memberDid: string): Promise<GroupMembership | null> {
		assertDid(memberDid, "member's DID");
		const rkey = membershipRkey(memberDid);
		const found = await getOwnRecord(io, members, MEMBERSHIP_COLLECTION, rkey);
		return found ? parseMembership(rkey, found.value) : null;
	}

	async function defaultRoles(): Promise<string[]> {
		const roles = await listAll(members, ROLE_COLLECTION, parseRole);
		const marked = roles.filter((role) => role.default).map((role) => role.id);
		return marked.length ? marked : [MEMBER_ROLE];
	}

	function roleRecord(role: Omit<GroupRole, 'id'>): Record<string, unknown> {
		if (role.permissions.length > PERMISSIONS_MAX || role.canAssign.length > ROLES_MAX) {
			throw invalidInput('too many permissions or assignable roles');
		}
		return {
			...(role.displayName
				? { displayName: checkText(role.displayName, 'displayName', true) }
				: {}),
			...(role.description ? { description: checkText(role.description, 'description') } : {}),
			default: role.default,
			bot: role.bot,
			permissions: role.permissions,
			canAssign: role.canAssign
		};
	}

	function ruleRecord(rule: RuleInput): Record<string, unknown> {
		if (rule.order !== undefined && (!Number.isSafeInteger(rule.order) || rule.order < 0)) {
			throw invalidInput('order is a whole number, zero or more');
		}
		return {
			title: checkText(rule.title, 'title', true),
			text: checkText(rule.text, 'text'),
			...(rule.order === undefined ? {} : { order: rule.order })
		};
	}

	async function readMeta(): Promise<GroupMeta> {
		// The policy as the host publishes it in the space: a record of the group's own, like the
		// other two.
		const [about, config, policy] = await Promise.all([
			getOwnRecord(io, meta, ABOUT_COLLECTION, SELF_KEY),
			getOwnRecord(io, meta, CONFIG_COLLECTION, SELF_KEY),
			getOwnRecord(io, meta, SPACE_POLICY_COLLECTION, SELF_KEY)
		]);
		return metaOf(did, about?.value, config?.value, policy?.value);
	}

	return {
		did,

		async listJoinRequests({ limit, cursor } = {}) {
			const data = await call(LIST_JOIN_REQUESTS, {
				query: { group: did, limit: clampLimit(limit), ...(cursor ? { cursor } : {}) }
			});
			const listed = Array.isArray(data.requests) ? data.requests : [];
			return {
				items: listed.flatMap((entry) => parseJoinRequest(entry) ?? []),
				...(typeof data.cursor === 'string' && data.cursor ? { cursor: data.cursor } : {})
			};
		},

		async admit(memberDid, { roles } = {}) {
			assertDid(memberDid, "member's DID");
			const held = roles ? checkRoles(roles) : checkRoles(await defaultRoles());
			const createdAt = new Date().toISOString();
			// A create, so someone who is a member already is not silently given other roles.
			await writeOwnRecord(
				io,
				'create',
				members,
				MEMBERSHIP_COLLECTION,
				membershipRkey(memberDid),
				{
					roles: held,
					createdAt
				}
			);
			return { did: memberDid, roles: held, createdAt };
		},

		async denyJoinRequest(memberDid) {
			assertDid(memberDid, "member's DID");
			await call(DENY_JOIN_REQUEST, { body: { group: did, member: memberDid } });
		},

		async setMemberRoles(memberDid, roles) {
			assertDid(memberDid, "member's DID");
			const held = checkRoles(roles);
			const current = await membership(memberDid);
			if (!current) {
				throw new GroupsError('refused', 'not a member', {
					reason: 'record-not-found',
					source: 'local'
				});
			}
			// An update, never a create: writing a membership for a non-member would admit them.
			await updateOwnRecord(io, members, MEMBERSHIP_COLLECTION, membershipRkey(memberDid), {
				roles: held,
				createdAt: current.createdAt
			});
			return { ...current, roles: held };
		},

		async removeMember(memberDid) {
			assertDid(memberDid, "member's DID");
			await deleteOwnRecord(io, members, MEMBERSHIP_COLLECTION, membershipRkey(memberDid));
		},

		async invite(personDid, { message, expiresAt } = {}) {
			assertDid(personDid, "invitee's DID");
			const expires = expiresAt === undefined ? undefined : new Date(expiresAt);
			if (expires && (Number.isNaN(expires.getTime()) || expires.getTime() <= Date.now())) {
				throw invalidInput('expiresAt is a time to come');
			}
			const record = {
				createdAt: new Date().toISOString(),
				...(expires ? { expiresAt: expires.toISOString() } : {}),
				...(message?.trim() ? { message: checkText(message, 'message') } : {})
			};
			// A key of our own, so an answer at another key is known to be an invite that waited.
			const rkey = nextTid();
			const written = await writeOwnRecord(
				io,
				'create',
				inboxSpaceUri(personDid),
				INVITE_COLLECTION,
				rkey,
				record
			);
			return { uri: written.uri, rkey: written.rkey, alreadyWaiting: written.rkey !== rkey };
		},

		async revokeInvite(inviteUri) {
			const ref = parseSpaceRecordUri(inviteUri);
			if (!ref || ref.repo !== did || ref.collection !== INVITE_COLLECTION) {
				throw invalidInput("not one of this group's invites");
			}
			await deleteOwnRecord(io, ref.space, INVITE_COLLECTION, ref.rkey);
		},

		async listInvites({ max = 200 } = {}) {
			// The host's own `listInvites` takes only a member's service auth, not a group session
			// (0.14.0), so the invites are read where they are: the group's own repo in each inbox it
			// wrote in. An invite redeemed, declined or taken back is deleted, so what is there waits.
			const nsid = 'com.atproto.space.listSpaces';
			const inboxes: string[] = [];
			let cursor: string | undefined;
			let cutOff = false;
			for (;;) {
				const data = await call(nsid, {
					query: { spaceType: INBOX_SPACE_TYPE, limit: '100', ...(cursor ? { cursor } : {}) }
				});
				const listed = Array.isArray(data.spaces) ? data.spaces : [];
				for (const entry of listed) {
					const space = (entry as { space?: unknown } | null)?.space;
					const ref = parseSpaceUri(space);
					if (ref?.type === INBOX_SPACE_TYPE && ref.key === SELF_KEY) inboxes.push(space as string);
				}
				const next = typeof data.cursor === 'string' && data.cursor ? data.cursor : undefined;
				if (inboxes.length >= max) {
					cutOff = inboxes.length > max || next !== undefined;
					inboxes.length = max;
					break;
				}
				if (!next || next === cursor || listed.length === 0) break;
				cursor = next;
			}
			const invites: SentInvite[] = [];
			// A few inboxes at a time: each is one request to the host.
			for (let at = 0; at < inboxes.length; at += 8) {
				await Promise.all(
					inboxes.slice(at, at + 8).map(async (space) => {
						const { records } = await listOwnRecords(io, space, INVITE_COLLECTION, 5);
						for (const record of records) {
							const invite = parseInvite(record.value);
							if (!invite) continue;
							invites.push({
								...invite,
								uri: record.uri,
								invitee: parseSpaceUri(space)!.authority,
								expired: inviteExpired(invite)
							});
						}
					})
				);
			}
			invites.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
			return { invites, cutOff };
		},

		async createRole(id, input = {}) {
			if (!isRoleId(id)) throw invalidInput('a role ID is 3 to 64 lowercase letters and -');
			const role = {
				...(input.displayName ? { displayName: input.displayName } : {}),
				...(input.description ? { description: input.description } : {}),
				default: input.default === true,
				bot: input.bot === true,
				permissions: input.permissions ?? [],
				canAssign: input.canAssign ?? []
			};
			await writeOwnRecord(io, 'create', members, ROLE_COLLECTION, id, roleRecord(role));
			return { id, ...role };
		},

		async updateRole(id, changes) {
			if (!isRoleId(id)) throw invalidInput('a role ID is 3 to 64 lowercase letters and -');
			const found = await getOwnRecord(io, members, ROLE_COLLECTION, id);
			const current = found ? parseRole(id, found.value) : null;
			if (!current) {
				throw new GroupsError('refused', 'no such role', {
					reason: 'record-not-found',
					source: 'local'
				});
			}
			const { id: _, ...rest } = current;
			const text = (change: string | null | undefined, was: string | undefined) =>
				change === undefined ? was : (change ?? undefined);
			const displayName = text(changes.displayName, current.displayName);
			const description = text(changes.description, current.description);
			const next = {
				...rest,
				displayName,
				description,
				default: changes.default ?? current.default,
				bot: changes.bot ?? current.bot,
				permissions: changes.permissions ?? current.permissions,
				canAssign: changes.canAssign ?? current.canAssign
			};
			await updateOwnRecord(io, members, ROLE_COLLECTION, id, roleRecord(next));
			const { displayName: name, description: about, ...kept } = next;
			return {
				id,
				...kept,
				...(name ? { displayName: name } : {}),
				...(about ? { description: about } : {})
			};
		},

		deleteRole(id) {
			if (!isRoleId(id)) throw invalidInput('a role ID is 3 to 64 lowercase letters and -');
			return deleteOwnRecord(io, members, ROLE_COLLECTION, id);
		},

		async createRule(rule) {
			const record = ruleRecord(rule);
			const written = await writeOwnRecord(
				io,
				'create',
				members,
				RULE_COLLECTION,
				undefined,
				record
			);
			return parsed(parseRule(written.rkey, record), 'com.atproto.space.createRecord');
		},

		async updateRule(rkey, rule) {
			if (!isRecordKey(rkey)) throw invalidInput('not a record key');
			const record = ruleRecord(rule);
			await updateOwnRecord(io, members, RULE_COLLECTION, rkey, record);
			return parsed(parseRule(rkey, record), 'com.atproto.space.applyWrites');
		},

		deleteRule(rkey) {
			if (!isRecordKey(rkey)) throw invalidInput('not a record key');
			return deleteOwnRecord(io, members, RULE_COLLECTION, rkey);
		},

		async updateAbout(changes) {
			const found = await getOwnRecord(io, meta, ABOUT_COLLECTION, SELF_KEY);
			// Fields this package does not know are kept as they are.
			const record: Record<string, unknown> = { ...(found?.value ?? {}) };
			delete record.$type;
			if (changes.displayName !== undefined) {
				record.displayName = checkText(changes.displayName, 'displayName', true);
			}
			if (typeof record.displayName !== 'string' || !record.displayName) {
				throw invalidInput('a group needs a displayName');
			}
			if (changes.description !== undefined) {
				if (changes.description?.trim())
					record.description = checkText(changes.description, 'description');
				else delete record.description;
			}
			if (changes.website !== undefined) {
				const website = parseWebsite(changes.website);
				if (website === undefined) throw invalidInput('website is an http or https URL');
				if (website) record.website = website;
				else delete record.website;
			}
			if (changes.avatar !== undefined) {
				if (changes.avatar === null) delete record.avatar;
				else {
					const blob = parseBlob(blobJson(changes.avatar));
					if (
						!blob ||
						!(PICTURE_TYPES as readonly string[]).includes(blob.mimeType) ||
						blob.size > PICTURE_MAX_BYTES
					) {
						throw invalidInput('the picture is a PNG, JPEG or WebP of 2 MB at most');
					}
					record.avatar = blobJson(blob);
				}
			}
			await writeOwnRecord(io, 'put', meta, ABOUT_COLLECTION, SELF_KEY, record);
			return readMeta();
		},

		async setJoinPolicy(joinPolicy) {
			if (!parseJoinPolicy(joinPolicy)) throw invalidInput('not a join policy');
			const found = await getOwnRecord(io, meta, CONFIG_COLLECTION, SELF_KEY);
			const record: Record<string, unknown> = { ...(found?.value ?? {}), joinPolicy };
			delete record.$type;
			await writeOwnRecord(io, 'put', meta, CONFIG_COLLECTION, SELF_KEY, record);
		},

		async uploadPicture(bytes, mimeType) {
			const type = mimeType ?? (bytes instanceof Blob ? bytes.type : '');
			if (!(PICTURE_TYPES as readonly string[]).includes(type)) {
				throw invalidInput('the picture is a PNG, JPEG or WebP of 2 MB at most');
			}
			// The answer is checked against the bytes sent: their CID and size.
			return uploadOwnBlob(io, bytes, type, PICTURE_MAX_BYTES);
		},

		async createSpace(spaceType, policy, { key = SELF_KEY } = {}) {
			if (!isNsid(spaceType) || !isRecordKey(key)) throw invalidInput('not a space type and key');
			if (spaceType === META_SPACE_TYPE || spaceType === MEMBERS_SPACE_TYPE) {
				throw invalidInput('a group has its meta and members spaces already');
			}
			const nsid = 'com.atproto.space.createSpace';
			const data = await call(nsid, {
				body: { spaceType, skey: key, policy: checkPolicy(policy) }
			});
			if (typeof data.space !== 'string' || !parseSpaceUri(data.space))
				throw invalidAnswer(nsid, 'no space');
			return data.space;
		},

		async getSpacePolicy(space) {
			ownSpace(space);
			const data = await call('com.atproto.space.getSpace', { query: { space } });
			const policy = data.policy as { $type?: unknown } | undefined;
			return policy?.$type === GROUP_POLICY_TYPE ? parsePolicy(policy) : null;
		},

		async setSpacePolicy(space, policy) {
			ownSpace(space);
			await call('com.atproto.space.updateSpace', { body: { space, policy: checkPolicy(policy) } });
		},

		async deleteSpace(space) {
			ownSpace(space);
			await call('com.atproto.space.deleteSpace', { body: { space } });
		},

		async putPublicRecord(collection, rkey, record, options) {
			if (!isNsid(collection) || !isRecordKey(rkey)) throw invalidInput('not a collection and key');
			const nsid = 'com.atproto.repo.putRecord';
			const body: Record<string, unknown> = {
				repo: did,
				collection,
				rkey,
				record: { $type: collection, ...record }
			};
			if (arguments.length > 3) {
				const swap = options?.swapRecord;
				if (swap !== null && !isRecordCid(swap)) throw invalidInput('not a record CID or null');
				body.swapRecord = swap;
			}
			const data = await call(nsid, { body });
			if (typeof data.uri !== 'string' || typeof data.cid !== 'string') {
				throw invalidAnswer(nsid, 'no uri or cid');
			}
			return { uri: data.uri, cid: data.cid };
		},

		async deletePublicRecord(collection, rkey) {
			if (!isNsid(collection) || !isRecordKey(rkey)) throw invalidInput('not a collection and key');
			await call('com.atproto.repo.deleteRecord', { body: { repo: did, collection, rkey } });
		},
	};
}

function isRecordCid(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	try {
		const cid = fromString(value);
		return cid.codec === CODEC_DCBOR && cidString(cid) === value;
	} catch {
		return false;
	}
}

function parsed<T>(value: T | null, nsid: string): T {
	if (value === null) throw invalidAnswer(nsid, 'not what was written');
	return value;
}

const TID_CHARS = '234567abcdefghijklmnopqrstuvwxyz';
let lastTid = 0;

/** A record key as atproto makes one: microseconds since 1970 and a clock ID, in sortable
 *  base32. Never the same twice in one process. */
export function nextTid(): string {
	lastTid = Math.max(Date.now() * 1000, lastTid + 1);
	let n = BigInt(lastTid) * 1024n + BigInt(Math.floor(Math.random() * 1024));
	let out = '';
	for (let i = 0; i < 13; i++) {
		out = TID_CHARS[Number(n % 32n)] + out;
		n /= 32n;
	}
	return out;
}
