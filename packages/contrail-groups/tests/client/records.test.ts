import { describe, expect, it } from 'vitest';
import {
	inviteExpired,
	isRoleId,
	parseAbout,
	parseBlob,
	parseConfig,
	parseConfirmation,
	parseDeclaration,
	parseInvite,
	parseJoinPolicy,
	parseJoinRequest,
	parseMembership,
	parsePolicy,
	parsePublishedPolicy,
	parseRole,
	parseRule,
	parseSpaceIndexEntry,
	parseWebsite,
	policyJson,
	sortRules,
	withinLimits
} from '../../src/client/records.js';

const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const blob = (mimeType = 'image/png', size = 1000) => ({
	$type: 'blob',
	ref: { $link: CID },
	mimeType,
	size
});

describe('about', () => {
	it('reads a full record', () => {
		expect(
			parseAbout({
				$type: 'org.atgrp.about',
				displayName: '  Riders ',
				description: 'We ride.',
				website: 'https://riders.example',
				avatar: blob()
			})
		).toEqual({
			displayName: 'Riders',
			description: 'We ride.',
			website: 'https://riders.example/',
			avatar: { cid: CID, mimeType: 'image/png', size: 1000 }
		});
	});

	it('reads a record without a name as no profile', () => {
		for (const value of [
			{},
			{ displayName: '' },
			{ displayName: '   ' },
			{ displayName: 7 },
			null,
			'x',
			[]
		]) {
			expect(parseAbout(value), JSON.stringify(value)).toBeNull();
		}
		expect(parseAbout({ displayName: 'x'.repeat(65) })).toBeNull();
	});

	it('drops a website that is not http(s), and a picture it would not serve', () => {
		const about = parseAbout({
			displayName: 'Riders',
			website: 'javascript:alert(1)',
			avatar: blob('image/svg+xml')
		});
		expect(about).toEqual({ displayName: 'Riders' });
		expect(
			parseAbout({ displayName: 'R', avatar: blob('image/png', 2_000_001) })?.avatar
		).toBeUndefined();
		expect(
			parseAbout({ displayName: 'R', avatar: { ...blob(), ref: { $link: 'Qmnope' } } })?.avatar
		).toBeUndefined();
		expect(
			parseAbout({ displayName: 'R', description: 'x'.repeat(20_001) })?.description
		).toBeUndefined();
	});
});

describe('fields', () => {
	it('takes only http and https websites', () => {
		expect(parseWebsite('https://a.example/x?y=1')).toBe('https://a.example/x?y=1');
		expect(parseWebsite(' http://a.example ')).toBe('http://a.example/');
		expect(parseWebsite('')).toBeNull();
		expect(parseWebsite(undefined)).toBeNull();
		for (const bad of [
			'javascript:alert(1)',
			'data:text/html,x',
			'ftp://a.example',
			'a.example',
			'//a.example'
		]) {
			expect(parseWebsite(bad), bad).toBeUndefined();
		}
	});

	it('knows the three join policies', () => {
		expect(['open', 'approval', 'invite'].map(parseJoinPolicy)).toEqual([
			'open',
			'approval',
			'invite'
		]);
		expect(parseJoinPolicy('closed')).toBeNull();
		expect(parseConfig({ joinPolicy: 'open' })).toEqual({ joinPolicy: 'open' });
		expect(parseConfig({ joinPolicy: 'vote' })).toBeNull();
		expect(parseConfig(null)).toBeNull();
	});

	it('counts graphemes and bytes as a lexicon does', () => {
		expect(withinLimits('a'.repeat(64), 64, 640)).toBe(true);
		expect(withinLimits('a'.repeat(65), 64, 640)).toBe(false);
		// Ten family emoji are ten graphemes, and 250 bytes.
		const family = '👨‍👩‍👧‍👦'.repeat(10);
		expect(withinLimits(family, 10, 640)).toBe(true);
		expect(withinLimits(family, 9, 640)).toBe(false);
		expect(withinLimits(family, 10, 249)).toBe(false);
	});

	it('reads a blob, and nothing shaped otherwise', () => {
		expect(parseBlob(blob())).toEqual({ cid: CID, mimeType: 'image/png', size: 1000 });
		expect(parseBlob({ ...blob(), $type: 'image' })).toBeNull();
		expect(parseBlob({ ...blob(), size: -1 })).toBeNull();
		expect(parseBlob({ cid: CID, mimeType: 'image/png' })).toBeNull();
	});
});

describe('roles and memberships', () => {
	it('reads a role by its key', () => {
		expect(
			parseRole('moderator', {
				displayName: 'Moderator',
				default: false,
				permissions: ['include:org.atgrp.authModerate', '', 7],
				canAssign: ['member']
			})
		).toEqual({
			id: 'moderator',
			displayName: 'Moderator',
			default: false,
			bot: false,
			permissions: ['include:org.atgrp.authModerate'],
			canAssign: ['member']
		});
		expect(parseRole('member', {})).toEqual({
			id: 'member',
			default: false,
			bot: false,
			permissions: [],
			canAssign: []
		});
	});

	it('takes role IDs of 3 to 64 lowercase letters and dashes', () => {
		expect(['admin', 'event-host', 'abc'].every(isRoleId)).toBe(true);
		for (const bad of ['ab', 'Admin', 'role1', 'a b', 'a'.repeat(65), '', null]) {
			expect(isRoleId(bad), String(bad)).toBe(false);
		}
		expect(parseRole('Bad', {})).toBeNull();
	});

	it('reads a membership, its member from the key', () => {
		expect(
			parseMembership('did:plc:bob', {
				roles: ['member', 'admin', 'member', 7],
				createdAt: '2026-12-01T10:00:00.000Z'
			})
		).toEqual({
			did: 'did:plc:bob',
			roles: ['member', 'admin'],
			createdAt: '2026-12-01T10:00:00.000Z'
		});
		expect(
			parseMembership('did:web:localhost:2583', { roles: [], createdAt: '2026-12-01T10:00:00Z' })
				?.did
		).toBe('did:web:localhost%3A2583');
		expect(parseMembership('self', { roles: [], createdAt: '2026-12-01T10:00:00Z' })).toBeNull();
		expect(
			parseMembership('did:plc:bob', { roles: 'member', createdAt: '2026-12-01T10:00:00Z' })
		).toBeNull();
		expect(parseMembership('did:plc:bob', { roles: [] })).toBeNull();
		expect(parseMembership('did:plc:bob', { roles: [], createdAt: 'yesterday' })).toBeNull();
	});

	it('reads a confirmation and a declaration', () => {
		expect(parseConfirmation({ createdAt: '2026-12-01T10:00:00Z' })).toEqual({
			createdAt: '2026-12-01T10:00:00Z'
		});
		expect(parseConfirmation({})).toBeNull();
		expect(parseDeclaration({ $type: 'org.atgrp.declaration' })).toEqual({});
		expect(parseDeclaration(null)).toBeNull();
	});
});

