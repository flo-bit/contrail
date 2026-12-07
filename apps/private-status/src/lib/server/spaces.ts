// The private index: Contrail's Spaces extension, embedded in this Worker. Circles are synced
// from their members' servers into tables of their own in D1, and every read is checked
// against the reader's own grant. Nothing here reads or writes a public repository.
import { env, waitUntil } from 'cloudflare:workers';
import { error } from '@sveltejs/kit';
import { SPACES_CREDENTIAL_ENCRYPTION_KEY } from '$app/env/private';
import {
	getDelegationToken,
	type AuthenticatedPdsSession
} from '@atmo-dev/contrail-spaces-alpha/consumer';
import {
	createSpacesWorker,
	SpacesRuntimeError,
	type IntegratedSpacesRuntime
} from '@atmo-dev/contrail-spaces-alpha/worker';
import { createHandleResolver } from '@svelte-atproto/oauth/network';
import type { Did } from '@svelte-atproto/oauth/server';
import statusLexicon from '../../../lexicons/works/atmo/status/current.json';
import { atproto } from '../atproto/index.js';
import { CIRCLE, STATUS } from '../status/ids.js';
import { appOrigin, leaseMs, local, networkFetch, notifications } from './config.js';

const handles = createHandleResolver(local ? { network: local.network } : {});

export const spaces = createSpacesWorker({
	projection: {
		namespace: 'works.atmo.status.index',
		// No public profiles are indexed: people are named by `people` below.
		profiles: [],
		constellation: false,
		collections: { current: { collection: STATUS, validate: true } },
		validation: { verifyCid: true, strict: true }
	},
	lexicons: [statusLexicon],
	service: {
		endpoint: appOrigin,
		// Names this service to a space host. Unused by member-list circles; a loopback
		// address is not a valid name, so local runs use a placeholder.
		audience: appOrigin.startsWith('https://')
			? `did:web:${new URL(appOrigin).hostname}#private_status`
			: 'did:web:localhost#private_status'
	},
	spaceTypes: {
		[CIRCLE]: { collections: [STATUS], policy: { $type: 'com.atproto.memberspace.policy' } }
	},
	...(local ? { protocol: { plcUrl: local.plc, fetch: networkFetch } } : {}),
	notificationRegistration: notifications ? 'enabled' : 'disabled',
	accessLeaseMs: leaseMs,
	// Keeps a circle syncing while nobody has it open, with the stored sign-in of whoever
	// opened it last, or its owner's. Called from the cron trigger, so only once deployed.
	renewCredential: async ({ space, viewerDid, authorityDid }) => {
		for (const did of new Set([viewerDid, authorityDid])) {
			if (!did) continue;
			try {
				const restored = await atproto.api.restoreSession(did as Did);
				if (!restored) continue;
				const delegation = await getDelegationToken(
					restored.session as unknown as AuthenticatedPdsSession,
					space
				);
				return { userDid: did, delegation };
			} catch {
				// Signed out, or no longer let in: try the next one.
			}
		}
		return null;
	},
	people: {
		resolveHandle: async (handle) => {
			try {
				return await handles.resolve(handle as never);
			} catch {
				return null;
			}
		}
	}
});

type SpacesEnv = { DB: D1Database; SPACES_CREDENTIAL_ENCRYPTION_KEY: string };

export function spacesEnv(): SpacesEnv {
	const db = (env as { DB?: D1Database }).DB;
	if (!db) error(503, 'Storage is not configured.');
	if (!SPACES_CREDENTIAL_ENCRYPTION_KEY)
		error(503, 'Set SPACES_CREDENTIAL_ENCRYPTION_KEY. Run pnpm run setup.');
	return { DB: db, SPACES_CREDENTIAL_ENCRYPTION_KEY };
}

/** Work started by a request that may finish after its response. */
export const background = {
	waitUntil(task: Promise<unknown>) {
		waitUntil(task.catch(() => {}));
	},
	passThroughOnException() {}
} as unknown as ExecutionContext;

export function index(): IntegratedSpacesRuntime {
	return spaces.integrated(spacesEnv() as never, background);
}

/** The reader may not see this circle, or it does not exist: one answer for both. */
export class NotLetIn extends Error {}

function refusal(cause: unknown): boolean {
	// The index says what a failure means. An outage or a sign-in problem is not a refusal: the
	// page fails and can be tried again, and nobody's access is taken away for it.
	if (cause instanceof SpacesRuntimeError)
		return cause.outcome === 'refused' || cause.status === 404 || cause.status === 410;
	// The person's own server, asked for a delegation for this circle.
	const failure = cause as { status?: number };
	return failure.status === 403 || failure.status === 404;
}

/** The index holds no current credential for the circle, because nobody renewed it. */
const noCredential = (cause: unknown) =>
	cause instanceof SpacesRuntimeError && cause.code === 'CredentialMissing';

/** Asks the circle owner's server whether this person may read it, and if so starts or
 *  renews their grant on the index. The only step of a read that leaves this Worker. */
export async function confirmAccess(session: AuthenticatedPdsSession, space: string) {
	const ask = async (rediscover: boolean) =>
		index().authorizeSpace({
			userDid: session.did,
			space,
			delegation: await getDelegationToken(session, space),
			// The first read after this should already see the circle.
			wait: true,
			...(rediscover ? { rediscover } : {})
		});
	try {
		try {
			return await ask(false);
		} catch (cause) {
			// The index saw this circle deleted. If its owner made one of the same name since,
			// the owner's server says so, and the index starts it again from nothing.
			if ((cause as { code?: string }).code !== 'RediscoveryRequired') throw cause;
			return await ask(true);
		}
	} catch (cause) {
		if (refusal(cause)) throw new NotLetIn();
		throw cause;
	}
}

/** Runs a read on the index for this person. Their access is confirmed with the owner's
 *  server only when the index holds no current grant for them. */
export async function inCircle<T>(
	session: AuthenticatedPdsSession,
	space: string,
	read: (runtime: IntegratedSpacesRuntime) => Promise<T>
): Promise<{ result: T; confirmed: boolean }> {
	const runtime = index();
	let confirmed = false;
	if (!(await runtime.getAccess({ userDid: session.did, space })).read) {
		await confirmAccess(session, space);
		confirmed = true;
	}
	try {
		return { result: await read(runtime), confirmed };
	} catch (cause) {
		if (confirmed || !(refusal(cause) || noCredential(cause))) throw cause;
		// The grant lapsed between the check and the read, syncing had paused, or nobody had
		// renewed the circle's credential: this person's own access starts it again.
		await confirmAccess(session, space);
		return { result: await read(index()), confirmed: true };
	}
}
