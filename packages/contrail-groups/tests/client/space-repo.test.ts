// An account's own records in a space, through its session: `createSpaceRepo`.
import { beforeEach, describe, expect, it } from 'vitest';
import { GroupsError } from '../../src/client/errors.js';
import {
	blobCid,
	blobJson,
	createSpaceRepo,
	pictureHeaders,
	pictureType,
	type SpaceRepo
} from '../../src/client/index.js';
import { ALICE, FakeNetwork, GROUP, xrpcError, type Call } from './fixtures/network.js';

const SPACE = `at:space/${GROUP}/garden.atmo.posts/self`;
const POST = 'app.bsky.feed.post';
const failure = async (promise: Promise<unknown>) =>
	promise.then(
		() => ['resolved'],
		(e: unknown) =>
			e instanceof GroupsError ? [e.kind, e.reason, e.source] : [`other: ${String(e)}`]
	);

let network: FakeNetwork;
let calls: Call[];
let own: Record<string, (call: Call, request: Request) => Response | Promise<Response>>;
let repo: SpaceRepo;

beforeEach(async () => {
	network = await FakeNetwork.create();
	calls = [];
	own = {};
	repo = createSpaceRepo(network.session(ALICE, calls, own));
});

describe("an account's own records in a space", () => {
	it('are made in its own repo, on its own server, and nowhere public', async () => {
		const made = await repo.create(SPACE, POST, { text: 'hi' });
		expect(made.uri).toBe(`${SPACE}/${ALICE}/${POST}/${made.rkey}`);
		expect(calls[0].nsid).toBe('com.atproto.space.createRecord');
		expect(calls[0].body).toEqual({
			space: SPACE,
			repo: ALICE,
			collection: POST,
			record: { $type: POST, text: 'hi' }
		});
		expect(calls.some((call) => call.nsid.startsWith('com.atproto.repo.'))).toBe(false);
	});

	it('are replaced at a key, read back, listed and deleted', async () => {
		await repo.put(SPACE, POST, 'abc', { text: 'one' });
		await repo.put(SPACE, POST, 'abc', { text: 'two' });
		expect((await repo.get(SPACE, POST, 'abc'))?.value).toEqual({ $type: POST, text: 'two' });
		expect((await repo.list(SPACE, POST)).records.map((r) => r.rkey)).toEqual(['abc']);
		await repo.delete(SPACE, POST, 'abc');
		expect(await repo.get(SPACE, POST, 'abc')).toBeNull();
	});

	it('refuse a second create at one key', async () => {
		await repo.create(SPACE, POST, { text: 'one' }, 'abc');
		expect(await failure(repo.create(SPACE, POST, { text: 'two' }, 'abc'))).toEqual([
			'refused',
			'already-exists',
			'own-server'
		]);
	});

	it('never fall back to anything when the grant is missing', async () => {
		own['com.atproto.space.createRecord'] = () => xrpcError(403, 'ScopeMissingError');
		expect(await failure(repo.create(SPACE, POST, { text: 'hi' }))).toEqual([
			'reauthorize',
			'no-permission',
			'own-server'
		]);
		expect(calls).toHaveLength(1);
	});

	it('check the address before asking', async () => {
		expect((await failure(repo.create('at://x/y/z', POST, {})))[1]).toBe('invalid-request');
		expect((await failure(repo.put(SPACE, 'post', 'abc', {})))[1]).toBe('invalid-request');
		expect((await failure(repo.delete(SPACE, POST, '..')))[1]).toBe('invalid-request');
		expect(calls).toEqual([]);
	});

	it("read a group session's refusal as the host's", async () => {
		const asGroup = createSpaceRepo(
			network.session(GROUP, calls, {
				'com.atproto.space.putRecord': () => xrpcError(403, 'Forbidden')
			}),
			{ context: 'group-session' }
		);
		expect(await failure(asGroup.put(SPACE, POST, 'abc', {}))).toEqual([
			'refused',
			'no-permission',
			'host'
		]);
	});
});

