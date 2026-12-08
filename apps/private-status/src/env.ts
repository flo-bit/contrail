import { defineEnvVars } from '@sveltejs/kit/env';

const optional = { schema: (value: string | undefined) => value ?? '' };
export const variables = defineEnvVars({
	ORIGIN: optional,
	COOKIE_SECRET: optional,
	CLIENT_ASSERTION_KEY: optional,
	SPACES_CREDENTIAL_ENCRYPTION_KEY: optional,
	CRON_SECRET: optional,
	STATUS_LEASE_SECONDS: optional,
	STATUS_NOTIFICATIONS: optional,
	STATUS_PORT: optional,
	// A local Snowglobe network. Set together by the integration run, never in production.
	STATUS_NETWORK: optional,
	STATUS_DOMAIN: optional,
	STATUS_PLC_URL: optional,
	STATUS_PDS_URLS: optional,
	STATUS_HANDLES: optional,
	SG_HTTPS_PORT: optional
});
