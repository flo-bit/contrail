import { describe, expect, it } from 'vitest';
import {
	actionsOf,
	CONFIRMED_GROUPS_SCOPE,
	GROUP_MANAGE_ADMIN_SCOPE,
	GROUP_MANAGE_BASIC_SCOPE,
	GROUP_MANAGE_MEMBERS_SCOPE,
	GROUP_META_READ_SCOPE,
	GROUP_MODERATE_SCOPE,
	GROUP_PICTURE_UPLOAD_SCOPE,
	GROUP_SPACES_CREATE_DELETE_SCOPE,
	groupAbilities,
	groupRepoWriteScope,
	groupSpaceReadScope,
	groupSpaceWriteScope,
	holdsBlob,
	holdsConfirmationGrant,
	holdsConfirmedGroups,
	holdsInboxCreate,
	holdsInboxRead,
	holdsMembersRead,
	holdsMetaRead,
	holdsParticipate,
	holdsRepoWrites,
	holdsRpc,
	hostRpcScope,
	holdsSpace,
	JOIN_REQUEST_SCOPE,
	mayAssign,
	mayRead,
	mayWrite,
	MEMBERS_READ_SCOPE,
	memberActions,
	MY_GROUPS_SCOPE,
	PARTICIPATE_SCOPES,
	PARTICIPATE_SCOPES_EXPANDED,
	PARTICIPATE_SET_SCOPE
} from '../../src/client/scopes.js';
import { groupHostAudience } from '../../src/client/ids.js';

const GROUP = 'did:plc:group';
const ME = 'did:plc:me';

describe('what an app asks for', () => {
	it('asks a person for the set, and beside it what the set lacks', () => {
		expect(PARTICIPATE_SCOPES).toEqual([
			'include:org.atgrp.authParticipate',
			'rpc:org.atgrp.internal.getActorGroups?aud=*',
			'rpc:org.atgrp.internal.getJoinRequest?aud=*',
			'rpc:org.atgrp.internal.getActorInvites?aud=*',
			'rpc:org.atgrp.internal.declineInvite?aud=*',
			'space:org.atgrp.members?authority=*&action=read_self'
		]);
		expect(MEMBERS_READ_SCOPE).toBe('space:org.atgrp.members?authority=*&skey=self&action=read');
	});

	it('names every scope of one space with the same key', () => {
		expect(GROUP_META_READ_SCOPE).toBe('space:org.atgrp.meta?authority=self&skey=self&action=read');
		expect(groupSpaceReadScope('community.lexicon.calendar.collection')).toBe(
			'space:community.lexicon.calendar.collection?authority=self&skey=self&action=read'
		);
		expect(
			groupSpaceWriteScope('community.lexicon.calendar.collection', [
				'community.lexicon.calendar.event',
				'community.lexicon.calendar.rsvp'
			])
		).toBe(
			'space:community.lexicon.calendar.collection?authority=self&skey=self&collection=community.lexicon.calendar.event&collection=community.lexicon.calendar.rsvp'
		);
		expect(groupRepoWriteScope('community.lexicon.calendar.event')).toBe(
			'repo:community.lexicon.calendar.event'
		);
	});
});

