import { fail, redirect } from '@sveltejs/kit';
import type { AuthenticatedPdsSession } from '@atmo-dev/contrail-spaces-alpha/consumer';
import { createCircle, myCircles } from '#lib/server/circles.js';
import { circleKey, circlePath } from '#lib/status/ids.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const authError = ['auth_denied', 'auth_failed', 'permissions_missing'].includes(
		url.searchParams.get('error') ?? ''
	);
	if (!locals.did) return { authError, circles: [], listMs: 0 };
	const { circles, ms } = await myCircles(locals.did);
	return { authError, circles, listMs: ms };
};

export const actions: Actions = {
	create: async ({ locals, request }) => {
		if (!locals.session || !locals.did) return fail(401, { message: 'Sign in first.' });
		const key = circleKey(String((await request.formData()).get('name') ?? ''));
		if (!key) return fail(400, { message: 'Give it a name with letters or numbers.' });
		try {
			await createCircle(locals.session as unknown as AuthenticatedPdsSession, key);
		} catch (cause) {
			if ((cause as { code?: string }).code === 'SpaceAlreadyExists')
				return fail(409, { message: 'You already have a circle with that name.' });
			console.error('[status] circle not created:', (cause as { code?: string }).code ?? 'error');
			return fail(502, {
				message: 'Your account’s server didn’t create it. It may not support private spaces.'
			});
		}
		redirect(303, circlePath(locals.did, key));
	}
};
