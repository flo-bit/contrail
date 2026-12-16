// What every part of a `Groups` instance shares.
import type { GroupAt, GroupRef, HostDirectory } from './hosts.js';
import { locateGroup } from './hosts.js';
import type { IdentityResolver } from './identity.js';
import type { ServiceTokens } from './service-auth.js';
import type { Transport } from './transport.js';

export interface Context {
	transport: Transport;
	identity: IdentityResolver;
	hosts: HostDirectory;
	/** People's service auth tokens, kept for the next call to the same method at the same host. */
	tokens: ServiceTokens;
}

export function locate(context: Context, group: GroupRef): Promise<GroupAt> {
	return locateGroup(context.transport, context.identity, group);
}
