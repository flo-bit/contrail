// What this package needs of a signed-in account: a way to make authenticated calls to that
// account's own server. Structural, so an OAuth library's session fits without being imported:
// `@atcute/oauth-node-client`'s `OAuthSession` (which `@svelte-atproto/oauth` hands out, for a
// person and for a delegated group session alike) has `did` and `handle`.
import { answerError, sessionError, type CallContext } from './errors.js';
import { readAnswer, type XrpcAnswer } from './transport.js';

/** Sends a request to the account's own server, authenticated: `pathname` is `/xrpc/<method>` with
 *  its query. */
export type SessionFetch = (pathname: string, init: RequestInit) => Promise<Response>;

export interface AccountSession {
	/** The account the session is for: a person, or a group. */
	did: string;
	handle: SessionFetch;
	/** The scope the server granted, when known. Used only to skip a call that cannot succeed. */
	scope?: string;
}

export type SessionRequest = { query?: Record<string, string>; body?: unknown };

/** How long a call through a session may take, and how much of its answer is read: the
 *  transport's own limits, so a slow server of someone's choosing holds nothing up longer. */
export interface Limits {
	timeoutMs: number;
	maxAnswerBytes: number;
}

/** One XRPC call through a session, within the limits. Throws only when the session's `handle`
 *  itself throws, or gives no answer in time. */
export async function sessionAnswer(
	session: Pick<AccountSession, 'handle'>,
	nsid: string,
	request: SessionRequest,
	context: CallContext,
	limits: Limits
): Promise<XrpcAnswer> {
	const query = request.query ? `?${new URLSearchParams(request.query)}` : '';
	const signal = AbortSignal.timeout(limits.timeoutMs);
	let res: Response;
	try {
		res =
			request.body === undefined
				? await session.handle(`/xrpc/${nsid}${query}`, { method: 'GET', signal })
				: await session.handle(`/xrpc/${nsid}${query}`, {
						method: 'POST',
						signal,
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(request.body)
					});
	} catch (e) {
		throw sessionError(nsid, e, context);
	}
	return readAnswer(res, limits.maxAnswerBytes);
}

/** The same, throwing a `GroupsError` on any answer but 2xx. */
export async function sessionXrpc(
	session: Pick<AccountSession, 'handle'>,
	nsid: string,
	request: SessionRequest,
	context: CallContext,
	limits: Limits
): Promise<Record<string, unknown>> {
	const answer = await sessionAnswer(session, nsid, request, context, limits);
	if (answer.ok) return answer.data;
	throw answerError(nsid, answer, context);
}
