// The package's constants, limits and scope tables, held to the lexicons kept in `lexicons/`
// (group host v0.14.0). Replacing those files with a newer release and running this says what
// moved.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as ids from '../../src/client/ids.js';
import * as records from '../../src/client/records.js';
import { GROUP_ACTIONS, PERMISSION_SETS } from '../../src/client/scopes.js';

type Json = Record<string, any>;

const root = join(import.meta.dirname, '../../lexicons/org/atgrp');
const lexicon = (name: string): Json =>
	JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8'));
const main = (name: string): Json => lexicon(name).defs.main;
const props = (name: string): Json => main(name).record.properties;

describe('names', () => {
	it('match the lexicons they name', () => {
		for (const [constant, file] of [
			['META_SPACE_TYPE', 'meta'],
			['MEMBERS_SPACE_TYPE', 'members'],
			['INBOX_SPACE_TYPE', 'inbox'],
			['DECLARATION_COLLECTION', 'declaration'],
			['ABOUT_COLLECTION', 'about'],
			['CONFIG_COLLECTION', 'config'],
			['ROLE_COLLECTION', 'role'],
			['MEMBERSHIP_COLLECTION', 'membership'],
			['CONFIRMATION_COLLECTION', 'confirmation'],
			['RULE_COLLECTION', 'rule'],
			['LABELER_COLLECTION', 'labeler'],
			['SPACE_INDEX_COLLECTION', 'space'],
			['INVITE_COLLECTION', 'invite'],
			['GROUP_POLICY_TYPE', 'policy'],
			['REQUEST_JOIN', 'requestJoin'],
			['CANCEL_JOIN_REQUEST', 'cancelJoinRequest'],
			['LEAVE_GROUP', 'leaveGroup'],
			['LIST_JOIN_REQUESTS', 'listJoinRequests'],
			['DENY_JOIN_REQUEST', 'denyJoinRequest'],
			['GET_VIEWER', 'internal/getViewer'],
			['REDEEM_INVITE_CODE', 'internal/redeemInviteCode'],
			['CREATE_GROUP', 'internal/createGroup'],
			['GET_ACTOR_GROUPS', 'internal/getActorGroups'],
			['GET_JOIN_REQUEST', 'internal/getJoinRequest'],
			['GET_ACTOR_INVITES', 'internal/getActorInvites'],
			['DECLINE_INVITE', 'internal/declineInvite'],
			['LIST_INVITES', 'internal/listInvites'],
			['GET_GROUP', 'internal/getGroup'],
			['LIST_MEMBERS', 'internal/listMembers'],
			['LIST_SPACE_RECORDS', 'internal/listSpaceRecords'],
			['GET_SPACE_BLOB', 'internal/getSpaceBlob']
		] as const) {
			expect((ids as Json)[constant], constant).toBe(lexicon(file).id);
		}
	});

	it('key every spec space and its `self` records as the lexicons do', () => {
		for (const space of ['meta', 'members', 'inbox'])
			expect(main(space).key).toBe(`literal:${ids.SELF_KEY}`);
		for (const record of ['about', 'config', 'confirmation', 'declaration', 'labeler']) {
			expect(main(record).key, record).toBe(`literal:${ids.SELF_KEY}`);
		}
		expect(main('meta').collections).toEqual(
			expect.arrayContaining([
				ids.ABOUT_COLLECTION,
				ids.CONFIG_COLLECTION,
				ids.SPACE_POLICY_COLLECTION
			])
		);
		expect(main('members').collections).toEqual(
			expect.arrayContaining([
				ids.SPACE_INDEX_COLLECTION,
				ids.ROLE_COLLECTION,
				ids.MEMBERSHIP_COLLECTION,
				ids.CONFIRMATION_COLLECTION,
				ids.RULE_COLLECTION
			])
		);
		expect(main('inbox').collections).toEqual([ids.INVITE_COLLECTION]);
	});
});

