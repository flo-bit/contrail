import { describe, expect, it } from 'vitest';
import { circleKey, circleUri, isEmoji, parseCircleUri, SCOPES } from './ids';

describe('circle names', () => {
	it('turns a name into a key', () => {
		expect(circleKey('  The Flat (3rd floor) ')).toBe('the-flat-3rd-floor');
		expect(circleKey('!!!')).toBeNull();
	});
	it('round-trips its address', () => {
		const uri = circleUri('did:plc:abc', 'family');
		expect(parseCircleUri(uri)).toEqual({ owner: 'did:plc:abc', key: 'family' });
		expect(parseCircleUri('at:space/did:plc:abc/other.type.name/family')).toBeNull();
	});
});

describe('statuses', () => {
	it('accepts one emoji and nothing else', () => {
		for (const ok of ['🟢', '👨‍👩‍👧', '🇩🇪', '☕']) expect(isEmoji(ok)).toBe(true);
		for (const no of ['', 'a', '🟢🟢', 'ok 🟢', '1']) expect(isEmoji(no)).toBe(false);
	});
});

describe('permissions', () => {
	it('never asks for the public repository', () => {
		expect(SCOPES.some((scope) => scope.startsWith('repo:') || scope.includes('transition'))).toBe(
			false
		);
	});
});
