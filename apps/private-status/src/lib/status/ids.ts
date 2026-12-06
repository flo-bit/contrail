// Names and pure checks only, so both the server and the pages can import them.

/** The space type: one circle is one space, on its owner's server. */
export const CIRCLE = 'works.atmo.status.circle';
/** Each member's status: one record, key `self`, in their own repo in the circle. */
export const STATUS = 'works.atmo.status.current';
export const STATUS_RKEY = 'self';

const RECORDS = `collection=${STATUS}&action=read&action=create&action=update&action=delete`;

/** Circles of one's own: their status in them, and making, changing and deleting them. */
export const OWN_SCOPE = `space:${CIRCLE}?authority=self&${RECORDS}&manage=create&manage=update&manage=delete`;
/** Circles someone else added them to: reading them, and their own status there. Nothing to
 *  manage. */
export const MEMBER_SCOPE = `space:${CIRCLE}?authority=*&${RECORDS}`;
/** Everything the app asks for. No `repo:` scope: nothing is ever written in public. */
export const SCOPES = ['atproto', OWN_SCOPE, MEMBER_SCOPE] as const;

export const SUGGESTED = ['🟢', '🎧', '☕', '🍜', '🚲', '😴', '🌴', '🤒'] as const;

/** A circle's key is its name as typed, made safe for an address. */
export function circleKey(name: string): string | null {
	const key = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48);
	return key.length > 0 ? key : null;
}

export function circleUri(owner: string, key: string): string {
	return `at:space/${owner}/${CIRCLE}/${key}`;
}

export function circlePath(owner: string, key: string): string {
	return `/c/${owner}/${encodeURIComponent(key)}`;
}

export function parseCircleUri(uri: string): { owner: string; key: string } | null {
	const match = /^at:space\/(did:[a-z0-9]+:[A-Za-z0-9._:%-]+)\/([a-zA-Z0-9.-]+)\/([^/]+)$/.exec(uri);
	return match && match[2] === CIRCLE ? { owner: match[1], key: match[3] } : null;
}

/** Exactly one emoji: one grapheme that contains a pictographic character. */
export function isEmoji(value: string): boolean {
	if (value.length === 0 || new TextEncoder().encode(value).length > 64) return false;
	const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)];
	return graphemes.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value);
}
