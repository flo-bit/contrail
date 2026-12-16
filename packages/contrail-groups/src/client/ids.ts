// Names and addresses, as the Atmosphere Groups spec and the spaces protocol write them. Values
// and pure helpers only.
import { invalidInput } from './errors.js';

/** Where people can read what Atmosphere Groups are. */
export const ATMOSPHERE_GROUPS_URL = 'https://atgrp.org';

/** The group host release these names, limits and methods were checked against. */
export const GROUP_HOST_VERSION = '0.14.0';

// ---- space types ----

/** The group's public face: `about` and `config`. Often readable by anyone. */
export const META_SPACE_TYPE = 'org.atgrp.meta';
/** Roles, memberships, confirmations, rules, the labeler and the space index. Members only. */
export const MEMBERS_SPACE_TYPE = 'org.atgrp.members';
/** Under each person's own DID: where groups write their invites. */
export const INBOX_SPACE_TYPE = 'org.atgrp.inbox';
/** Every space the spec names is keyed `self`. */
export const SELF_KEY = 'self';

// ---- records ----

/** In the group's public repo while its meta space is public; written by its host. */
export const DECLARATION_COLLECTION = 'org.atgrp.declaration';
export const ABOUT_COLLECTION = 'org.atgrp.about';
export const CONFIG_COLLECTION = 'org.atgrp.config';
/** Keyed by role ID. */
export const ROLE_COLLECTION = 'org.atgrp.role';
/** Keyed by the member's DID; written by the group. */
export const MEMBERSHIP_COLLECTION = 'org.atgrp.membership';
/** In the member's own repo in the group's members space. */
export const CONFIRMATION_COLLECTION = 'org.atgrp.confirmation';
export const RULE_COLLECTION = 'org.atgrp.rule';
export const LABELER_COLLECTION = 'org.atgrp.labeler';
/** One entry of the group's space index; maintained by the host. */
export const SPACE_INDEX_COLLECTION = 'org.atgrp.space';
/** In the group's repo in the invitee's inbox space. */
export const INVITE_COLLECTION = 'org.atgrp.invite';
/** Where a host publishes a space's policy, in that space. */
export const SPACE_POLICY_COLLECTION = 'com.atproto.space.policy';
export const LABEL_COLLECTION = 'com.atproto.label.record';

/** The `$type` of a group space's policy. */
export const GROUP_POLICY_TYPE = 'org.atgrp.policy';
/** The `$type` of the policy an inbox is made under. */
export const MEMBERSPACE_POLICY_TYPE = 'com.atproto.memberspace.policy';

/** Roles hosts create by convention. A group may rename or delete either. */
export const ADMIN_ROLE = 'admin';
export const MEMBER_ROLE = 'member';

// ---- methods ----

export const REQUEST_JOIN = 'org.atgrp.requestJoin';
export const CANCEL_JOIN_REQUEST = 'org.atgrp.cancelJoinRequest';
export const LEAVE_GROUP = 'org.atgrp.leaveGroup';
export const LIST_JOIN_REQUESTS = 'org.atgrp.listJoinRequests';
export const DENY_JOIN_REQUEST = 'org.atgrp.denyJoinRequest';

// The reference group host's own methods (`org.atgrp.internal.*`), outside the spec. This package
// targets host 0.14.0 and treats a host without one as failing; there is no fallback.
export const GET_VIEWER = 'org.atgrp.internal.getViewer';
export const REDEEM_INVITE_CODE = 'org.atgrp.internal.redeemInviteCode';
export const CREATE_GROUP = 'org.atgrp.internal.createGroup';
export const GET_ACTOR_GROUPS = 'org.atgrp.internal.getActorGroups';
export const GET_JOIN_REQUEST = 'org.atgrp.internal.getJoinRequest';
export const GET_ACTOR_INVITES = 'org.atgrp.internal.getActorInvites';
export const DECLINE_INVITE = 'org.atgrp.internal.declineInvite';
/** Takes a member's service auth only at host 0.14.0, not a group session: `PersonClient`
 *  calls it, and `GroupClient.listInvites` reads the invite records instead. In the
 *  member-management permission sets all the same. */
export const LIST_INVITES = 'org.atgrp.internal.listInvites';
export const GET_GROUP = 'org.atgrp.internal.getGroup';
export const LIST_MEMBERS = 'org.atgrp.internal.listMembers';
/** The host's index of a group's content spaces: members' records gathered from their own
 *  servers, for a signed-in person the space's policy lets read. */
export const LIST_SPACE_RECORDS = 'org.atgrp.internal.listSpaceRecords';
/** A file in one of a group's content spaces, read by the host from whoever wrote it, for a
 *  signed-in person the space's policy lets read. */
