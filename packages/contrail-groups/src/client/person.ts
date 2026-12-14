// Acting as a person. Their own membership (join, cancel, leave, their groups, their request,
// their invites) goes to the group's host by service auth their own server signs for that host's
// checked DID and the exact method. Their confirmation and their inbox are written through their
// own server. Group spaces are read with their own access: their server signs a delegation, and
// the group host, the space's authority, gives a credential only to someone its policy lets read.
// The host decides every act: there is no check here it does not also make.
import { locate, type Context } from './context.js';
import {
	answerError,
	GroupsError,
	invalidAnswer,
	invalidInput,
	isRefusal,
	type RefusalReason
} from './errors.js';
import type { GroupAt, GroupHostInfo, GroupRef } from './hosts.js';
import {
	CANCEL_JOIN_REQUEST,
	CONFIRMATION_COLLECTION,
	CREATE_GROUP,
	GET_VIEWER,
	REDEEM_INVITE_CODE,
	DECLINE_INVITE,
	GET_ACTOR_GROUPS,
	GET_ACTOR_INVITES,
	GET_GROUP,
	GET_JOIN_REQUEST,
	INBOX_SPACE_TYPE,
	LIST_INVITES,
	LIST_JOIN_REQUESTS,
	DENY_JOIN_REQUEST,
	LEAVE_GROUP,
	MEMBERS_SPACE_TYPE,
	MEMBERSPACE_POLICY_TYPE,
	REQUEST_JOIN,
	SELF_KEY,
	assertDid,
	groupHostAudience,
	isDid,
	metaSpaceUri,
	membersSpaceUri,
	parseSpaceRecordUri,
	parseSpaceUri
} from './ids.js';
import { deleteOwnRecord, writeOwnRecord, type SessionIo } from './space/repo.js';
import {
	NAME_MAX_BYTES,
	NAME_MAX_GRAPHEMES,
	isHandle,
	parseJoinPolicy,
	type JoinPolicy,
	TEXT_MAX_BYTES,
	TEXT_MAX_GRAPHEMES,
	parseJoinRequest,
	withinLimits,
	type JoinRequest
} from './records.js';
import { sessionAnswer, sessionXrpc, type AccountSession } from './session.js';
import {
	parseHostGroup,
	parseHostGroupView,
	parseHostInvite,
	parseHostSentInvite,
	type HostGroup,
	type HostGroupView,
	type HostInvite,
	type HostSentInvite,
} from './views.js';
import { serviceTokenKey, staleToken } from './service-auth.js';
import { readAnswer } from './transport.js';

const GET_SERVICE_AUTH = 'com.atproto.server.getServiceAuth';

export interface PersonSession extends AccountSession {
	/** A service auth token for `audience` (the host's DID with its service, `did…#atgrp`: what an
	 *  `rpc:` grant's `aud` is matched against) and `method`, lapsing at `exp` (seconds since the
	 *  epoch) when that is given. Default: the person's own server's
	 *  `com.atproto.server.getServiceAuth`, through `handle`. The token is kept until shortly
	 *  before it lapses (see `serviceAuthTtlSeconds`). */
	serviceAuth?: (audience: string, method: string, exp?: number) => Promise<string>;
}

export interface CreateGroupInput {
	/** Full handle, including the host's group domain. */
	handle: string;
	displayName: string;
	description?: string;
	/** Whether anyone may read the profile and the host lists the group. */
	metaPublicRead: boolean;
	joinPolicy: JoinPolicy;
}

export interface CreatedGroup {
	did: string;
	meta: string;
	members: string;
}

export interface JoinOptions {
	/** Shown to the group with the request: at most 2000 graphemes. */
	message?: string;
	/** The URI of an invite in the person's inbox, to redeem exactly that one. A waiting invite
	 *  admits them whether or not it is named. */
	invite?: string;
	/** Write the person's confirmation when the host admits them at once. Default true. */
	confirm?: boolean;
}

export interface JoinResult {
	/** `admitted`: a member now (an open group, an invite, or a member already). `pending`: the
	 *  request waits for someone who may admit. */
	status: 'admitted' | 'pending';
	/** When admitted: the membership the group wrote. */
	membership?: { uri: string; cid: string };
	/** When pending: the request as the host keeps it, with its first message and time. */
	request?: JoinRequest;
	/** When admitted: whether the person's confirmation is in their repo now. False when it was
	 *  not asked for, or could not be written (the join stands; `confirmMembership` tries again). */
	confirmed: boolean;
}

