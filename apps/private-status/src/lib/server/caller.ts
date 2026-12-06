import { error, redirect } from '@sveltejs/kit';
import type { AuthenticatedPdsSession } from '@atmo-dev/contrail-spaces-alpha/consumer';
import { circleUri } from '../status/ids.js';
import { NotLetIn } from './spaces.js';

export const DID = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/;

/** The signed-in person and the circle a request names. */
export function caller(event: {
	locals: App.Locals;
	params: { authority: string; key: string };
}) {
	const { locals, params } = event;
	if (!locals.session || !locals.did) redirect(303, '/');
	if (!DID.test(params.authority) || !/^[a-z0-9-]{1,48}$/.test(params.key)) error(404, 'Not found');
	return {
		session: locals.session as unknown as AuthenticatedPdsSession,
		owner: params.authority,
		key: params.key,
		uri: circleUri(params.authority, params.key),
		mine: locals.did === params.authority
	};
}

/** One answer for a circle that isn't there and one this person may not see. */
export async function guarded<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (cause) {
		if (cause instanceof NotLetIn) error(404, 'Not found');
		throw cause;
	}
}