export const GET_SPACE_BLOB = 'org.atgrp.internal.getSpaceBlob';

/** The service a group host's DID document names itself as. */
export const GROUP_HOST_SERVICE_ID = '#atgrp';

/** Who a person's service auth for a group host is for: the host's DID with its service
 *  (`did:web:host.example#atgrp`). A person's server matches an `rpc:` grant's `aud` against
 *  exactly this, so a grant naming one host (`rpc:<method>?aud=did:web:host.example%23atgrp`) and a
 *  grant for any (`aud=*`) both cover it; the bare DID is covered only by `aud=*`. */
export function groupHostAudience(hostDid: string): string {
	return hostDid.includes('#') ? hostDid : `${hostDid}${GROUP_HOST_SERVICE_ID}`;
}

// ---- addresses ----

const DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]{1,2000}[a-zA-Z0-9._-]$/;
const NSID = /^[a-zA-Z]([a-zA-Z0-9-]{0,62})?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,62})?){2,}$/;
const RECORD_KEY = /^[a-zA-Z0-9._:~-]{1,512}$/;

export function isDid(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 2048 && DID.test(value);
}

export function isNsid(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 317 && NSID.test(value);
}

export function isRecordKey(value: unknown): value is string {
	return typeof value === 'string' && RECORD_KEY.test(value) && value !== '.' && value !== '..';
}

/** Throws a local `refused` (`invalid-request`) for anything that is not a DID. */
export function assertDid(value: unknown, what = 'DID'): asserts value is string {
	if (!isDid(value)) throw invalidInput(`not a ${what}`);
}

export interface SpaceRef {
	authority: string;
	type: string;
	key: string;
}

/** `at:space/{authority}/{type}/{key}`. */
export function spaceUri(authority: string, type: string, key: string = SELF_KEY): string {
	return `at:space/${authority}/${type}/${key}`;
}

/** The parts of a space URI; null for anything else, a record URI included. */
export function parseSpaceUri(uri: unknown): SpaceRef | null {
	if (typeof uri !== 'string') return null;
	const match = /^at:space\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri);
	if (!match || !isDid(match[1]) || !isNsid(match[2]) || !isRecordKey(match[3])) return null;
	return { authority: match[1], type: match[2], key: match[3] };
}

/** A space record's URI, in the form `getRecord` returns. */
export function spaceRecordUri(space: string, repo: string, collection: string, rkey: string) {
	return `${space}/${repo}/${collection}/${rkey}`;
}

export interface SpaceRecordRef extends SpaceRef {
	space: string;
	repo: string;
	collection: string;
	rkey: string;
}

export function parseSpaceRecordUri(uri: unknown): SpaceRecordRef | null {
	if (typeof uri !== 'string') return null;
	const match = /^(at:space\/[^/]+\/[^/]+\/[^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri);
	if (!match) return null;
	const space = parseSpaceUri(match[1]);
	if (!space || !isDid(match[2]) || !isNsid(match[3]) || !isRecordKey(match[4])) return null;
	return { ...space, space: match[1], repo: match[2], collection: match[3], rkey: match[4] };
}

export function metaSpaceUri(groupDid: string): string {
	return spaceUri(groupDid, META_SPACE_TYPE);
}

export function membersSpaceUri(groupDid: string): string {
	return spaceUri(groupDid, MEMBERS_SPACE_TYPE);
}

/** A person's own inbox, where groups write invites. */
export function inboxSpaceUri(personDid: string): string {
	return spaceUri(personDid, INBOX_SPACE_TYPE);
}

/** A membership's record key: the member's DID, with a did:web port's `%3A` written as `:`, as
 *  the group host keys it. */
export function membershipRkey(memberDid: string): string {
	return memberDid.replaceAll('%3A', ':');
}

/** The DID a membership's record key is of: a did:web whose host is followed by a port has it
 *  encoded again. */
export function membershipDid(rkey: string): string {
	const match = /^did:web:([^:]+):(\d+)(:.*)?$/.exec(rkey);
	return match ? `did:web:${match[1]}%3A${match[2]}${match[3] ?? ''}` : rkey;
}

/** The group's declaration in its public repo. */
export function declarationUri(groupDid: string): string {
	return `at://${groupDid}/${DECLARATION_COLLECTION}/${SELF_KEY}`;
}

/** The did:web of an origin: its host, with a port's colon encoded. */
export function originDid(origin: string | URL): string {
	return `did:web:${new URL(origin).host.replace(':', '%3A')}`;
}
