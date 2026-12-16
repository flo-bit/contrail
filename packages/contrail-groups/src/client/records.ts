// The spec's records, read as untrusted input: whatever a server or a person sent in, a plain
// checked object or null out. Limits are the lexicons' (lexicons/org/atgrp, host 0.14.0).
import { isDid, isRecordKey, membershipDid, parseSpaceUri, type SpaceRef } from './ids.js';

export const JOIN_POLICIES = ['open', 'approval', 'invite'] as const;
/** `open` admits anyone, `approval` queues a request, `invite` needs an invitation. An invitation
 *  admits its recipient under any policy. */
export type JoinPolicy = (typeof JOIN_POLICIES)[number];

/** What a host takes a group without a readable config to be. */
export const DEFAULT_JOIN_POLICY: JoinPolicy = 'approval';

export const NAME_MAX_GRAPHEMES = 64;
export const NAME_MAX_BYTES = 640;
/** Descriptions, rule texts, and the messages of a join request and an invite. */
export const TEXT_MAX_GRAPHEMES = 2000;
export const TEXT_MAX_BYTES = 20_000;
import { PICTURE_TYPES } from './space/picture.js';

export { PICTURE_TYPES };
export const PICTURE_MAX_BYTES = 2_000_000;
export const ROLE_ID_MIN = 3;
export const ROLE_ID_MAX = 64;
export const ROLES_MAX = 100;
export const PERMISSIONS_MAX = 100;
export const PERMISSION_MAX_LENGTH = 2000;

type Raw = Record<string, unknown>;

function object(value: unknown): Raw | null {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null;
}

const encoder = new TextEncoder();
let segmenter: Intl.Segmenter | undefined;

function graphemes(text: string): number {
	// At most one grapheme per UTF-16 unit, so short strings need no counting.
	segmenter ??= new Intl.Segmenter();
	let count = 0;
	for (const _ of segmenter.segment(text)) count++;
	return count;
}

/** Whether `text` is within a lexicon string's bounds. */
export function withinLimits(text: string, maxGraphemes: number, maxBytes: number): boolean {
	if (text.length > maxBytes) return false;
	if (text.length <= maxGraphemes) return encoder.encode(text).length <= maxBytes;
	return encoder.encode(text).length <= maxBytes && graphemes(text) <= maxGraphemes;
}

function text(value: unknown, maxGraphemes: number, maxBytes: number): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed && withinLimits(trimmed, maxGraphemes, maxBytes) ? trimmed : null;
}

const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function datetime(value: unknown): string | null {
	return typeof value === 'string' && DATETIME.test(value) && !Number.isNaN(Date.parse(value))
		? value
		: null;
}

/** A website: an http or https URL, as hosts require. `null` for none, `undefined` for a value
 *  that is not one. */
export function parseWebsite(value: unknown): string | null | undefined {
	const website = typeof value === 'string' ? value.trim() : '';
	if (!website) return null;
	if (website.length > 2000) return undefined;
	try {
		const url = new URL(website);
		return /^https?:$/.test(url.protocol) ? url.href : undefined;
	} catch {
		return undefined;
	}
}

export function parseJoinPolicy(value: unknown): JoinPolicy | null {
	return (JOIN_POLICIES as readonly unknown[]).includes(value) ? (value as JoinPolicy) : null;
}

/** A CIDv1 as a blob reference writes it: base32, lower case. */
const CID = /^b[a-z2-7]{20,200}$/;

export function isCid(value: unknown): value is string {
	return typeof value === 'string' && CID.test(value);
}

export interface BlobRef {
	cid: string;
	mimeType: string;
	size: number;
}

/** A blob as a record holds one: its CID, type and size. */
export function parseBlob(value: unknown): BlobRef | null {
	const blob = object(value);
	if (!blob || blob.$type !== 'blob') return null;
	const cid = object(blob.ref)?.$link;
	const { mimeType, size } = blob;
	if (!isCid(cid) || typeof mimeType !== 'string' || mimeType.length > 255) return null;
	if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
	return { cid, mimeType, size };
}

/** The blob as a record takes it back. */
export function blobJson(blob: BlobRef): Record<string, unknown> {
	return { $type: 'blob', ref: { $link: blob.cid }, mimeType: blob.mimeType, size: blob.size };
}

export interface GroupAbout {
	displayName: string;
	description?: string;
	/** An http(s) URL. Left out when the record has none, or one that is not. */
	website?: string;
	/** Left out when the record has none, or one that is not a PNG, JPEG or WebP within 2 MB. */
	avatar?: BlobRef;
}

