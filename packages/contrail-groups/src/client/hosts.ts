// Finding a group and its host. A group is an account; its host is the server its DID document
// names as its PDS. Before a person's server is asked to vouch for them to a host, the host is
// checked: it must describe itself with a DID whose document names an `#atgrp` service at that
// same origin, so a server that names another's DID cannot have service auth minted for that
// other one.
import { answerError, GroupsError, invalidInput } from './errors.js';
import { GROUP_HOST_SERVICE_ID, isDid, originDid } from './ids.js';
import {
	claimedHandle,
	pdsOrigin,
	serviceOrigin,
	type IdentityResolver
} from './identity.js';
import { BoundedCache, type Transport } from './transport.js';

const DESCRIBE_SERVER = 'com.atproto.server.describeServer';

export interface GroupHostInfo {
	origin: string;
	/** The host's own DID, checked to be its own: the audience of each service auth for it. */
	did: string;
}

/** A group and where it lives, as its DID document says. */
export interface GroupAt {
	did: string;
	/** The origin of its host. */
	origin: string;
}

export interface ResolvedGroup extends GroupAt {
	/** Null when the handle does not point back at the DID: an unverified handle is never shown. */
	handle: string | null;
}

/** A group as callers name it: a DID, a handle, or an already resolved group. */
export type GroupRef = string | GroupAt;

export interface HostDirectoryOptions {
	/** How long a checked host is kept, in ms. Default 10 minutes; 0 keeps nothing. */
	hostCacheTtlMs?: number;
	/** How long a failed check is kept, so a host that is down costs one wait a minute, not one
	 *  per page. Default 1 minute; 0 keeps nothing. */
	hostFailureTtlMs?: number;
}

const HOSTS_KEPT = 64;

type Checked = { info: GroupHostInfo } | { failure: GroupsError };

function notAGroupHost(message: string): GroupsError {
	return new GroupsError('not-a-group-host', message, { nsid: DESCRIBE_SERVER });
}

export class HostDirectory {
	readonly #transport: Transport;
	readonly #identity: IdentityResolver;
	readonly #checked = new BoundedCache<Checked>(HOSTS_KEPT);
	readonly #asking = new Map<string, Promise<GroupHostInfo>>();
	readonly #ttl: number;
	readonly #failureTtl: number;

	constructor(
		transport: Transport,
		identity: IdentityResolver,
		options: HostDirectoryOptions = {}
	) {
		this.#transport = transport;
		this.#identity = identity;
		this.#ttl = options.hostCacheTtlMs ?? 10 * 60 * 1000;
		this.#failureTtl = options.hostFailureTtlMs ?? 60 * 1000;
	}

