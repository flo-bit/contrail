// The one error this package throws. Callers branch on `kind` (and `reason` for a refusal), never
// on a host's error string: a server's message is never kept, since it can carry what someone
// typed, a DID or a space.

/** What a caller does about a failure. */
export type GroupsErrorKind =
	/** A server answered no, for the reason in `reason`. Asking again changes nothing. */
	| 'refused'
	/** The session cannot do this: it is revoked or expired, or its granted scope lacks the
	 *  permission. Only signing in (or approving the group) again can fix it. */
	| 'reauthorize'
	/** No usable answer: a timeout, a network failure, a 5xx, a rate limit, an answer that
	 *  is not what the protocol says, or a method the server does not have. Try again later. */
	| 'unavailable'
	/** The server is not a group host this package talks to: its origin is not allowed, or the
	 *  DID it reports is not its own. Nothing was sent to it beyond `describeServer`. */
	| 'not-a-group-host'
	/** An answer was larger than the limit and was not read. */
	| 'too-large';

/** Why a server refused. */
export type RefusalReason =
	/** The group takes members by invitation only. */
	| 'join-closed'
	| 'invalid-invite-code'
	| 'invalid-handle'
	| 'handle-taken'
	/** The host does not yet allow this person to start groups. */
	| 'founder-required'
	/** The host could not establish the group's DID (502, unavailable). */
	| 'account-creation-failed'
	/** The host has no such group. */
	| 'group-not-found'
	/** The only member who could configure the group may not leave or be removed. */
	| 'last-admin'
	/** The person's or the member's roles do not allow it, or they may not read the space. */
	| 'no-permission'
	/** The space does not accept this app (`AppNotAuthorized`). Signing in again does not help. */
	| 'app-not-authorized'
	| 'not-a-member'
	/** The invite is expired, revoked or not addressed to the caller. */
	| 'invalid-invite'
	| 'invite-not-found'
	/** No request to join is waiting (never made, withdrawn, admitted or denied). */
	| 'request-not-found'
	/** A role cannot be deleted while someone holds it. */
	| 'role-in-use'
	/** The member may not assign one of the roles involved. */
	| 'not-assignable'
	/** The member tried to grant a permission their own roles do not hold. */
	| 'permission-not-held'
	/** A membership must include the `member` role. */
	| 'member-role-required'
	/** The members space must stay readable and writable by `member`, and never public. */
	| 'members-space-fixed'
	/** The space is not there, or the caller may not know that it is: hosts answer alike. */
	| 'space-not-found'
	| 'space-deleted'
	| 'already-exists'
	| 'record-not-found'
	/** The repo no longer matches the write's precondition. Read again before merging. */
	| 'invalid-swap'
	/** The group (or the repo) is switched off or taken down. */
	| 'deactivated'
	/** The request itself was not acceptable (a bad value, a record the host's lexicon refuses). */
	| 'invalid-request'
	/** A refusal this package has no name for; `error` has the server's error name. */
	| 'other';

/** Who failed or refused. */
export type GroupsErrorSource =
	/** The group host, or another server a space's records are read from. */
	| 'host'
	/** The person's own server (their PDS), through their session. */
	| 'own-server'
	/** This package, before anything was sent. */
	| 'local';

export interface GroupsErrorInit {
	reason?: RefusalReason;
	source?: GroupsErrorSource;
	/** The XRPC method that failed. */
	nsid?: string;
	/** The HTTP status, when a server answered. */
	status?: number;
	/** The protocol's error name (`JoinClosed`, `ScopeMissing`, …), when the answer had one. */
	error?: string;
	cause?: unknown;
}

const WORD = /^\w{1,64}$/;

export class GroupsError extends Error {
	readonly kind: GroupsErrorKind;
	/** Set when `kind` is `refused`, and for `reauthorize` when a scope is missing (`no-permission`). */
	readonly reason?: RefusalReason;
	readonly source: GroupsErrorSource;
	readonly nsid?: string;
	readonly status?: number;
	readonly error?: string;

	constructor(kind: GroupsErrorKind, message: string, init: GroupsErrorInit = {}) {
		super(message, init.cause === undefined ? undefined : { cause: init.cause });
		this.name = 'GroupsError';
		this.kind = kind;
		this.reason = init.reason ?? (kind === 'refused' ? 'other' : undefined);
		this.source = init.source ?? 'host';
		this.nsid = init.nsid;
		this.status = init.status;
		this.error = init.error && WORD.test(init.error) ? init.error : undefined;
	}
}