describe('limits', () => {
	it("are the lexicons'", () => {
		const about = props('about');
		expect([about.displayName.maxGraphemes, about.displayName.maxLength]).toEqual([
			records.NAME_MAX_GRAPHEMES,
			records.NAME_MAX_BYTES
		]);
		expect([about.description.maxGraphemes, about.description.maxLength]).toEqual([
			records.TEXT_MAX_GRAPHEMES,
			records.TEXT_MAX_BYTES
		]);
		const create = main('internal/createGroup').input.schema.properties;
		for (const field of ['displayName', 'description']) {
			expect(create[field].maxGraphemes).toBe(about[field].maxGraphemes);
			expect(create[field].maxLength).toBe(about[field].maxLength);
		}
		expect(main('internal/redeemInviteCode').input.schema.properties.code.maxLength).toBe(64);
		expect(about.avatar.accept).toEqual([...records.PICTURE_TYPES]);
		expect(about.avatar.maxSize).toBe(records.PICTURE_MAX_BYTES);
		expect(props('config').joinPolicy.knownValues).toEqual([...records.JOIN_POLICIES]);
		const role = props('role');
		expect(role.permissions.maxLength).toBe(records.PERMISSIONS_MAX);
		expect(role.permissions.items.maxLength).toBe(records.PERMISSION_MAX_LENGTH);
		expect(role.canAssign.maxLength).toBe(records.ROLES_MAX);
		expect(props('membership').roles.maxLength).toBe(records.ROLES_MAX);
		for (const [file, field] of [
			['rule', 'text'],
			['invite', 'message']
		] as const) {
			expect(props(file)[field].maxGraphemes, file).toBe(records.TEXT_MAX_GRAPHEMES);
		}
		const message = main('requestJoin').input.schema.properties.message;
		expect(message.maxGraphemes).toBe(records.TEXT_MAX_GRAPHEMES);
		expect(lexicon('policy').defs.main.properties.grants.maxLength).toBe(records.ROLES_MAX);
	});

	it('parse what each record lexicon requires, and nothing the lexicon lacks', () => {
		const sample: Json = {
			about: [{ displayName: 'Riders' }, records.parseAbout],
			config: [{ joinPolicy: 'open' }, records.parseConfig],
			confirmation: [{ createdAt: '2026-12-01T10:00:00Z' }, records.parseConfirmation],
			invite: [{ createdAt: '2026-12-01T10:00:00Z' }, records.parseInvite]
		};
		for (const [file, [value, parse]] of Object.entries(sample)) {
			expect(Object.keys(value), file).toEqual(main(file).record.required);
			const parsed = parse(value);
			expect(parsed, file).not.toBeNull();
			for (const key of Object.keys(parsed))
				expect(Object.keys(props(file)), `${file}.${key}`).toContain(key);
		}
		expect(main('membership').record.required).toEqual(['roles', 'createdAt']);
		expect(main('rule').record.required).toEqual(['title', 'text']);
		expect(main('space').record.required).toEqual(['space', 'createdAt']);
		expect(lexicon('defs').defs.joinRequest.required).toEqual(['member', 'createdAt']);
		expect(Object.keys(lexicon('policy').defs.grant.properties).sort()).toEqual([
			'permissions',
			'read',
			'role',
			'write'
		]);
	});
});

describe('permission sets', () => {
	/** A set's permissions as scopes, the way the group host's `scopes_of` writes them. */
	function scopesOf(set: Json): string[] {
		const out: string[] = [];
		for (const p of set.permissions as Json[]) {
			if (p.resource === 'rpc') {
				for (const lxm of p.lxm) out.push(`rpc:${lxm}?aud=${p.aud}`);
				continue;
			}
			const at = [`authority=${p.authority}`, `skey=${p.skey}`];
			const listed = (key: string) => ((p[key] ?? []) as string[]).map((v) => `${key}=${v}`);
			let query = [...at, ...listed('collection'), ...listed('action')];
			if (p.manage?.length && Array.isArray(p.collection)) {
				out.push(`space:${p.spaceType}?${query.join('&')}`);
				query = [...at, 'action=read'];
			}
			out.push(`space:${p.spaceType}?${[...query, ...listed('manage')].join('&')}`);
		}
		return out;
	}

	it('are written out here exactly as their lexicons list them', () => {
		const files = readdirSync(root).filter((name) => name.startsWith('auth'));
		expect(files.map((name) => `org.atgrp.${name.replace('.json', '')}`).sort()).toEqual(
			Object.keys(PERMISSION_SETS).sort()
		);
		for (const file of files) {
			const set = lexicon(file.replace('.json', ''));
			expect(set.defs.main.type).toBe('permission-set');
			expect([...PERMISSION_SETS[set.id]].sort(), set.id).toEqual(scopesOf(set.defs.main).sort());
		}
	});

	it('know every action the host names', () => {
		expect([...GROUP_ACTIONS].sort()).toEqual(
			[...lexicon('internal/defs').defs.action.knownValues].sort()
		);
	});
});
