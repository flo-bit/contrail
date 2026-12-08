// Checks the members' servers for news now. Deployed, their servers tell the index themselves.
import { caller, guarded } from '#lib/server/caller.js';
import { syncCircle } from '#lib/server/circles.js';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	const { session, uri } = caller(event);
	await guarded(() => syncCircle(session, uri));
	return new Response(null, { status: 204 });
};