describe('holdsRpc', () => {
	const leave = 'org.atgrp.leaveGroup';

	it('reads both forms of an rpc grant', () => {
		expect(holdsRpc(`rpc:${leave}?aud=*`, leave)).toBe(true);
		expect(holdsRpc(`rpc?lxm=${leave}&aud=*`, leave)).toBe(true);
		expect(holdsRpc(`rpc?lxm=x.y.z&lxm=${leave}&aud=*`, leave)).toBe(true);
		expect(holdsRpc(`rpc:org.atgrp.requestJoin?aud=*`, leave)).toBe(false);
		expect(holdsRpc(`repo:${leave}`, leave)).toBe(false);
		expect(holdsRpc('', leave)).toBe(false);
	});

	it('holds for a named audience only when the grant is for it or for any', () => {
		const host = 'did:web:groups.example';
		expect(holdsRpc(`rpc:${leave}?aud=*`, leave, host)).toBe(true);
		expect(holdsRpc(`rpc:${leave}?aud=${host}`, leave, host)).toBe(true);
		expect(holdsRpc(`rpc:${leave}?aud=did:web:other.example`, leave, host)).toBe(false);
		// A grant for one host names its service, which is what a person's server is asked for.
		const service = hostRpcScope(leave, host);
		expect(service).toBe(`rpc:${leave}?aud=${encodeURIComponent(`${host}#atgrp`)}`);
		expect(holdsRpc(service, leave, host)).toBe(true);
		expect(holdsRpc(service, leave, `${host}#atgrp`)).toBe(true);
		expect(holdsRpc(service, leave, 'did:web:other.example')).toBe(false);
		expect(groupHostAudience(host)).toBe(`${host}#atgrp`);
		expect(groupHostAudience(`${host}#atgrp`)).toBe(`${host}#atgrp`);
		// A grant that names no audience grants nothing.
		expect(holdsRpc(`rpc:${leave}`, leave)).toBe(false);
	});

	it('counts the methods a permission set lists', () => {
		expect(holdsRpc(PARTICIPATE_SET_SCOPE, 'org.atgrp.requestJoin')).toBe(true);
		expect(holdsRpc(PARTICIPATE_SET_SCOPE, 'org.atgrp.internal.declineInvite')).toBe(true);
		expect(holdsRpc(PARTICIPATE_SET_SCOPE, 'org.atgrp.internal.getActorGroups')).toBe(false);
		expect(holdsRpc(GROUP_MANAGE_MEMBERS_SCOPE, 'org.atgrp.listJoinRequests')).toBe(true);
		expect(holdsRpc(GROUP_MANAGE_BASIC_SCOPE, 'org.atgrp.listJoinRequests')).toBe(false);
	});
});

describe('holdsSpace', () => {
	const meta = `at:space/${GROUP}/org.atgrp.meta/self`;

	it('reads the defaults as atproto does', () => {
		// No authority is the account's own; no skey is any key; no action is all four.
		expect(holdsSpace('space:org.atgrp.meta', { space: meta, self: GROUP })).toBe(true);
		expect(holdsSpace('space:org.atgrp.meta', { space: meta, self: ME })).toBe(false);
		expect(holdsSpace('space:org.atgrp.meta', { space: meta })).toBe(false);
		expect(holdsSpace('space:org.atgrp.meta?authority=*', { space: meta })).toBe(true);
		expect(holdsSpace(`space:org.atgrp.meta?authority=${GROUP}&skey=other`, { space: meta })).toBe(
			false
		);
		expect(holdsSpace('space:*?authority=*', { space: meta })).toBe(true);
	});

	it('writes only collections a grant names', () => {
		const write = { space: meta, action: 'update', collection: 'org.atgrp.about' } as const;
		expect(holdsSpace('space:org.atgrp.meta?authority=*', write)).toBe(false);
		expect(holdsSpace('space:org.atgrp.meta?authority=*&collection=org.atgrp.about', write)).toBe(
			true
		);
		expect(holdsSpace('space:org.atgrp.meta?authority=*&collection=*', write)).toBe(true);
		expect(holdsSpace('space:org.atgrp.meta?authority=*&collection=org.atgrp.config', write)).toBe(
			false
		);
		expect(
			holdsSpace('space:org.atgrp.meta?authority=*&collection=org.atgrp.about&action=create', write)
		).toBe(false);
	});

	it('lets `read` cover `read_self`, and never the other way', () => {
		const any = { authority: '*', type: 'org.atgrp.members', key: '*' };
		expect(holdsSpace(CONFIRMED_GROUPS_SCOPE, { space: any, action: 'read_self' })).toBe(true);
		expect(holdsSpace(CONFIRMED_GROUPS_SCOPE, { space: any, action: 'read' })).toBe(false);
		expect(
			holdsSpace('space:org.atgrp.members?authority=*&action=read', {
				space: any,
				action: 'read_self'
			})
		).toBe(true);
	});

	it('manages only with a `manage` grant', () => {
		expect(
			holdsSpace(GROUP_SPACES_CREATE_DELETE_SCOPE, {
				space: `at:space/${GROUP}/x.y.z/self`,
				self: GROUP,
				manage: 'create'
			})
		).toBe(true);
		expect(
			holdsSpace(GROUP_SPACES_CREATE_DELETE_SCOPE, {
				space: `at:space/${GROUP}/x.y.z/self`,
				self: GROUP,
				manage: 'update'
			})
		).toBe(false);
		expect(
			holdsSpace('space:*?collection=*', {
				space: `at:space/${GROUP}/x.y.z/self`,
				self: GROUP,
				manage: 'create'
			})
		).toBe(false);
	});

	it('ignores what is not a space grant, or not a space', () => {
		expect(
			holdsSpace('repo:org.atgrp.about rpc:x.y.z?aud=* nonsense ::', { space: meta, self: GROUP })
		).toBe(false);
		expect(holdsSpace('space:org.atgrp.meta?authority=*', { space: 'at://nope' })).toBe(false);
	});
});

describe("a person's sign-in", () => {
	// The set as a PDS hands it back, expanded.
	const expanded = [
		'atproto',
		'space:org.atgrp.meta?authority=*&skey=self&action=read',
		'space:org.atgrp.members?authority=*&skey=self&collection=org.atgrp.confirmation',
		`space:org.atgrp.inbox?skey=self&action=read&manage=create`,
		'rpc?lxm=org.atgrp.requestJoin&lxm=org.atgrp.cancelJoinRequest&lxm=org.atgrp.leaveGroup&aud=*'
	].join(' ');

	it('holds participation as the set, expanded, or one by one', () => {
		expect(holdsParticipate(PARTICIPATE_SET_SCOPE)).toBe(true);
		expect(holdsParticipate(expanded)).toBe(true);
		expect(holdsParticipate(PARTICIPATE_SCOPES_EXPANDED.join(' '))).toBe(true);
		expect(holdsParticipate('atproto')).toBe(false);
		expect(holdsParticipate(expanded.replace('&lxm=org.atgrp.leaveGroup', ''))).toBe(false);
		expect(
			holdsParticipate(expanded.replace('collection=org.atgrp.confirmation', 'collection=x.y.z'))
		).toBe(false);
	});

	it('reads each part', () => {
		expect(holdsMetaRead(expanded)).toBe(true);
		expect(
			holdsMetaRead('space:org.atgrp.meta?authority=did:plc:group&skey=self&action=read')
		).toBe(false);
		expect(holdsConfirmationGrant(expanded, 'create')).toBe(true);
		expect(holdsConfirmationGrant(expanded, 'delete', GROUP)).toBe(true);
		const one = `space:org.atgrp.members?authority=${GROUP}&collection=org.atgrp.confirmation&action=create`;
		expect(holdsConfirmationGrant(one, 'create')).toBe(false);
		expect(holdsConfirmationGrant(one, 'create', GROUP)).toBe(true);
		expect(holdsConfirmationGrant(one, 'delete', GROUP)).toBe(false);
		expect(holdsConfirmedGroups(CONFIRMED_GROUPS_SCOPE)).toBe(true);
		// The confirmation grant is keyed `self`, which a listing is not.
		expect(holdsConfirmedGroups(expanded)).toBe(false);
		expect(holdsMembersRead(MEMBERS_READ_SCOPE)).toBe(true);
		expect(holdsMembersRead(expanded)).toBe(true);
		expect(holdsMembersRead(CONFIRMED_GROUPS_SCOPE)).toBe(false);
		expect(holdsInboxRead(expanded, ME)).toBe(true);
		expect(holdsInboxCreate(expanded, ME)).toBe(true);
		expect(holdsInboxCreate('space:org.atgrp.inbox?action=read', ME)).toBe(false);
		expect(holdsRpc(MY_GROUPS_SCOPE, 'org.atgrp.internal.getActorGroups')).toBe(true);
		expect(holdsRpc(JOIN_REQUEST_SCOPE, 'org.atgrp.internal.getJoinRequest')).toBe(true);
	});
});

describe('a group session', () => {
	const none = groupAbilities('atproto', GROUP);

	it('offers nothing on a bare sign-in', () => {
		expect(Object.values(none).every((able) => able === false)).toBe(true);
	});

	it('reads the admin set as everything in meta and members', () => {
		const can = groupAbilities(`atproto ${GROUP_MANAGE_ADMIN_SCOPE}`, GROUP);
		expect(can).toEqual({
			readMeta: true,
			readMembers: true,
			editAbout: true,
			editConfig: true,
			editRules: true,
			editRoles: true,
			admit: true,
			assignRoles: true,
			removeMembers: true,
			invite: true,
			listInvites: true,
			listJoinRequests: true,
			denyJoinRequests: true,
			createSpaces: false,
			deleteSpaces: false,
			updateSpaces: false,
			uploadPicture: false
		});
	});

	it('reads each smaller set as what it lists', () => {
		const basic = groupAbilities(GROUP_MANAGE_BASIC_SCOPE, GROUP);
		expect([
			basic.editAbout,
			basic.editRules,
			basic.editConfig,
			basic.editRoles,
			basic.admit
		]).toEqual([true, true, false, false, false]);
		const members = groupAbilities(GROUP_MANAGE_MEMBERS_SCOPE, GROUP);
		expect([
			members.admit,
			members.assignRoles,
			members.removeMembers,
			members.invite,
			members.listJoinRequests,
			members.editAbout
		]).toEqual([true, true, true, true, true, false]);
		const moderate = groupAbilities(GROUP_MODERATE_SCOPE, GROUP);
		expect([moderate.removeMembers, moderate.admit, moderate.assignRoles]).toEqual([
			true,
			false,
			false
		]);
	});

	it('reads the concrete scope a host hands back, for that group only', () => {
		const granted = [
			'atproto',
			`space:org.atgrp.meta?authority=${GROUP}&skey=self&action=read`,
			`space:org.atgrp.meta?authority=${GROUP}&skey=self&collection=org.atgrp.about&action=read&action=create&action=update&action=delete`,
			`space:org.atgrp.members?authority=${GROUP}&skey=self&collection=org.atgrp.membership&action=read&action=create`,
			'rpc:org.atgrp.listJoinRequests?aud=*',
			'blob:image/png'
		].join(' ');
		const can = groupAbilities(granted, GROUP);
		expect([
			can.readMeta,
			can.editAbout,
			can.editConfig,
			can.admit,
			can.assignRoles,
			can.listJoinRequests,
			can.denyJoinRequests,
			can.uploadPicture
		]).toEqual([true, true, false, true, false, true, false, true]);
		expect(groupAbilities(granted, 'did:plc:other').editAbout).toBe(false);
	});

	it('reads space management and uploads', () => {
		const can = groupAbilities(
			`${GROUP_SPACES_CREATE_DELETE_SCOPE} space:*?manage=update ${GROUP_PICTURE_UPLOAD_SCOPE}`,
			GROUP
		);
		expect([can.createSpaces, can.deleteSpaces, can.updateSpaces, can.uploadPicture]).toEqual([
			true,
			true,
			true,
			true
		]);
		expect(holdsBlob('blob:image/*', 'image/webp')).toBe(true);
		expect(holdsBlob('blob:*/*', 'image/webp')).toBe(true);
		expect(holdsBlob('blob?accept=image/png', 'image/webp')).toBe(false);
	});
});

describe('holdsRepoWrites', () => {
	const event = 'community.lexicon.calendar.event';

	it('reads each form a repo grant takes', () => {
		expect(holdsRepoWrites(`repo:${event}`, event)).toBe(true);
		expect(holdsRepoWrites('repo:*', event)).toBe(true);
		expect(holdsRepoWrites(`repo?collection=${event}`, event)).toBe(true);
		expect(holdsRepoWrites(`repo:${encodeURIComponent(event)}`, event)).toBe(true);
		expect(holdsRepoWrites('repo:org.atgrp.declaration', event)).toBe(false);
	});

	it('needs every write: create, update and delete', () => {
		expect(holdsRepoWrites(`repo:${event}?action=create&action=update`, event)).toBe(false);
		expect(
			holdsRepoWrites(
				`repo:${event}?action=create&action=update repo:${event}?action=delete`,
				event
			)
		).toBe(true);
	});

	it('counts a grant it cannot decode as none, and still reads the others', () => {
		expect(holdsRepoWrites('repo:%E0%A4%A', event)).toBe(false);
		expect(holdsRepoWrites(`repo:%E0%A4%A repo:${event}`, event)).toBe(true);
		expect(holdsRepoWrites(`space:x.y.z?collection=${event} rpc:${event}?aud=*`, event)).toBe(
			false
		);
	});
});

describe('what a role allows', () => {
	it('reads each action from the permission that grants it', () => {
		const of = (...permissions: string[]) => [...actionsOf(permissions)].sort();
		expect(of('include:org.atgrp.authManageAdmin')).toEqual(
			[
				'admit',
				'eject',
				'group.configure',
				'invite',
				'mod.read',
				'mod.resolve',
				'role.assign'
			].sort()
		);
		expect(of('include:org.atgrp.authManageMembers')).toEqual([
			'admit',
			'eject',
			'invite',
			'role.assign'
		]);
		expect(of('include:org.atgrp.authModerate')).toEqual(['eject', 'mod.read', 'mod.resolve']);
		expect(of('include:org.atgrp.authManageBasic')).toEqual([]);
		expect(of('space:*?manage=create&manage=delete')).toEqual(['space.create', 'space.delete']);
		expect(of('space:*?manage=update')).toEqual(['space.configure']);
		expect(of('space:*?collection=com.atproto.label.record')).toEqual(['label']);
		expect(
			of('space:org.atgrp.members?skey=self&collection=org.atgrp.membership&action=create')
		).toEqual(['admit']);
		expect(of('repo:*', 'nonsense')).toEqual([]);
		// The founder's admin role, as a new group has it.
		expect(
			of(
				'include:org.atgrp.authManageAdmin',
				'space:*?collection=com.atproto.label.record',
				'space:*?manage=update',
				'space:*?manage=create&manage=delete',
				'space:*?collection=*',
				'repo:*'
			)
		).toHaveLength(11);
	});

	const roles = [
		{ id: 'admin', permissions: ['include:org.atgrp.authManageAdmin'], canAssign: ['*'] },
		{ id: 'host', permissions: ['include:org.atgrp.authManageMembers'], canAssign: ['member'] },
		{ id: 'greeter', permissions: [], canAssign: ['member', 'host'] },
		{ id: 'member', permissions: [], canAssign: [] }
	];

	it('adds roles up, with no order or deny', () => {
		expect(memberActions(roles, ['member']).size).toBe(0);
		expect(memberActions(roles, ['member', 'host']).has('admit')).toBe(true);
		expect(memberActions(roles, ['member', 'host']).has('group.configure')).toBe(false);
		expect(memberActions(roles, ['admin']).has('group.configure')).toBe(true);
	});

	it('counts `canAssign` only through a role that carries the action', () => {
		expect(mayAssign(roles, ['admin'], 'anything', 'role.assign')).toBe(true);
		expect(mayAssign(roles, ['host'], 'member', 'admit')).toBe(true);
		expect(mayAssign(roles, ['host'], 'host', 'admit')).toBe(false);
		// A greeter's list names host, but the role grants no action.
		expect(mayAssign(roles, ['greeter'], 'member', 'admit')).toBe(false);
		expect(mayAssign(roles, ['host', 'greeter'], 'host', 'role.assign')).toBe(false);
	});

	it('reads a space policy for a member', () => {
		const policy = {
			publicRead: false,
			unlisted: false,
			grants: [
				{ role: 'member', read: true, write: false, permissions: [] },
				{ role: 'host', read: true, write: true, permissions: [] }
			]
		};
		expect(mayRead(policy, ['member'])).toBe(true);
		expect(mayRead(policy, [])).toBe(false);
		expect(mayRead({ ...policy, publicRead: true }, [])).toBe(true);
		expect(mayWrite(policy, ['member'])).toBe(false);
		expect(mayWrite(policy, ['member', 'host'])).toBe(true);
		expect(mayWrite({ ...policy, publicRead: true }, [])).toBe(false);
	});
});