export interface LeaveResult {
	/** The host did not count them a member when asked, which is what they wanted. */
	alreadyGone: boolean;
	/** Whether their confirmation is gone from their repo. A confirmation without a membership
	 *  confirms nothing, so a failure here does not undo the leave. */
	confirmationDeleted: boolean;
}


export interface PersonClient {
	readonly did: string;

	/** Only this account's eligibility on the approved host. */
	canCreateGroup(host: GroupHostInfo): Promise<boolean>;
	/** On explicit consent only: spends a code use for lasting founder status. */
	redeemInviteCode(host: GroupHostInfo, code: string): Promise<void>;
	/** Starts a group as its first admin. Reconcile an uncertain result before trying again. */
	createGroup(host: GroupHostInfo, input: CreateGroupInput): Promise<CreatedGroup>;

	/** Asks to join, or redeems an invite. Refused `join-closed`, `invalid-invite`,
	 *  `group-not-found`, `deactivated`. */
	requestJoin(group: GroupRef, options?: JoinOptions): Promise<JoinResult>;
	/** Withdraws the person's waiting request. `not-waiting` when the host had none, which it
	 *  answers alike for one admitted, one denied and one withdrawn elsewhere. */
	cancelJoinRequest(group: GroupRef): Promise<'cancelled' | 'not-waiting'>;
	/** Leaves, then deletes the person's confirmation. Refused `last-admin`. */
	leaveGroup(group: GroupRef): Promise<LeaveResult>;
	/** The person's own request while it waits; null once it is decided either way or withdrawn. */
	getJoinRequest(group: GroupRef): Promise<JoinRequest | null>;
	/** The groups the person is in at the group host at `hostOrigin` (the host's own method: there
	 *  is no way to ask across hosts). */
	getGroups(
		hostOrigin: string,
		options?: { max?: number }
	): Promise<{ groups: HostGroup[]; cutOff: boolean }>;
	/** A group as the host shows it to the person: profile, their standing and what their roles
	 *  let them do (`viewer.actions`), and for members the count, roles and spaces. Needs the
	 *  `GROUP_VIEW_SCOPE` grant. */
	getGroupView(group: GroupRef): Promise<HostGroupView>;


	// As a member whose roles allow it, without a group session (`MEMBER_MANAGE_SCOPES`). The
	// host checks the member's roles; admitting itself needs a group session (`GroupClient.admit`).
	/** Waiting requests, newest first, for a member who may admit. */
	listJoinRequests(
		group: GroupRef,
		options?: { limit?: number; cursor?: string }
	): Promise<{ requests: JoinRequest[]; cursor?: string }>;
	/** Turns a request down, for a member who may admit. Refused `request-not-found`. */
	denyJoinRequest(group: GroupRef, memberDid: string): Promise<void>;
	/** The group's invites that still wait, newest first, for a member who may invite. */
	listSentInvites(
		group: GroupRef,
		options?: { limit?: number; cursor?: string }
	): Promise<{ invites: HostSentInvite[]; cursor?: string }>;

	/** Writes the person's confirmation (a create, so an existing one keeps its date). */
	confirmMembership(group: GroupRef): Promise<'written' | 'present'>;
	deleteConfirmation(group: GroupRef): Promise<void>;

	/** The groups whose members space the person's own server lists them as having written in:
	 *  where they confirmed, at any host. A hint for "my groups" beside each host's own list, not
	 *  proof of membership (a confirmation can outlive one). Needs `CONFIRMED_GROUPS_SCOPE`. */
	listConfirmedGroups(options?: { max?: number }): Promise<{ groups: string[]; cutOff: boolean }>;

	/** Makes the person's inbox, where groups write invites: `created`, or `present`. */
	ensureInbox(): Promise<'created' | 'present'>;
	/** The person's waiting invites as the host at `hostOrigin` lists them, for an app that does
	 *  not read the inbox. */
	getInvites(hostOrigin: string, options?: { group?: string }): Promise<HostInvite[]>;
	/** Joins on the group's invite: `requestJoin`, which a waiting invite admits whatever the
	 *  join policy. `invite` names one invite by URI. */
	acceptInvite(
		group: GroupRef,
		options?: { invite?: string; confirm?: boolean }
	): Promise<JoinResult>;
	/** Turns the group's invite down. Refused `invite-not-found`. */
	declineInvite(group: GroupRef): Promise<void>;

}

const ACTOR_GROUPS_PAGE = 100;
const ACTOR_GROUPS_MAX = 500;

