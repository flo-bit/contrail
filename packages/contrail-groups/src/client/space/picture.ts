// Serving a picture read out of a space. A blob comes with no type a reader can trust (its
// writer chose it), and a page that served it as what it claims to be would run an SVG or an
// HTML file in its own origin. So the type is read from the bytes, and only three kinds of
// picture are served at all.

export type PictureType = 'image/png' | 'image/jpeg' | 'image/webp';

/** The kinds of picture this package serves and takes as uploads. */
export const PICTURE_TYPES: readonly PictureType[] = ['image/png', 'image/jpeg', 'image/webp'];

const SIGNATURES: readonly [type: PictureType, at: number, bytes: readonly number[]][] = [
	['image/png', 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
	['image/jpeg', 0, [0xff, 0xd8, 0xff]],
	// RIFF????WEBP
	['image/webp', 8, [0x57, 0x45, 0x42, 0x50]]
];

/** What kind of picture the bytes are, by how they begin: PNG, JPEG or WebP, else null. */
export function pictureType(bytes: Uint8Array): PictureType | null {
	for (const [type, at, signature] of SIGNATURES) {
		if (bytes.byteLength < at + signature.length) continue;
		if (type === 'image/webp' && String.fromCharCode(...bytes.subarray(0, 4)) !== 'RIFF') continue;
		if (signature.every((byte, i) => bytes[at + i] === byte)) return type;
	}
	return null;
}

/**
 * The response headers to serve a space's picture with, or null when the bytes are not a PNG,
 * JPEG or WebP (serve nothing then). The type is the bytes' own; nothing in the picture can run
 * (`nosniff`, a sandboxing CSP); no other site can embed it (`cross-origin-resource-policy`);
 * and only the reader's own browser may keep it (`private`), never a cache between, so a
 * picture some people may not see is never handed on, and one whose space stops being public
 * is not served from a cache afterwards.
 */
export function pictureHeaders(
	bytes: Uint8Array,
	{ maxAgeSeconds = 3600 }: { maxAgeSeconds?: number } = {}
): Record<string, string> | null {
	const type = pictureType(bytes);
	if (!type) return null;
	return {
		'content-type': type,
		'content-length': String(bytes.byteLength),
		'cache-control': `private, max-age=${Math.max(0, Math.trunc(maxAgeSeconds))}`,
		// The same address answers differently by who asks.
		vary: 'cookie, authorization',
		'x-content-type-options': 'nosniff',
		'content-security-policy': "default-src 'none'; sandbox",
		'cross-origin-resource-policy': 'same-origin'
	};
}