/** `org.atgrp.about`. The record requires `displayName`; one without it reads as no profile. */
export function parseAbout(value: unknown): GroupAbout | null {
	const raw = object(value);
	if (!raw) return null;
	const displayName = text(raw.displayName, NAME_MAX_GRAPHEMES, NAME_MAX_BYTES);
	if (!displayName) return null;
	const description = text(raw.description, TEXT_MAX_GRAPHEMES, TEXT_MAX_BYTES);
	const website = parseWebsite(raw.website);
	const blob = parseBlob(raw.avatar);
	const avatar =
		blob &&
		(PICTURE_TYPES as readonly string[]).includes(blob.mimeType) &&
		blob.size <= PICTURE_MAX_BYTES
			? blob
			: null;
	return {
		displayName,
		...(description ? { description } : {}),
		...(website ? { website } : {}),
		...(avatar ? { avatar } : {})
	};
}

export interface GroupConfig {
	joinPolicy: JoinPolicy;
}

/** `org.atgrp.config`. Null for a record whose join policy is not one this package knows. */
export function parseConfig(value: unknown): GroupConfig | null {
	const joinPolicy = parseJoinPolicy(object(value)?.joinPolicy);
	return joinPolicy ? { joinPolicy } : null;
}

const ROLE_ID = /^[a-z-]+$/;

/** A role ID: lowercase letters and `-`, 3 to 64 of them. */
export function isRoleId(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length >= ROLE_ID_MIN &&
		value.length <= ROLE_ID_MAX &&
		ROLE_ID.test(value)
	);
}

function strings(value: unknown, max: number, maxLength: number): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === 'string' && item.length > 0)
		.filter((item) => item.length <= maxLength)
		.slice(0, max);
}

export interface GroupRole {
	/** The record's key. */
	id: string;
	/** Defaults to the ID. */
	displayName?: string;
	description?: string;
	/** Granted to members admitted through `requestJoin`. */
	default: boolean;
	/** Holders are bots: accounts that act on their own. */
	bot: boolean;
	/** Group-wide permissions, in OAuth permission syntax. */
	permissions: string[];
	/** IDs of roles holders may assign; `*` for every role. */
	canAssign: string[];
}

/** `org.atgrp.role`, keyed by its ID. */
export function parseRole(rkey: unknown, value: unknown): GroupRole | null {
	const raw = object(value);
	if (!raw || !isRoleId(rkey)) return null;
	const displayName = text(raw.displayName, NAME_MAX_GRAPHEMES, NAME_MAX_BYTES);
	const description = text(raw.description, TEXT_MAX_GRAPHEMES, TEXT_MAX_BYTES);
	return {
		id: rkey,
		...(displayName ? { displayName } : {}),
		...(description ? { description } : {}),
		default: raw.default === true,
		bot: raw.bot === true,
		permissions: strings(raw.permissions, PERMISSIONS_MAX, PERMISSION_MAX_LENGTH),
		canAssign: strings(raw.canAssign, ROLES_MAX, 512)
	};
}

export interface GroupMembership {
	/** The member, from the record's key. */
	did: string;
	/** Role IDs. Hosts keep `member` among them. */
	roles: string[];
	createdAt: string;
}

/** `org.atgrp.membership`, keyed by the member's DID. */
export function parseMembership(rkey: unknown, value: unknown): GroupMembership | null {
	const raw = object(value);
	if (!raw || typeof rkey !== 'string') return null;
	const did = membershipDid(rkey);
	const createdAt = datetime(raw.createdAt);
	if (!isDid(did) || !createdAt || !Array.isArray(raw.roles)) return null;
	const roles = raw.roles.filter((role): role is string => isRecordKey(role)).slice(0, ROLES_MAX);
	return { did, roles: [...new Set(roles)], createdAt };
}

export interface GroupConfirmation {
	createdAt: string;
}

/** `org.atgrp.confirmation`: the member's side of a membership. */
export function parseConfirmation(value: unknown): GroupConfirmation | null {
	const createdAt = datetime(object(value)?.createdAt);
	return createdAt ? { createdAt } : null;
}

export interface GroupRule {
	rkey: string;
	title: string;
	text: string;
	/** Display order, ascending. */
	order?: number;
}

/** `org.atgrp.rule`. */
export function parseRule(rkey: unknown, value: unknown): GroupRule | null {
	const raw = object(value);
	if (!raw || !isRecordKey(rkey)) return null;
	const title = text(raw.title, NAME_MAX_GRAPHEMES, NAME_MAX_BYTES);
	const body = text(raw.text, TEXT_MAX_GRAPHEMES, TEXT_MAX_BYTES);
	if (!title || !body) return null;
	const order =
		typeof raw.order === 'number' && Number.isSafeInteger(raw.order) && raw.order >= 0
			? raw.order
			: undefined;
	return { rkey, title, text: body, ...(order === undefined ? {} : { order }) };
}

/** Rules in display order: by `order`, those without one last, then by key. */
export function sortRules<T extends Pick<GroupRule, 'order' | 'rkey'>>(rules: readonly T[]): T[] {
	const order = (rule: T) => rule.order ?? Number.MAX_SAFE_INTEGER;
	return [...rules].sort((a, b) => order(a) - order(b) || (a.rkey < b.rkey ? -1 : 1));
}

