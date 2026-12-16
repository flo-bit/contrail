// A group's meta space, read into what a page shows.
import {
	DEFAULT_JOIN_POLICY,
	parseAbout,
	parseConfig,
	parsePublishedPolicy,
	type BlobRef,
	type GroupPolicy,
	type JoinPolicy
} from './records.js';

export interface GroupMeta {
	did: string;
	/** `about.displayName`; null when the group has no readable about record. */
	name: string | null;
	description?: string;
	/** An http(s) URL. */
	website?: string;
	/** The group's picture: served by the index (`getSpaceBlob`) by its CID. */
	avatar?: BlobRef;
	/** From the group's config. A group without one is taken as its host takes it: `approval`.
	 *  Null for a config whose policy this package does not know. */
	joinPolicy: JoinPolicy | null;
	/** Whether the meta space's published policy lets anyone read it. */
	publicRead: boolean;
	/** The meta space's policy, when it is under `org.atgrp.policy`. */
	policy?: GroupPolicy;
}

type Value = Record<string, unknown> | null | undefined;

export function metaOf(did: string, about: Value, config: Value, policy: Value): GroupMeta {
	const profile = parseAbout(about);
	const published = parsePublishedPolicy(policy);
	return {
		did,
		name: profile?.displayName ?? null,
		...(profile?.description ? { description: profile.description } : {}),
		...(profile?.website ? { website: profile.website } : {}),
		...(profile?.avatar ? { avatar: profile.avatar } : {}),
		joinPolicy: config ? (parseConfig(config)?.joinPolicy ?? null) : DEFAULT_JOIN_POLICY,
		publicRead: published?.publicRead === true,
		...(published ? { policy: published } : {})
	};
}