type HostRequest = { query?: Record<string, string>; body?: unknown };

function page(options: { limit?: number; cursor?: string }): Record<string, string> {
	return {
		limit: String(Math.min(100, Math.max(1, Math.trunc(options.limit ?? 50)))),
		...(options.cursor ? { cursor: options.cursor } : {})
	};
}

function next(answer: Record<string, unknown>): { cursor?: string } {
	return typeof answer.cursor === 'string' && answer.cursor ? { cursor: answer.cursor } : {};
}

export function createPersonClient(context: Context, session: PersonSession): PersonClient {
	assertDid(session.did, "person's DID");
	const { transport, hosts } = context;
	const io: SessionIo = { session, context: 'own-session', limits: transport };

	/** A service auth token for `nsid` at `host`, and whether it was kept from an earlier call. */
	function serviceAuth(
		host: GroupHostInfo,
		nsid: string
	): Promise<{ token: string; kept: boolean; drop: () => void }> {
		// The host's DID with its service: a person's server matches an `rpc:` grant's `aud` against
		// exactly what is asked for, and a grant for one host names `did#atgrp`. A grant for any
		// host (`aud=*`) covers it too, and the host takes a token for either form.
		const audience = groupHostAudience(host.did);
		const key = serviceTokenKey(
			{ did: session.did, scope: session.scope, custom: session.serviceAuth !== undefined },
			audience,
			nsid
		);
		return context.tokens
			.get(key, (exp) => mintServiceAuth(audience, nsid, exp))
			.then(({ token, kept }) => ({ token, kept, drop: () => context.tokens.drop(key, token) }));
	}

	async function mintServiceAuth(
		audience: string,
		nsid: string,
		exp: number | undefined
	): Promise<string> {
		if (session.serviceAuth) {
			try {
				return await session.serviceAuth(audience, nsid, exp);
			} catch (e) {
				if (e instanceof GroupsError) throw e;
				throw new GroupsError('unavailable', 'no service auth', {
					source: 'own-server',
					nsid: GET_SERVICE_AUTH,
					cause: e
				});
			}
		}
		const query: Record<string, string> = { aud: audience, lxm: nsid };
		if (exp !== undefined) query.exp = String(exp);
		const answer = await sessionAnswer(
			session,
			GET_SERVICE_AUTH,
			{ query },
			'own-session',
			transport
		);
		if (!answer.ok) {
			// A bare 403 from their own server is the same refusal as a named missing scope: it
			// would not vouch for them to this host for this method.
			if (answer.status === 403) {
				throw new GroupsError('reauthorize', `${GET_SERVICE_AUTH} failed: 403`, {
					reason: 'no-permission',
					source: 'own-server',
					nsid: GET_SERVICE_AUTH,
					status: 403,
					error: answer.error ?? undefined
				});
			}
			throw answerError(GET_SERVICE_AUTH, answer, 'own-session');
		}
		if (typeof answer.data.token !== 'string' || !answer.data.token) {
			throw invalidAnswer(GET_SERVICE_AUTH, 'no token', 'own-server');
		}
		return answer.data.token;
	}

	/** Sends `send` with service auth for `nsid` at `host`. A kept token the host no longer takes
	 *  (lapsed by its clock, or signed with a key since rotated) is dropped, and the call is made
	 *  once more with a fresh one; nothing else is sent twice. */
	async function withServiceAuth<T extends { ok: boolean; status: number; error: string | null }>(
		host: GroupHostInfo,
		nsid: string,
		send: (authorization: string) => Promise<T>
	): Promise<T> {
		const first = await serviceAuth(host, nsid);
		const answer = await send(`Bearer ${first.token}`);
		if (answer.ok || !staleToken(answer)) return answer;
		first.drop();
		if (!first.kept) return answer;
		const fresh = await serviceAuth(host, nsid);
		const again = await send(`Bearer ${fresh.token}`);
		// Refused as well: not kept for the next call either.
		if (!again.ok && staleToken(again)) fresh.drop();
		return again;
	}

	/** Calls `nsid` at the checked group host as the person: the pass is for its checked DID, and
	 *  the call goes to its origin alone. */
	async function atHost(
		host: GroupHostInfo,
		nsid: string,
		request: HostRequest
	): Promise<Record<string, unknown>> {
		const answer = await withServiceAuth(host, nsid, (authorization) =>
			transport.xrpc(host.origin, nsid, { ...request, headers: { authorization } })
		);
		if (answer.ok) return answer.data;
		throw answerError(nsid, answer, 'service-auth');
	}

	/** One attempt only, without ambient console cookies. Never retain a transport exception
	 *  (it may contain the POST body) or an arbitrary error name echoed from a code. */
	async function founderCall(
		{ origin, did }: GroupHostInfo,
		nsid: typeof GET_VIEWER | typeof REDEEM_INVITE_CODE | typeof CREATE_GROUP,
		body?: unknown
	) {
		const host = await hosts.info(origin);
		if (host.did !== did) throw new GroupsError('not-a-group-host', 'unexpected group host');
		// Check this session's grant on every founder action, even for the same account.
		const token = await mintServiceAuth(groupHostAudience(did), nsid, undefined);
		let answer;
		try {
			const res = await transport.send(new URL(`/xrpc/${nsid}`, origin), {
				credentials: 'omit',
				method: body === undefined ? 'GET' : 'POST',
				headers: {
					authorization: `Bearer ${token}`,
					...(body === undefined ? {} : { 'content-type': 'application/json' })
				},
				body: JSON.stringify(body)
			});
			answer = await readAnswer(res, transport.maxAnswerBytes, true);
		} catch (e) {
			const kind = e instanceof GroupsError && e.kind === 'too-large' ? 'too-large' : 'unavailable';
			throw new GroupsError(kind, 'no valid founder response', { nsid, source: 'host' });
		}
		if (answer.ok) {
			if ('error' in answer.data) throw invalidAnswer(nsid, 'unexpected error in success response');
			return answer.data;
		}
		const { status, error } = answer;
		// A name alone cannot establish that the mutation failed: e.g. a 408 is ambiguous.
		let reason: RefusalReason | undefined;
		if (nsid === CREATE_GROUP) {
			if (status === 400 && error === 'InvalidHandle') reason = 'invalid-handle';
			if (status === 400 && error === 'HandleTaken') reason = 'handle-taken';
			if (status === 403 && error === 'NotAllowed') reason = 'founder-required';
			if (status === 502 && error === 'AccountCreationFailed') reason = 'account-creation-failed';
		} else if (nsid === REDEEM_INVITE_CODE && status === 400 && error === 'InvalidInviteCode') {
			reason = 'invalid-invite-code';
		}
		if (reason) {
			throw new GroupsError(
				status >= 500 ? 'unavailable' : 'refused',
				`${nsid} failed: ${status}`,
				{
					nsid,
					status,
					reason,
					source: 'host',
					error: error ?? undefined
				}
			);
		}
		const known =
			(status === 400 && error === 'InvalidRequest') ||
			(status === 403 &&
				error &&
				['ScopeMissing', 'ScopeMissingError', 'Forbidden', 'NotAuthorized'].includes(error));
		throw answerError(nsid, { status, error: known ? error : null }, 'service-auth');
	}

	/** The group and its own host, checked: `not-a-group-host`, with nothing asked of the person's
	 *  server, for one that is not asked or whose DID is not its own. */
	async function at(group: GroupRef): Promise<{ group: GroupAt; host: GroupHostInfo }> {
		const located = await locate(context, group);
		return { group: located, host: await hosts.info(located.origin) };
	}

	function confirmation(groupDid: string) {
		return [membersSpaceUri(groupDid), CONFIRMATION_COLLECTION, SELF_KEY] as const;
	}

	async function confirmMembership(group: GroupRef): Promise<'written' | 'present'> {
		const { did } = await locate(context, group);
		try {
			await writeOwnRecord(io, 'create', ...confirmation(did), {
				createdAt: new Date().toISOString()
			});
			return 'written';
		} catch (e) {
			if (isRefusal(e, 'already-exists')) return 'present';
			throw e;
		}
	}

	async function requestJoin(group: GroupRef, options: JoinOptions = {}): Promise<JoinResult> {
		const message = options.message?.trim();
		if (message && !withinLimits(message, TEXT_MAX_GRAPHEMES, TEXT_MAX_BYTES)) {
			throw invalidInput('the message is too long');
		}
		if (options.invite !== undefined && !parseSpaceRecordUri(options.invite)) {
			throw invalidInput('invite is not a record URI');
		}
		const located = await at(group);
		const answer = await atHost(located.host, REQUEST_JOIN, {
			body: {
				group: located.group.did,
				...(message ? { message } : {}),
				...(options.invite ? { invite: options.invite } : {})
			}
		});
		if (answer.status === 'pending') {
			const request = parseJoinRequest(answer.request);
			return { status: 'pending', confirmed: false, ...(request ? { request } : {}) };
		}
		if (answer.status !== 'admitted') throw invalidAnswer(REQUEST_JOIN, 'an unknown status');
		const ref = answer.membership as { uri?: unknown; cid?: unknown } | undefined;
		const membership =
			typeof ref?.uri === 'string' && typeof ref.cid === 'string'
				? { uri: ref.uri, cid: ref.cid }
				: undefined;
		let confirmed = false;
		if (options.confirm !== false) {
			confirmed = await confirmMembership(located.group).then(
				() => true,
				() => false
			);
		}
		return { status: 'admitted', confirmed, ...(membership ? { membership } : {}) };
	}

	return {
		did: session.did,
		async canCreateGroup(host) {
			const { actor } = await founderCall(host, GET_VIEWER);
			if (
				!actor ||
				typeof actor !== 'object' ||
				!('did' in actor) ||
				actor.did !== session.did ||
				!('canCreateGroup' in actor) ||
				typeof actor.canCreateGroup !== 'boolean'
			) {
				throw invalidAnswer(GET_VIEWER, 'no eligibility for this account');
			}
			return actor.canCreateGroup;
		},
		async redeemInviteCode(host, code) {
			if (typeof code !== 'string' || !code.trim() || new TextEncoder().encode(code).length > 64) {
				throw new GroupsError('refused', 'invalid founder code', {
					source: 'local',
					reason: 'invalid-invite-code'
				});
			}
			await founderCall(host, REDEEM_INVITE_CODE, { code });
		},
		async createGroup(host, input) {
			const { handle, displayName, description, joinPolicy, metaPublicRead } = input;
			if (!isHandle(handle))
				throw new GroupsError('refused', 'invalid group handle', {
					source: 'local',
					reason: 'invalid-handle'
				});
			if (
				typeof displayName !== 'string' ||
				!displayName.trim() ||
				!withinLimits(displayName, NAME_MAX_GRAPHEMES, NAME_MAX_BYTES) ||
				(description !== undefined &&
					(typeof description !== 'string' ||
						!withinLimits(description, TEXT_MAX_GRAPHEMES, TEXT_MAX_BYTES))) ||
				!parseJoinPolicy(joinPolicy) ||
				typeof metaPublicRead !== 'boolean'
			)
				throw invalidInput('invalid group settings');
			const { did, meta, members } = await founderCall(host, CREATE_GROUP, {
				handle,
				displayName,
				description,
				joinPolicy,
				metaPublicRead
			});
			if (!isDid(did) || meta !== metaSpaceUri(did) || members !== membersSpaceUri(did)) {
				throw invalidAnswer(CREATE_GROUP, 'invalid group or spaces');
			}
			return { did, meta, members };
		},
		requestJoin,

		async cancelJoinRequest(group) {
			const located = await at(group);
			try {
				await atHost(located.host, CANCEL_JOIN_REQUEST, { body: { group: located.group.did } });
				return 'cancelled';
			} catch (e) {
				if (isRefusal(e, 'request-not-found')) return 'not-waiting';
				throw e;
			}
		},

		async leaveGroup(group) {
			const located = await at(group);
			let alreadyGone = false;
			try {
				await atHost(located.host, LEAVE_GROUP, { body: { group: located.group.did } });
			} catch (e) {
				// Not a member already is what they asked for, and their confirmation goes as well.
				if (!isRefusal(e, 'not-a-member')) throw e;
				alreadyGone = true;
			}
			// Only once the host has taken the leave, so one it refuses, such as the last admin's,
			// leaves them a member who is still confirmed.
			const confirmationDeleted = await deleteOwnRecord(
				io,
				...confirmation(located.group.did)
			).then(
				() => true,
				() => false
			);
			return { alreadyGone, confirmationDeleted };
		},

		async getJoinRequest(group) {
			const located = await at(group);
			const answer = await atHost(located.host, GET_JOIN_REQUEST, {
				query: { group: located.group.did }
			});
			return parseJoinRequest(answer.request);
		},

		async getGroups(hostOrigin, { max = ACTOR_GROUPS_MAX } = {}) {
			const host = await hosts.info(hostOrigin);
			const groups: HostGroup[] = [];
			let cursor: string | undefined;
			for (;;) {
				const answer = await atHost(host, GET_ACTOR_GROUPS, {
					query: {
						actor: session.did,
						limit: String(ACTOR_GROUPS_PAGE),
						...(cursor ? { cursor } : {})
					}
				});
				const listed = Array.isArray(answer.groups) ? answer.groups : [];
				for (const entry of listed) {
					const group = parseHostGroup(entry);
					if (!group) continue;
					if (groups.length >= max) return { groups, cutOff: true };
					groups.push(group);
				}
				const next = typeof answer.cursor === 'string' && answer.cursor ? answer.cursor : undefined;
				if (!next) return { groups, cutOff: false };
				// A cursor that repeats, or one given with an empty page, leads nowhere, though the
				// host still says there is more.
				if (next === cursor || listed.length === 0) return { groups, cutOff: true };
				cursor = next;
			}
		},

		async getGroupView(group) {
			const located = await at(group);
			const answer = await atHost(located.host, GET_GROUP, { query: { group: located.group.did } });
			const view = parseHostGroupView(answer);
			if (!view || view.did !== located.group.did) throw invalidAnswer(GET_GROUP, 'not this group');
			return view;
		},

		async listJoinRequests(group, options = {}) {
			const located = await at(group);
			const answer = await atHost(located.host, LIST_JOIN_REQUESTS, {
				query: { group: located.group.did, ...page(options) }
			});
			const listed = Array.isArray(answer.requests) ? answer.requests : [];
			return {
				requests: listed.flatMap((entry) => parseJoinRequest(entry) ?? []),
				...next(answer)
			};
		},

		async denyJoinRequest(group, memberDid) {
			assertDid(memberDid, "member's DID");
			const located = await at(group);
			await atHost(located.host, DENY_JOIN_REQUEST, {
				body: { group: located.group.did, member: memberDid }
			});
		},

		async listSentInvites(group, options = {}) {
			const located = await at(group);
			const answer = await atHost(located.host, LIST_INVITES, {
				query: { group: located.group.did, ...page(options) }
			});
			const listed = Array.isArray(answer.invites) ? answer.invites : [];
			return {
				invites: listed.flatMap((entry) => parseHostSentInvite(entry) ?? []),
				...next(answer)
			};
		},

		confirmMembership,

		async deleteConfirmation(group) {
			const { did } = await locate(context, group);
			await deleteOwnRecord(io, ...confirmation(did));
		},

		async listConfirmedGroups({ max = 500 } = {}) {
			const found = new Set<string>();
			let cursor: string | undefined;
			for (;;) {
				const data = await sessionXrpc(
					session,
					'com.atproto.space.listSpaces',
					{ query: { spaceType: MEMBERS_SPACE_TYPE, limit: '100', ...(cursor ? { cursor } : {}) } },
					'own-session',
					transport
				);
				const listed = Array.isArray(data.spaces) ? data.spaces : [];
				for (const entry of listed) {
					const ref = parseSpaceUri((entry as { space?: unknown } | null)?.space);
					if (ref?.type !== MEMBERS_SPACE_TYPE || ref.key !== SELF_KEY) continue;
					if (found.size >= max) return { groups: [...found], cutOff: true };
					found.add(ref.authority);
				}
				const following = typeof data.cursor === 'string' && data.cursor ? data.cursor : undefined;
				if (!following || following === cursor || listed.length === 0) {
					return { groups: [...found], cutOff: false };
				}
				cursor = following;
			}
		},

		async ensureInbox() {
			try {
				await sessionXrpc(
					session,
					'com.atproto.space.createSpace',
					{
						body: {
							spaceType: INBOX_SPACE_TYPE,
							skey: SELF_KEY,
							// Any group may write there; only its owner reads it.
							policy: { $type: MEMBERSPACE_POLICY_TYPE, publicWrite: true }
						}
					},
					'own-session',
					transport
				);
				return 'created';
			} catch (e) {
				if (isRefusal(e, 'already-exists')) return 'present';
				throw e;
			}
		},

		async getInvites(hostOrigin, options = {}) {
			if (options.group !== undefined) assertDid(options.group, "group's DID");
			const host = await hosts.info(hostOrigin);
			const answer = await atHost(host, GET_ACTOR_INVITES, {
				query: options.group ? { group: options.group } : {}
			});
			const listed = Array.isArray(answer.invites) ? answer.invites : [];
			return listed.flatMap((entry) => parseHostInvite(entry) ?? []);
		},

		acceptInvite(group, options = {}) {
			return requestJoin(group, options);
		},

		async declineInvite(group) {
			const located = await at(group);
			await atHost(located.host, DECLINE_INVITE, { body: { group: located.group.did } });
		},
	};
}
