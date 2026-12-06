// Background sync: brings due circles up to date and renews their credentials while nobody
// has them open. The Worker's cron trigger posts here once a minute; see the README.
import { pruneD1Sessions } from '@svelte-atproto/oauth/server/stores/cloudflare';
import { env } from 'cloudflare:workers';
import { CRON_SECRET } from '$app/env/private';
import { background, spaces, spacesEnv } from '#lib/server/spaces.js';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	if (!CRON_SECRET || request.headers.get('x-cron-secret') !== CRON_SECRET)
		return new Response('Unauthorized', { status: 401 });
	const pending: Promise<unknown>[] = [];
	const context = {
		...background,
		waitUntil: (task: Promise<unknown>) => void pending.push(task.catch(() => {}))
	} as unknown as ExecutionContext;
	await spaces.scheduled!({} as never, spacesEnv() as never, context);
	await Promise.all(pending);
	const oauth = (env as { OAUTH_DB?: D1Database }).OAUTH_DB;
	if (oauth && new Date().getUTCMinutes() === 0) await pruneD1Sessions(oauth);
	return new Response('ok');
};
