import { index } from '#lib/server/spaces.js';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals }) => {
	if (!locals.did) return { viewer: null };
	const people = await index().namePeople([locals.did]);
	const known = people[locals.did];
	return {
		viewer: { did: locals.did, name: known?.displayName || known?.handle || locals.did }
	};
};
