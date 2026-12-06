import { atproto } from '#lib/atproto/index.js';
import type { Handle } from '@sveltejs/kit/hooks';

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