export interface GroupInvite {
	createdAt: string;
	expiresAt?: string;
	message?: string;
}

/** `org.atgrp.invite`. */
export function parseInvite(value: unknown): GroupInvite | null {
	const raw = object(value);
	const createdAt = datetime(raw?.createdAt);
	if (!raw || !createdAt) return null;
	const expiresAt = datetime(raw.expiresAt);
	const message = text(raw.message, TEXT_MAX_GRAPHEMES, TEXT_MAX_BYTES);
	return { createdAt, ...(expiresAt ? { expiresAt } : {}), ...(message ? { message } : {}) };
}

/** Whether an invite has lapsed at `now`. */
export function inviteExpired(invite: Pick<GroupInvite, 'expiresAt'>, now: Date = new Date()) {
	return invite.expiresAt !== undefined && Date.parse(invite.expiresAt) <= now.getTime();
}

export interface PolicyGrant {
	/** A role's ID. */
	role: string;
	/** Members with the role may read the space. */
	read: boolean;
	/** Members with the role are in the space's writer set. */
	write: boolean;
	/** Permissions for acting as the group in this space. */
	permissions: string[];
}

export interface GroupPolicy {
	/** Anyone may read the space. */
	publicRead: boolean;
	/** Left out of the group's space index. */
	unlisted: boolean;
	/** At most one per role. */
	grants: PolicyGrant[];
}

/** `org.atgrp.policy`: null for a policy of any other type, or one that is no object. */
export function parsePolicy(value: unknown): GroupPolicy | null {
	const raw = object(value);
	if (!raw) return null;
	if (raw.$type !== undefined && raw.$type !== 'org.atgrp.policy') return null;
	if (!Array.isArray(raw.grants)) return null;
	const grants: PolicyGrant[] = [];
	for (const entry of raw.grants.slice(0, ROLES_MAX)) {
		const grant = object(entry);
		if (!grant || !isRecordKey(grant.role)) continue;
		if (grants.some((g) => g.role === grant.role)) continue;
		grants.push({
			role: grant.role,
			read: grant.read === true,
			write: grant.write === true,
			permissions: strings(grant.permissions, PERMISSIONS_MAX, PERMISSION_MAX_LENGTH)
		});
	}
	return { publicRead: raw.publicRead === true, unlisted: raw.unlisted === true, grants };
}

/** The policy as `createSpace` and `updateSpace` take it. */
export function policyJson(policy: GroupPolicy): Record<string, unknown> {
	return {
		$type: 'org.atgrp.policy',
		publicRead: policy.publicRead,
		unlisted: policy.unlisted,
		grants: policy.grants.map((grant) => ({
			role: grant.role,
			read: grant.read,
			write: grant.write,
			...(grant.permissions.length ? { permissions: grant.permissions } : {})
		}))
	};
}

/** The `com.atproto.space.policy` record a host publishes in a space: the group policy inside
 *  it, or null when the space is under another kind of policy. */
export function parsePublishedPolicy(value: unknown): GroupPolicy | null {
	const policy = object(object(value)?.policy);
	return policy?.$type === 'org.atgrp.policy' ? parsePolicy(policy) : null;
}

export interface SpaceIndexEntry {
	/** The space's URI. */
	space: string;
	ref: SpaceRef;
	createdAt: string;
}

/** `org.atgrp.space`: one entry of the group's space index. */
export function parseSpaceIndexEntry(value: unknown): SpaceIndexEntry | null {
	const raw = object(value);
	const ref = parseSpaceUri(raw?.space);
	const createdAt = datetime(raw?.createdAt);
	return raw && ref && createdAt ? { space: raw.space as string, ref, createdAt } : null;
}

/** `org.atgrp.declaration`: an empty record that says "this account is a group". */
export function parseDeclaration(value: unknown): Record<string, never> | null {
	return object(value) ? {} : null;
}

export interface JoinRequest {
	/** Who asks. */
	member: string;
	createdAt: string;
	message?: string;
	/** Their handle, where the host could read it. Not checked against their DID document. */
	handle?: string;
}

/** `org.atgrp.defs#joinRequest`, as a host lists them. */
export function parseJoinRequest(value: unknown): JoinRequest | null {
	const raw = object(value);
	const createdAt = datetime(raw?.createdAt);
	if (!raw || !isDid(raw.member) || !createdAt) return null;
	const message = text(raw.message, TEXT_MAX_GRAPHEMES, TEXT_MAX_BYTES);
	const handle = object(raw.actor)?.handle;
	return {
		member: raw.member,
		createdAt,
		...(message ? { message } : {}),
		...(isHandle(handle) ? { handle } : {})
	};
}

const HANDLE =
	/^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

export function isHandle(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 253 && HANDLE.test(value);
}
