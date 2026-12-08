// A space host's calls back to this app: confirming a notification registration, and telling
// it that a member wrote, was removed, or that a circle was deleted. Each carries a token only
// this app could have issued for that circle. Reached only on a public https origin.
import { background, spaces, spacesEnv } from '#lib/server/spaces.js';
import type { RequestHandler } from './$types';

const CALLBACKS = new Set([
	'com.atproto.space.confirmRegistration',
	'com.atproto.space.notifySpaceUpdate'
]);

export const POST: RequestHandler = ({ request, params }) => {
	if (!CALLBACKS.has(params.method)) return new Response('Not found', { status: 404 });
	return spaces.fetch!(request as never, spacesEnv() as never, background) as Promise<Response>;
};
