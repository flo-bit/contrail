import { atproto } from '#lib/atproto/index.js';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
	// Every change comes from this app's own pages. The space host's callbacks carry their own
	// token and no cookie.
	const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(event.request.method);
	if (
		mutation &&
		!event.url.pathname.startsWith('/xrpc/') &&
		event.url.pathname !== '/api/cron' &&
		event.request.headers.get('origin') !== event.url.origin
	)
		return new Response('Same-origin requests required.', { status: 403 });
	const response = await atproto.handle({ event, resolve });
	const headers = new Headers(response.headers);
	// Everything here is personal or private: never store it in a shared cache.
	headers.set('cache-control', 'private, no-store');
	headers.set('referrer-policy', 'same-origin');
	headers.set('x-content-type-options', 'nosniff');
	headers.set('x-frame-options', 'DENY');
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
};

// An unexpected failure is logged by its kind only. A server's own message can name a person or
// a circle, and the default handler would print it whole. Errors the app raised itself and
// SvelteKit's own (404s) keep their defaults.
export const handleError: HandleServerError = ({ kind, error }) => {
	if (kind !== 'unknown') return;
	const failure = error as { code?: unknown; name?: unknown } | null;
	const what =
		typeof failure?.code === 'string'
			? failure.code
			: typeof failure?.name === 'string'
				? failure.name
				: 'error';
	console.error(`[status] request failed: ${what}`);
	return { message: 'Something went wrong.' };
};
