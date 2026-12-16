// A group's members space, read into plain objects: who is in it with which roles, the roles
// themselves, and the rules.
import {
	MEMBERSHIP_COLLECTION,
	ROLE_COLLECTION,
	RULE_COLLECTION,
	SPACE_INDEX_COLLECTION
} from './ids.js';
import {
	parseMembership,
	parseRole,
	parseRule,
	parseSpaceIndexEntry,
	sortRules,
	type GroupRole,
	type GroupRule,
	type SpaceIndexEntry
} from './records.js';
/** A record of a members space, however it was read: from the index, or a session. */
export type RosterRecord = { collection: string; rkey: string; value: unknown };
/** An account with a repo in the space; `empty` when that repo holds nothing. */
export type RosterWriter = { did: string; empty: boolean };

export interface RosterMember {
	did: string;
	/** Role IDs. */
	roles: string[];
	/** When the group wrote the membership. */
	joinedAt: string;
	/** Whether the member's own repo in the members space holds a record, which is their
	 *  confirmation: the same reading the group host's `accepted` makes. Absent when the writer
	 *  set was not read. */
	confirmed?: boolean;
}

export interface GroupRoster {
	members: RosterMember[];
	roles: GroupRole[];
	rules: GroupRule[];
	/** The group's listed spaces (its space index). `meta` and `members` are never in it. */
	spaces: SpaceIndexEntry[];
	/** More records were there than were read. */
	cutOff: boolean;
}

/** The group's own records in its members space, and optionally its writer set, as a roster.
 *  Records that do not parse are left out. */
export function rosterOf(
	records: readonly RosterRecord[],
	writers?: readonly RosterWriter[],
	cutOff = false
): GroupRoster {
	const confirmed = writers
		? new Set(writers.filter((writer) => !writer.empty).map((writer) => writer.did))
		: null;
	const roster: GroupRoster = { members: [], roles: [], rules: [], spaces: [], cutOff };
	for (const record of records) {
		if (record.collection === MEMBERSHIP_COLLECTION) {
			const membership = parseMembership(record.rkey, record.value);
			if (!membership) continue;
			roster.members.push({
				did: membership.did,
				roles: membership.roles,
				joinedAt: membership.createdAt,
				...(confirmed ? { confirmed: confirmed.has(membership.did) } : {})
			});
		} else if (record.collection === ROLE_COLLECTION) {
			const role = parseRole(record.rkey, record.value);
			if (role) roster.roles.push(role);
		} else if (record.collection === RULE_COLLECTION) {
			const rule = parseRule(record.rkey, record.value);
			if (rule) roster.rules.push(rule);
		} else if (record.collection === SPACE_INDEX_COLLECTION) {
			const entry = parseSpaceIndexEntry(record.value);
			if (entry) roster.spaces.push(entry);
		}
	}
	roster.rules = sortRules(roster.rules);
	return roster;
}
