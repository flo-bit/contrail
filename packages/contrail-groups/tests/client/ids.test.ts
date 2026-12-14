import { describe, expect, it } from 'vitest';
import {
	declarationUri,
	inboxSpaceUri,
	isDid,
	isNsid,
	isRecordKey,
	membershipDid,
	membershipRkey,
	membersSpaceUri,
	metaSpaceUri,
	originDid,
	parseSpaceRecordUri,
	parseSpaceUri,
	spaceRecordUri,
	spaceUri
} from '../../src/client/ids.js';

const GROUP = 'did:plc:c3hv32bjktsriumos4js5pb7';

describe('space addresses', () => {
	it("writes the `at:space/` form, and a group's own spaces", () => {
		expect(spaceUri(GROUP, 'org.atgrp.meta')).toBe(`at:space/${GROUP}/org.atgrp.meta/self`);
		expect(metaSpaceUri(GROUP)).toBe(`at:space/${GROUP}/org.atgrp.meta/self`);
		expect(membersSpaceUri(GROUP)).toBe(`at:space/${GROUP}/org.atgrp.members/self`);
		expect(inboxSpaceUri('did:plc:alice')).toBe('at:space/did:plc:alice/org.atgrp.inbox/self');
		expect(spaceUri(GROUP, 'com.example.forum', 'general')).toBe(
			`at:space/${GROUP}/com.example.forum/general`
		);
	});

	it('reads a space URI back, and nothing else as one', () => {
		expect(parseSpaceUri(metaSpaceUri(GROUP))).toEqual({
			authority: GROUP,
			type: 'org.atgrp.meta',
			key: 'self'
		});
		for (const not of [
			`at://${GROUP}/space/org.atgrp.meta/self`,
			`at:space/${GROUP}/org.atgrp.meta`,
			`at:space/${GROUP}/org.atgrp.meta/self/${GROUP}/org.atgrp.about/self`,
			'at:space/not-a-did/org.atgrp.meta/self',
			`at:space/${GROUP}/notansid/self`,
			'',
			null,
			7
		]) {
			expect(parseSpaceUri(not), String(not)).toBeNull();
		}
	});

	it('writes and reads a record URI', () => {
		const uri = spaceRecordUri(
			membersSpaceUri(GROUP),
			'did:plc:bob',
			'org.atgrp.confirmation',
			'self'
		);
		expect(uri).toBe(
			`at:space/${GROUP}/org.atgrp.members/self/did:plc:bob/org.atgrp.confirmation/self`
		);
		expect(parseSpaceRecordUri(uri)).toEqual({
			authority: GROUP,
			type: 'org.atgrp.members',
			key: 'self',
			space: membersSpaceUri(GROUP),
			repo: 'did:plc:bob',
			collection: 'org.atgrp.confirmation',
			rkey: 'self'
		});
		expect(parseSpaceRecordUri(membersSpaceUri(GROUP))).toBeNull();
	});
});

describe('keys and names', () => {
	it("keys a membership by its member's DID, a did:web port written plainly", () => {
		expect(membershipRkey('did:plc:bob')).toBe('did:plc:bob');
		expect(membershipRkey('did:web:localhost%3A2583')).toBe('did:web:localhost:2583');
		expect(membershipDid('did:web:localhost:2583')).toBe('did:web:localhost%3A2583');
		expect(membershipDid('did:web:example.com')).toBe('did:web:example.com');
		expect(membershipDid('did:plc:bob')).toBe('did:plc:bob');
	});

	it("names the declaration and a host's own DID", () => {
		expect(declarationUri(GROUP)).toBe(`at://${GROUP}/org.atgrp.declaration/self`);
		expect(originDid('https://groups.example')).toBe('did:web:groups.example');
		expect(originDid('http://localhost:2600')).toBe('did:web:localhost%3A2600');
	});

	it('checks DIDs, NSIDs and record keys', () => {
		expect(isDid(GROUP)).toBe(true);
		expect(isDid('did:web:example.com')).toBe(true);
		expect(isDid('did:plc:')).toBe(false);
		expect(isDid('plc:abc')).toBe(false);
		expect(isDid('did:plc:a/b')).toBe(false);
		expect(isNsid('org.atgrp.meta')).toBe(true);
		expect(isNsid('org.atgrp')).toBe(false);
		expect(isNsid('org.atgrp.meta/self')).toBe(false);
		expect(isRecordKey('self')).toBe(true);
		expect(isRecordKey('did:plc:bob')).toBe(true);
		expect(isRecordKey('a/b')).toBe(false);
		expect(isRecordKey('..')).toBe(false);
		expect(isRecordKey('')).toBe(false);
	});
});