describe('rules and invites', () => {
	it('reads rules and sorts them for display', () => {
		const a = parseRule('3aaa', { title: 'Be kind', text: 'Always.', order: 2 })!;
		const b = parseRule('3bbb', { title: 'No spam', text: 'Ever.' })!;
		const c = parseRule('3ccc', { title: 'Helmets', text: 'On.', order: 1 })!;
		const d = parseRule('3aab', { title: 'Lights', text: 'At night.' })!;
		expect(sortRules([a, b, c, d]).map((r) => r.title)).toEqual([
			'Helmets',
			'Be kind',
			'Lights',
			'No spam'
		]);
		expect(parseRule('3aaa', { title: 'Only a title' })).toBeNull();
		expect(parseRule('3aaa', { title: 'T', text: 'x', order: -1 })?.order).toBeUndefined();
	});

	it('reads an invite and says when it has lapsed', () => {
		const invite = parseInvite({
			createdAt: '2026-12-01T10:00:00Z',
			expiresAt: '2026-12-08T10:00:00Z',
			message: 'Join us'
		})!;
		expect(invite).toEqual({
			createdAt: '2026-12-01T10:00:00Z',
			expiresAt: '2026-12-08T10:00:00Z',
			message: 'Join us'
		});
		expect(inviteExpired(invite, new Date('2026-12-08T09:59:59Z'))).toBe(false);
		expect(inviteExpired(invite, new Date('2026-12-08T10:00:00Z'))).toBe(true);
		expect(inviteExpired({})).toBe(false);
		expect(parseInvite({ message: 'no date' })).toBeNull();
	});

	it('reads a join request as a host lists it', () => {
		expect(
			parseJoinRequest({
				member: 'did:plc:bob',
				createdAt: '2026-12-01T10:00:00Z',
				message: 'hi',
				actor: { did: 'did:plc:bob', handle: 'bob.example' }
			})
		).toEqual({
			member: 'did:plc:bob',
			createdAt: '2026-12-01T10:00:00Z',
			message: 'hi',
			handle: 'bob.example'
		});
		expect(parseJoinRequest({ member: 'bob', createdAt: '2026-12-01T10:00:00Z' })).toBeNull();
		expect(parseJoinRequest(undefined)).toBeNull();
	});
});

describe('policies and the space index', () => {
	const policy = {
		$type: 'org.atgrp.policy',
		publicRead: true,
		grants: [
			{ role: 'member', read: true, write: true },
			{
				role: 'admin',
				read: true,
				permissions: ['space:org.atgrp.meta?collection=org.atgrp.about']
			},
			{ role: 'member', read: false },
			{ read: true }
		]
	};

	it('reads a group policy, one grant per role', () => {
		expect(parsePolicy(policy)).toEqual({
			publicRead: true,
			unlisted: false,
			grants: [
				{ role: 'member', read: true, write: true, permissions: [] },
				{
					role: 'admin',
					read: true,
					write: false,
					permissions: ['space:org.atgrp.meta?collection=org.atgrp.about']
				}
			]
		});
		expect(parsePolicy({ $type: 'com.atproto.memberspace.policy', grants: [] })).toBeNull();
		expect(parsePolicy({ publicRead: true })).toBeNull();
	});

	it('writes a policy back as the host takes it', () => {
		const parsed = parsePolicy(policy)!;
		expect(parsePolicy(policyJson(parsed))).toEqual(parsed);
		expect(policyJson(parsed).$type).toBe('org.atgrp.policy');
	});

	it('reads the policy a host publishes in a space', () => {
		expect(parsePublishedPolicy({ $type: 'com.atproto.space.policy', policy })?.publicRead).toBe(
			true
		);
		expect(
			parsePublishedPolicy({
				policy: { $type: 'com.atproto.memberspace.policy', publicRead: true }
			})
		).toBeNull();
		expect(parsePublishedPolicy({})).toBeNull();
	});

	it('reads a space index entry', () => {
		const space = 'at:space/did:plc:group/community.lexicon.calendar.collection/self';
		expect(parseSpaceIndexEntry({ space, createdAt: '2026-12-01T10:00:00Z' })).toEqual({
			space,
			ref: {
				authority: 'did:plc:group',
				type: 'community.lexicon.calendar.collection',
				key: 'self'
			},
			createdAt: '2026-12-01T10:00:00Z'
		});
		expect(
			parseSpaceIndexEntry({ space: 'at://did:plc:group/x', createdAt: '2026-12-01T10:00:00Z' })
		).toBeNull();
	});
});
