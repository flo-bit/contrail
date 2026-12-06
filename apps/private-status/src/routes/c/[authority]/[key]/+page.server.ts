import { fail, redirect } from '@sveltejs/kit';
import { caller, DID, guarded } from '#lib/server/caller.js';
import {
	addMember,
	deleteCircle,
	NoSuchPerson,
	readCircle,
	removeMember,
	setStatus
} from '#lib/server/circles.js';
import { isEmoji } from '#lib/status/ids.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const { session, owner, key } = caller(event);
	return { circle: await guarded(() => readCircle(session, owner, key)) };
};

const refused = (cause: unknown) =>
	console.error('[status] change refused:', (cause as { code?: string }).code ?? 'error');

export const actions: Actions = {
	status: async (event) => {
		const { session, uri } = caller(event);
		const status = String((await event.request.formData()).get('status') ?? '').trim();
		if (!isEmoji(status)) return fail(400, { message: 'Pick a single emoji.' });
		try {
			await guarded(() => setStatus(session, uri, status));
		} catch (cause) {
			if ((cause as { status?: number }).status === 404) throw cause;
			refused(cause);
			return fail(502, { message: 'Your status wasn’t saved. Try again.' });
		}
	},
	add: async (event) => {
		const { session, key, mine } = caller(event);
		if (!mine) return fail(403, { message: 'Only the owner can add people.' });
		const handle = String((await event.request.formData()).get('handle') ?? '');
		try {
			await addMember(session, key, handle);
		} catch (cause) {
			if (cause instanceof NoSuchPerson)
				return fail(400, { message: 'No one with that handle was found.' });
			refused(cause);
			return fail(502, { message: 'They weren’t added. Try again.' });
		}
	},
	remove: async (event) => {
		const { session, key, mine } = caller(event);
		if (!mine) return fail(403, { message: 'Only the owner can remove people.' });
		const did = String((await event.request.formData()).get('did') ?? '');
		if (!DID.test(did)) return fail(400, { message: 'Not a person.' });
		try {
			await removeMember(session, key, did);
		} catch (cause) {
			refused(cause);
			return fail(502, { message: 'They weren’t removed. Try again.' });
		}
	},
	delete: async (event) => {
		const { session, key, mine } = caller(event);
		if (!mine) return fail(403, { message: 'Only the owner can delete a circle.' });
		try {
			await deleteCircle(session, key);
		} catch (cause) {
			refused(cause);
			return fail(502, { message: 'It wasn’t deleted. Try again.' });
		}
		redirect(303, '/');
	}
};