export function isGroupsError(e: unknown, kind?: GroupsErrorKind): e is GroupsError {
	return e instanceof GroupsError && (kind === undefined || e.kind === kind);
}

/** Whether `e` is a refusal, for `reason` when given. */
export function isRefusal(e: unknown, reason?: RefusalReason): e is GroupsError {
	return isGroupsError(e, 'refused') && (reason === undefined || e.reason === reason);
}

/** A failure as a log line may give it: the kind, the method, the status and the protocol's error
 *  name. Never a message, a DID, a space or a record key. */
export function describeError(e: unknown): string {
	if (e instanceof GroupsError) {
		return [e.kind, e.reason, e.source, e.nsid, e.status, e.error]
			.filter((part) => part !== undefined)
			.join(' ');
	}
	return e instanceof Error && WORD.test(e.name) ? e.name : 'unknown';
}

/** Who a call was made as, which decides what a bare 401 means. */
export type CallContext =
	/** The person's own session, at their own server. */
	| 'own-session'
	/** The group's session, at its group host. */
	| 'group-session'
	/** The person's service auth, at the group host. */
	| 'service-auth'
	/** A space credential, at the host of the repo read. */
	| 'credential'
	/** No credentials at all. */
	| 'anonymous';

const REFUSALS: Record<string, RefusalReason> = {
	JoinClosed: 'join-closed',
	GroupNotFound: 'group-not-found',
	LastConfigurer: 'last-admin',
	NotAMember: 'not-a-member',
	InvalidInvite: 'invalid-invite',
	InviteNotFound: 'invite-not-found',
	JoinRequestNotFound: 'request-not-found',
	RoleInUse: 'role-in-use',
	NotAssignable: 'not-assignable',
	ScopeNotHeld: 'permission-not-held',
	MemberRole: 'member-role-required',
	MembersSpaceFixed: 'members-space-fixed',
	Forbidden: 'no-permission',
	NotAuthorized: 'no-permission',
	AccountNotAuthorized: 'no-permission',
	NotAllowed: 'no-permission',
	// A credential the authority revoked, as it does once its holder reads the space no more.
	CredentialRevoked: 'no-permission',
	SpaceNotFound: 'space-not-found',
	SpaceDeleted: 'space-deleted',
	SpaceAlreadyExists: 'already-exists',
	RecordAlreadyExists: 'already-exists',
	RecordNotFound: 'record-not-found',
	InvalidSwap: 'invalid-swap',
	RepoNotFound: 'record-not-found',
	BlobNotFound: 'record-not-found',
	RepoDeactivated: 'deactivated',
	RepoTakendown: 'deactivated',
	RepoSuspended: 'deactivated',
	InvalidRequest: 'invalid-request',
	InvalidCursor: 'invalid-request',
	UnsupportedPolicy: 'invalid-request',
	PolicyMismatch: 'invalid-request',
	PayloadTooLargeError: 'invalid-request'
};

/** Names that say the session's grant is the problem. `ScopeMissingError` is the reference PDS's,
 *  `ScopeMissing` a group host's. */
const SCOPE_MISSING = new Set(['ScopeMissing', 'ScopeMissingError']);
/** Names that say the session itself no longer works. */
const SESSION_DEAD = new Set([
	'InvalidToken',
	'ExpiredToken',
	'AuthMissing',
	'AuthenticationRequired',
	'invalid_token',
	'invalid_grant',
	'invalid_dpop_proof'
]);

/** The error for an XRPC answer that was not 2xx. */
export function answerError(
	nsid: string,
	answer: { status: number; error: string | null },
	context: CallContext
): GroupsError {
	const { status } = answer;
	const error = answer.error ?? undefined;
	const source: GroupsErrorSource = context === 'own-session' ? 'own-server' : 'host';
	const session = context === 'own-session' || context === 'group-session';
	const init = { nsid, status, error, source };
	const label = `${nsid} failed: ${status}${error && WORD.test(error) ? ` ${error}` : ''}`;

	if (error && SCOPE_MISSING.has(error)) {
		return new GroupsError('reauthorize', label, { ...init, reason: 'no-permission' });
	}
	if (status === 429 || status >= 500 || status < 400)
		return new GroupsError('unavailable', label, init);
	// A space that does not take this app: the space's policy, not the person's sign-in, so a new
	// sign-in would not help. Contrail Spaces reads the name as a refusal too.
	if (error === 'AppNotAuthorized') {
		return new GroupsError('refused', label, { ...init, reason: 'app-not-authorized' });
	}
	if (session && (status === 401 || (error && SESSION_DEAD.has(error)))) {
		return new GroupsError('reauthorize', label, init);
	}
	// A refusal by name is one at any status: a group host answers 401 `NotAuthorized` to a
	// signed-in person whose roles do not let them read a space, and 401 `CredentialRevoked` once
	// a credential's holder reads the space no more.
	const reason = error ? REFUSALS[error] : undefined;
	if (reason) return new GroupsError('refused', label, { ...init, reason });
	// Any other 401 is a service auth or a credential that does not hold up, which says nothing
	// about the reader.
	if (status === 401) return new GroupsError('unavailable', label, init);
	// A 4xx that names nothing is a proxy's or a router's, not the protocol's.
	if (!error) return new GroupsError('unavailable', label, init);
	return new GroupsError('refused', label, { ...init, reason: 'other' });
}

