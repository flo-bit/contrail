import { CLIENT_ASSERTION_KEY, COOKIE_SECRET, ORIGIN } from '$app/env/private';
// Side effect: loads the `com.atproto.*` types into the client.
import '@atcute/atproto';
import { createAtprotoAuth } from '@svelte-atproto/oauth/server';
import { cloudflareD1Sessions, cloudflareKV } from '@svelte-atproto/oauth/server/stores/cloudflare';
import { local, port } from '../server/config.js';
import { SCOPES } from '../status/ids.js';

export const atproto = createAtprotoAuth({
	origin: ORIGIN,
	devPort: port,
	...(local ? { network: local.network } : {}),
	cookieSecret: COOKIE_SECRET,
	clientAssertionKey: CLIENT_ASSERTION_KEY,
	scope: [...SCOPES],
	// One strongly consistent table, so a background renewal and a page load never refresh the
	// same grant twice.
	sessions: cloudflareD1Sessions('OAUTH_DB'),
	states: cloudflareKV('OAUTH_STATES', { ttl: 600 })
});