	/** Whether `did`'s document names an `#atgrp` service at `origin`. */
	async #namesServiceAt(did: string, origin: string): Promise<boolean> {
		if (!did.startsWith('did:plc:') && !did.startsWith('did:web:')) return false;
		const document = await this.#identity.resolveDid(did).catch(() => null);
		return document !== null && serviceOrigin(document, GROUP_HOST_SERVICE_ID) === origin;
	}

	async #describe(origin: string): Promise<GroupHostInfo> {
		const answer = await this.#transport.xrpc(origin, DESCRIBE_SERVER, {});
		if (!answer.ok) throw answerError(DESCRIBE_SERVER, answer, 'anonymous');
		const { did } = answer.data;
		if (!isDid(did)) throw notAGroupHost('the server names no DID');
		const own = originDid(origin);
		if (did.toLowerCase() === own.toLowerCase()) {
			// Every server names its own did:web; a group host's document also names its #atgrp
			// service. A trusted origin is taken as the caller named it.
			if (this.#transport.isTrusted(origin) || (await this.#namesServiceAt(own, origin))) {
				return { origin, did: own };
			}
		} else if (await this.#namesServiceAt(did, origin)) {
			return { origin, did };
		}
		throw notAGroupHost(
			'the server names a DID whose document names no #atgrp service there: nothing is asked of it'
		);
	}

	/** The group host at `origin`, with its checked DID. Throws `not-a-group-host`, with no request
	 *  made, for an origin that is not asked, and after `describeServer` for a server whose DID's
	 *  document names no group host service there; `unavailable` when it does not answer. */
	async info(origin: string): Promise<GroupHostInfo> {
		const refusal = this.#transport.refusal(origin, 'group-host');
		if (refusal) {
			throw new GroupsError('not-a-group-host', `not asked as a group host: ${refusal}`, {
				source: 'local'
			});
		}
		if (new URL(origin).origin !== origin) throw invalidInput('not an origin');
		const kept = this.#checked.get(origin);
		if (kept) {
			if ('failure' in kept) throw kept.failure;
			return kept.info;
		}
		let pending = this.#asking.get(origin);
		if (!pending) {
			pending = this.#describe(origin).then(
				(info) => {
					this.#checked.set(origin, { info }, this.#ttl);
					return info;
				},
				(e: unknown) => {
					const failure =
						e instanceof GroupsError
							? e
							: new GroupsError('unavailable', 'the host could not be checked', { cause: e });
					this.#checked.set(origin, { failure }, this.#failureTtl);
					throw failure;
				}
			);
			const settled = pending.finally(() => this.#asking.delete(origin));
			settled.catch(() => {});
			this.#asking.set(origin, pending);
		}
		return pending;
	}

	/** What is known of a server as a group host without throwing: it passed the check, it is no
	 *  group host, or it could not be asked just now. */
	async check(origin: string): Promise<'host' | 'not-a-host' | 'unknown'> {
		try {
			await this.info(origin);
			return 'host';
		} catch (e) {
			return e instanceof GroupsError && e.kind === 'not-a-group-host' ? 'not-a-host' : 'unknown';
		}
	}

	clear(): void {
		this.#checked.clear();
		this.#asking.clear();
	}
}

/** The account `actor` (a handle or a DID) names, with the origin of its host and its handle when
 *  that points back at the DID. Null when there is no such account, or it names no host this
 *  package asks, or it could not be looked up. */
export async function resolveGroup(
	transport: Transport,
	identity: IdentityResolver,
	actor: string
): Promise<ResolvedGroup | null> {
	try {
		const named = actor.trim().replace(/^@/, '');
		const byDid: boolean = isDid(named);
		const did = byDid ? named : await identity.resolveHandle(named);
		const document = await identity.resolveDid(did);
		const origin = transport.allowedOrigin(pdsOrigin(document), 'group-host');
		if (!origin) return null;
		// A handle counts only when both sides agree: the document claims it, and it names the DID.
		const claimed = claimedHandle(document);
		let handle: string | null = null;
		if (claimed && (byDid || claimed === named.toLowerCase())) {
			const back = byDid ? await identity.resolveHandle(claimed).catch(() => null) : did;
			handle = back === did ? claimed : null;
		}
		return { did, handle, origin };
	} catch {
		return null;
	}
}

/** Where `group` lives. A DID or handle is looked up; a `GroupAt` is checked against the origin
 *  rules and taken as given. Throws `not-a-group-host` for a group at a host that is not asked,
 *  `refused` (`group-not-found`) for one that cannot be found. */
export async function locateGroup(
	transport: Transport,
	identity: IdentityResolver,
	group: GroupRef
): Promise<GroupAt> {
	if (typeof group !== 'string') {
		if (!isDid(group.did)) throw invalidInput('the group is not a DID');
		const origin = transport.allowedOrigin(group.origin, 'group-host');
		if (!origin) {
			throw new GroupsError('not-a-group-host', "the group's host is not one that is asked", {
				source: 'local'
			});
		}
		return { did: group.did, origin };
	}
	const named = group.trim().replace(/^@/, '');
	let did: string;
	let host: string | null;
	try {
		did = isDid(named) ? named : await identity.resolveHandle(named);
		host = pdsOrigin(await identity.resolveDid(did));
	} catch (e) {
		if (e instanceof GroupsError && e.kind !== 'unavailable') throw e;
		throw new GroupsError('refused', 'the group could not be found', {
			reason: 'group-not-found',
			source: 'local',
			cause: e
		});
	}
	const origin = transport.allowedOrigin(host, 'group-host');
	if (!origin) {
		throw new GroupsError('not-a-group-host', "the group's host is not one that is asked", {
			source: 'local'
		});
	}
	return { did, origin };
}
