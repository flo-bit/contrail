import {
	ORIGIN,
	SG_HTTPS_PORT,
	STATUS_DOMAIN,
	STATUS_HANDLES,
	STATUS_LEASE_SECONDS,
	STATUS_NETWORK,
	STATUS_NOTIFICATIONS,
	STATUS_PDS_URLS,
	STATUS_PLC_URL,
	STATUS_PORT
} from '$app/env/private';
import { snowglobeNetwork } from './network.js';

/** A local test network, or undefined for the public one. */
export const local = snowglobeNetwork({
	STATUS_NETWORK,
	STATUS_DOMAIN,
	STATUS_PLC_URL,
	STATUS_PDS_URLS,
	STATUS_HANDLES,
	SG_HTTPS_PORT
});

export const port = /^\d{4,5}$/.test(STATUS_PORT) ? Number(STATUS_PORT) : 5273;
/** Where this app is reached. Loopback when no public origin is set. */
export const appOrigin = ORIGIN || `http://127.0.0.1:${port}`;
export const networkFetch: typeof globalThis.fetch =
	local?.network.fetch ?? ((input, init) => globalThis.fetch(input, init));

/** A space host calls back only to a public https origin, so webhook notifications are on
 *  exactly then (and can be switched off). Without them, a page checks for news itself. */
export const notifications =
	appOrigin.startsWith('https://') && STATUS_NOTIFICATIONS !== 'off';

/** How long a person keeps reading the index after the circle's owner's server last
 *  confirmed they may: the longest a removal made elsewhere can go unnoticed. */
export const leaseMs = (() => {
	const seconds = Number(STATUS_LEASE_SECONDS);
	return Number.isInteger(seconds) && seconds >= 5 && seconds <= 3600 ? seconds * 1000 : 900_000;
})();