/** Errors an OAuth client throws when a session can no longer be used, by name: this package
 *  imports no OAuth library. */
const SESSION_ERRORS = new Set([
	'TokenRefreshError',
	'TokenRevokedError',
	'TokenInvalidError',
	'AuthMethodUnsatisfiableError',
	'OAuthResponseError'
]);

/** The error for a session's `handle` that threw instead of answering. */
export function sessionError(nsid: string, cause: unknown, context: CallContext): GroupsError {
	if (cause instanceof GroupsError) return cause;
	const source: GroupsErrorSource = context === 'own-session' ? 'own-server' : 'host';
	const name = cause instanceof Error ? cause.name : '';
	const answer = tokenAnswer(cause);
	const kind = SESSION_ERRORS.has(name) && !tokenOutage(answer) ? 'reauthorize' : 'unavailable';
	return new GroupsError(kind, `${nsid} was not sent: ${WORD.test(name) ? name : 'error'}`, {
		nsid,
		source,
		status: answer?.status,
		cause
	});
}

/** OAuth error codes that say the server, not the session, failed (RFC 6749 §5.2, and the
 *  `unknown_error` an OAuth client names an answer that was not OAuth JSON, such as a proxy's
 *  page). */
const TOKEN_OUTAGE_ERRORS = new Set(['temporarily_unavailable', 'server_error', 'unknown_error']);

/** Whether a token endpoint's answer is an outage, not an ended session: approving again would
 *  fail too. A redirect, 408, 429 or 5xx is; so is an `OAuthResponseError` with no OAuth error
 *  code or one of `TOKEN_OUTAGE_ERRORS`, except at 401. `400 invalid_grant` and 401 are not. */
function tokenOutage(answer: TokenAnswer | undefined): boolean {
	if (!answer) return false;
	const { status, error, oauth } = answer;
	if (status < 400 || status === 408 || status === 429 || status >= 500) return true;
	if (status === 401 || !oauth) return false;
	return error === undefined || TOKEN_OUTAGE_ERRORS.has(error);
}

interface TokenAnswer {
	status: number;
	/** The OAuth error code, when the error is an `OAuthResponseError`. */
	error?: string;
	oauth: boolean;
}

const httpStatus = (value: unknown): number | undefined =>
	typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
		? value
		: undefined;

/** The HTTP answer an OAuth error carries, on itself or on its `cause` (a refresh error wraps the
 *  token endpoint's `OAuthResponseError`). Only an HTTP status counts: `@atcute`'s
 *  `FetchResponseError` keeps a code of its own in `status` and the answer's in `response.status`. */
function tokenAnswer(error: unknown): TokenAnswer | undefined {
	for (let at = error, depth = 0; at instanceof Error && depth < 3; depth++) {
		const fields = at as { status?: unknown; response?: { status?: unknown }; error?: unknown };
		let status = httpStatus(fields.status);
		if (status === undefined) {
			const response = fields.response;
			status = httpStatus(typeof response === 'object' && response ? response.status : undefined);
		}
		if (status !== undefined) {
			const oauth = at.name === 'OAuthResponseError';
			const code = typeof fields.error === 'string' && fields.error ? fields.error : undefined;
			return { status, oauth, error: oauth ? code : undefined };
		}
		at = (at as { cause?: unknown }).cause;
	}
	return undefined;
}

export function invalidInput(message: string): GroupsError {
	return new GroupsError('refused', message, { reason: 'invalid-request', source: 'local' });
}

export function invalidAnswer(nsid: string, what: string, source: GroupsErrorSource = 'host') {
	return new GroupsError('unavailable', `${nsid}: ${what}`, {
		nsid,
		source,
		error: 'InvalidResponse'
	});
}
