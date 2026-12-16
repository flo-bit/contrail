// What a group host's own methods (`org.atgrp.internal.*`) answer, read as untrusted input.
import { isDid, isNsid, parseSpaceUri } from './ids.js';
import {
	isCid,
	isHandle,
	parseJoinPolicy,
	parseJoinRequest,
	parsePolicy,
	parseWebsite,
	type GroupPolicy,
	type JoinPolicy,
	type JoinRequest
} from './records.js';
import { GROUP_ACTIONS, type GroupAction } from './scopes.js';

type Raw = Record<string, unknown>;

function object(value: unknown): Raw | null {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null;
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function text(value: unknown, max: number): string | undefined {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed && trimmed.length <= max ? trimmed : undefined;
}

function datetime(value: unknown): string | undefined {
	return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function count(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** A person as a host names them. The handle is the host's reading of their DID document, not
 *  checked here. */
export interface Actor {
	did: string;
	handle?: string;
}

export function parseActor(value: unknown): Actor | null {
	const raw = object(value);
	if (!raw || !isDid(raw.did)) return null;
	return { did: raw.did, ...(isHandle(raw.handle) ? { handle: raw.handle } : {}) };
}

/** A group as a host lists it (`groupViewBasic`). */
export interface HostGroup {
	did: string;
	handle: string;
	/** Only when the caller may read the group's meta space. */
	displayName?: string;
	/** The CID of its picture. */
	avatar?: string;
	website?: string;
	/** Only to its members. */
	memberCount?: number;
}

export function parseHostGroup(value: unknown): HostGroup | null {
	const raw = object(value);
	if (!raw || !isDid(raw.did) || !isHandle(raw.handle)) return null;
	const displayName = text(raw.displayName, 640);
	const website = parseWebsite(raw.website);
	const memberCount = count(raw.memberCount);
	return {
		did: raw.did,
		handle: raw.handle.toLowerCase(),
		...(displayName ? { displayName } : {}),
		...(isCid(raw.avatar) ? { avatar: raw.avatar } : {}),
		...(website ? { website } : {}),
		...(memberCount === undefined ? {} : { memberCount })
	};
}

/** One of the caller's waiting invites, as the host lists them. */
export interface HostInvite {
	group: HostGroup;
	createdAt: string;
	message?: string;
}

export function parseHostInvite(value: unknown): HostInvite | null {
	const raw = object(value);
	const group = parseHostGroup(raw?.group);
	const createdAt = datetime(raw?.createdAt);
	if (!raw || !group || !createdAt) return null;
	const message = text(raw.message, 20_000);
	return { group, createdAt, ...(message ? { message } : {}) };
}

function roleRefs(value: unknown): string[] {
	return list(value)
		.map((entry) => object(entry)?.role)
		.filter((role): role is string => typeof role === 'string' && role.length <= 64);
}

/** An invite the group sent that still waits, as the host lists them for a member who may
 *  invite. */
export interface HostSentInvite {
	/** The invite record's URI, in the invitee's inbox. */
	uri: string;
	invitee: string;
	/** Their handle, where the host could read it. */
	handle?: string;
	createdAt: string;
	expiresAt?: string;
	message?: string;
}

export function parseHostSentInvite(value: unknown): HostSentInvite | null {
	const raw = object(value);
	const createdAt = datetime(raw?.createdAt);
	if (!raw || typeof raw.uri !== 'string' || !isDid(raw.invitee) || !createdAt) return null;
	const expiresAt = datetime(raw.expiresAt);
	const message = text(raw.message, 20_000);
	const handle = parseActor(raw.actor)?.handle;
	return {
		uri: raw.uri,
		invitee: raw.invitee,
		createdAt,
		...(handle ? { handle } : {}),
		...(expiresAt ? { expiresAt } : {}),
		...(message ? { message } : {})
	};
}

function actions(value: unknown): GroupAction[] {
	return list(value).filter((action): action is GroupAction =>
		(GROUP_ACTIONS as readonly unknown[]).includes(action)
	);
}

/** The caller's standing in a group, as its host reads their roles. */
export interface ViewerState {
	member: boolean;
	/** Role IDs. */
	roles: string[];
	/** What the host would let them do: check these, not role names. */
	actions: GroupAction[];
	/** For a member: whether their own confirmation is in the members space. */
	confirmed?: boolean;
	/** Their own waiting request to join, when they are not a member and have one. */
	request?: JoinRequest;
}

export interface HostRole {
	id: string;
	name?: string;
	description?: string;
	default: boolean;
	bot: boolean;
	/** What the host reads the role's grant as; only for callers who may read the members space. */
	actions?: GroupAction[];
	canAssign?: string[];
}

export interface HostSpace {
	uri: string;
	type: string;
	/** Its policy, when the caller may read the space and it is under `org.atgrp.policy`. */
	policy?: GroupPolicy;
}

/** A group in full, as the caller may see it (`getGroup`). Fields the caller may not read are
 *  left out: the profile without the meta space, the rest without the members space. */
export interface HostGroupView {
	did: string;
	handle: string;
	displayName?: string;
	description?: string;
	website?: string;
	/** The CID of its picture. */
	avatar?: string;
	joinPolicy?: JoinPolicy;
	/** Switched off by its admins: nothing in it can be read. */
	deactivated: boolean;
	memberCount?: number;
	rules?: { rkey: string; title: string; text?: string }[];
	/** Absent when the call carried no sign-in. */
	viewer?: ViewerState;
	roles?: HostRole[];
	spaces?: HostSpace[];
	/** Waiting requests, newest first; only for a caller who may admit. */
	joinRequests?: JoinRequest[];
}

export function parseHostGroupView(value: unknown): HostGroupView | null {
	const answer = object(value);
	const raw = object(answer?.group);
	if (!answer || !raw || !isDid(raw.did) || !isHandle(raw.handle)) return null;
	const displayName = text(raw.displayName, 640);
	const description = text(raw.description, 20_000);
	const website = parseWebsite(raw.website);
	const joinPolicy = parseJoinPolicy(raw.joinPolicy);
	const memberCount = count(raw.memberCount);
	const viewer = object(raw.viewer);
	const request = parseJoinRequest(viewer?.request);
	const bindings = new Map<string, Raw>();
	for (const entry of list(answer.bindings)) {
		const binding = object(entry);
		if (binding && typeof binding.role === 'string') bindings.set(binding.role, binding);
	}
	const roles = Array.isArray(answer.roles)
		? answer.roles.flatMap((entry): HostRole[] => {
				const role = object(entry);
				if (!role || typeof role.key !== 'string' || role.key.length > 64) return [];
				const name = text(role.name, 640);
				const about = text(role.description, 20_000);
				const binding = bindings.get(role.key);
				return [
					{
						id: role.key,
						...(name ? { name } : {}),
						...(about ? { description: about } : {}),
						default: role.default === true,
						bot: role.bot === true,
						...(binding
							? { actions: actions(binding.actions), canAssign: roleRefs(binding.canAssign) }
							: {})
					}
				];
			})
		: undefined;
	const spaces = Array.isArray(answer.spaces)
		? answer.spaces.flatMap((entry): HostSpace[] => {
				const space = object(entry);
				if (!space || !parseSpaceUri(space.uri) || !isNsid(space.spaceType)) return [];
				const policy = parsePolicy(space.policy);
				return [{ uri: space.uri as string, type: space.spaceType, ...(policy ? { policy } : {}) }];
			})
		: undefined;
	const rules = Array.isArray(raw.rules)
		? raw.rules.flatMap((entry) => {
				const rule = object(entry);
				const title = text(rule?.title, 1000);
				if (!rule || typeof rule.rkey !== 'string' || !title) return [];
				const body = text(rule.text, 20_000);
				return [{ rkey: rule.rkey, title, ...(body ? { text: body } : {}) }];
			})
		: undefined;
	const joinRequests = Array.isArray(answer.joinRequests)
		? answer.joinRequests.flatMap((entry) => parseJoinRequest(entry) ?? [])
		: undefined;
	return {
		did: raw.did,
		handle: raw.handle.toLowerCase(),
		...(displayName ? { displayName } : {}),
		...(description ? { description } : {}),
		...(website ? { website } : {}),
		...(isCid(raw.avatar) ? { avatar: raw.avatar } : {}),
		...(joinPolicy ? { joinPolicy } : {}),
		deactivated: raw.deactivated === true,
		...(memberCount === undefined ? {} : { memberCount }),
		...(rules ? { rules } : {}),
		...(viewer
			? {
					viewer: {
						member: viewer.member === true,
						roles: roleRefs(viewer.roles),
						actions: actions(viewer.actions),
						...(typeof viewer.accepted === 'boolean' ? { confirmed: viewer.accepted } : {}),
						...(request ? { request } : {})
					}
				}
			: {}),
		...(roles ? { roles } : {}),
		...(spaces ? { spaces } : {}),
		...(joinRequests ? { joinRequests } : {})
	};
}