describe('a file for a record in a space', () => {
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

	it("is uploaded to the account's own server, and cited by its own record", async () => {
		const blob = await repo.uploadBlob(PNG, 'image/png');
		expect(blob).toEqual({ cid: await blobCid(PNG), mimeType: 'image/png', size: PNG.byteLength });
		const upload = calls[0];
		expect(upload.nsid).toBe('com.atproto.repo.uploadBlob');
		expect(upload.headers.get('content-type')).toBe('image/png');
		await repo.create(SPACE, POST, { text: 'look', image: blobJson(blob) });
		expect(calls[1].body?.record).toMatchObject({
			image: { $type: 'blob', ref: { $link: blob.cid }, mimeType: 'image/png', size: 11 }
		});
		// Nothing was written anywhere public.
		expect(calls.map((call) => call.nsid)).toEqual([
			'com.atproto.repo.uploadBlob',
			'com.atproto.space.createRecord'
		]);
	});

	it('takes a Blob, and refuses an empty file, a bad type and one past the limit before sending', async () => {
		expect((await repo.uploadBlob(new Blob([PNG]), 'image/png')).cid).toBe(await blobCid(PNG));
		calls.length = 0;
		expect((await failure(repo.uploadBlob(new Uint8Array(), 'image/png')))[1]).toBe(
			'invalid-request'
		);
		expect((await failure(repo.uploadBlob(PNG, 'image png\r\nx: y')))[1]).toBe('invalid-request');
		expect(await failure(repo.uploadBlob(PNG, 'image/png', { maxBytes: 10 }))).toEqual([
			'too-large',
			undefined,
			'local'
		]);
		expect(calls).toEqual([]);
	});

	it('does not believe an answer that names other bytes', async () => {
		const other = await blobCid(new Uint8Array([1]));
		for (const blob of [
			{ $type: 'blob', ref: { $link: other }, mimeType: 'image/png', size: PNG.byteLength },
			{ $type: 'blob', ref: { $link: await blobCid(PNG) }, mimeType: 'image/png', size: 5 },
			'nope'
		]) {
			own['com.atproto.repo.uploadBlob'] = () =>
				new Response(JSON.stringify({ blob }), { headers: { 'content-type': 'application/json' } });
			expect(await failure(repo.uploadBlob(PNG, 'image/png'))).toEqual([
				'unavailable',
				undefined,
				'own-server'
			]);
		}
	});

	it('asks for the grant again when the server takes no upload of that type', async () => {
		own['com.atproto.repo.uploadBlob'] = () => xrpcError(403, 'ScopeMissingError');
		expect(await failure(repo.uploadBlob(PNG, 'image/png'))).toEqual([
			'reauthorize',
			'no-permission',
			'own-server'
		]);
	});
});

describe('what kind of picture bytes are', () => {
	it('reads PNG, JPEG and WebP by how they begin', () => {
		expect(pictureType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe(
			'image/png'
		);
		expect(pictureType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
		const webp = new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ');
		expect(pictureType(webp)).toBe('image/webp');
	});
	it('takes nothing else for a picture, whatever it is called', () => {
		const text = (value: string) => new TextEncoder().encode(value);
		expect(
			pictureType(text('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'))
		).toBe(null);
		expect(pictureType(text('<!doctype html><script>alert(1)</script>'))).toBe(null);
		expect(pictureType(text('GIF89a'))).toBe(null);
		expect(pictureType(text('XXXX\0\0\0\0WEBP'))).toBe(null);
		expect(pictureType(new Uint8Array())).toBe(null);
	});
});

describe('serving a picture out of a space', () => {
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

	it('keeps a members-only picture out of every shared cache', () => {
		const headers = pictureHeaders(PNG)!;
		expect(headers['cache-control']).toBe('private, max-age=3600');
		expect(headers['cache-control']).not.toContain('public');
		expect(headers.vary).toBe('cookie, authorization');
		expect(headers['content-type']).toBe('image/png');
		expect(headers['content-length']).toBe('10');
		expect(headers['x-content-type-options']).toBe('nosniff');
		expect(headers['content-security-policy']).toBe("default-src 'none'; sandbox");
		expect(headers['cross-origin-resource-policy']).toBe('same-origin');
	});

	it('never names a shared cache, whatever the lifetime', () => {
		expect(pictureHeaders(PNG, { maxAgeSeconds: 60.9 })!['cache-control']).toBe(
			'private, max-age=60'
		);
		expect(pictureHeaders(PNG, { maxAgeSeconds: -5 })!['cache-control']).toBe('private, max-age=0');
	});

	it('serves nothing that is not one of the three kinds of picture', () => {
		const svg = new TextEncoder().encode('<svg onload="alert(1)"/>');
		expect(pictureHeaders(svg)).toBeNull();
		expect(pictureHeaders(new Uint8Array())).toBeNull();
	});
});
