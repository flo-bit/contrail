// The same circle read without the index, to compare the time it takes.
import { error, json } from '@sveltejs/kit';
import { caller, guarded } from '#lib/server/caller.js';
import { readLive } from '#lib/server/live.js';
import { inCircle } from '#lib/server/spaces.js';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	const { session, uri } = caller(event);
	await guarded(() => inCircle(session, uri, async () => {}));
	try {
		const { ms, requests } = await readLive(session, uri);
		return json({ ms, requests });
	} catch (cause) {
		console.error('[status] live read failed:', (cause as { code?: string }).code ?? 'error');
		error(502, 'The live read failed.');
	}
};
