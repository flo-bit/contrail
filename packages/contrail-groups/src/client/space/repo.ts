// Space reads and writes made with an account's own session at its own server: a person's own
// records at their PDS, a group's own records at its group host. No credential and no MAC: the
// server answering is the one that holds the records and the session.
import {
	answerError,
	GroupsError,
	invalidAnswer,
	invalidInput,
	sessionError,
	type CallContext
} from '../errors.js';
import { isDid, isNsid, isRecordKey, parseSpaceUri, spaceRecordUri } from '../ids.js';
import { parseBlob, type BlobRef } from '../records.js';
import { sessionAnswer, sessionXrpc, type AccountSession, type Limits } from '../session.js';
import { DEFAULT_ANSWER_LIMIT_BYTES, DEFAULT_TIMEOUT_MS, readAnswer } from '../transport.js';
import { blobCid } from './cid.js';

/** One record in a space, as its server answered. */
export interface SpaceRecord {
	uri: string;
	cid: string;
	collection: string;
	rkey: string;
	value: Record<string, unknown>;
}

export interface SessionIo {
	session: AccountSession;
	context: Extract<CallContext, 'own-session' | 'group-session'>;
	limits: Limits;
}

const PAGE = 100;

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** One of the account's own records in a space; null when it is not there. */
export async function getOwnRecord(
	io: SessionIo,
	space: string,
	collection: string,
	rkey: string
): Promise<SpaceRecord | null> {
	const nsid = 'com.atproto.space.getRecord';
	const repo = io.session.did;
	const answer = await sessionAnswer(
		io.session,
		nsid,
		{ query: { space, repo, collection, rkey } },
		io.context,
		io.limits
	);
	if (!answer.ok && answer.status === 400 && answer.error === 'RecordNotFound') return null;
	if (!answer.ok) throw answerError(nsid, answer, io.context);
	const uri = spaceRecordUri(space, repo, collection, rkey);
	if (answer.data.uri !== uri || typeof answer.data.cid !== 'string') {
		throw invalidAnswer(nsid, 'the answer is another record');
	}
	return { uri, cid: answer.data.cid, collection, rkey, value: asRecord(answer.data.value) };
}

/** The account's own records of `collection` in a space, at most `max`. */
export async function listOwnRecords(
	io: SessionIo,
	space: string,
	collection: string,
	max = 1000
): Promise<{ records: SpaceRecord[]; cutOff: boolean }> {
	const nsid = 'com.atproto.space.listRecords';
	const repo = io.session.did;
	const records: SpaceRecord[] = [];
	let cursor: string | undefined;
	for (;;) {
		const data = await sessionXrpc(
			io.session,
			nsid,
			{ query: { space, repo, collection, limit: String(PAGE), ...(cursor ? { cursor } : {}) } },
			io.context,
			io.limits
		);
		const page = Array.isArray(data.records) ? data.records : [];
		for (const entry of page) {
			const record = asRecord(entry);
			if (record.collection !== collection || !isRecordKey(record.rkey)) continue;
			if (typeof record.cid !== 'string') continue;
			if (records.length >= max) return { records, cutOff: true };
			records.push({
				uri: spaceRecordUri(space, repo, collection, record.rkey),
				cid: record.cid,
				collection,
				rkey: record.rkey,
				value: asRecord(record.value)
			});
		}
		const next = typeof data.cursor === 'string' ? data.cursor : undefined;
		if (!next || next === cursor || page.length === 0) return { records, cutOff: false };
		cursor = next;
	}
}

export interface WriteResult {
	uri: string;
	cid: string;
	rkey: string;
}

function written(nsid: string, data: Record<string, unknown>): WriteResult {
	const { uri, cid } = data;
	if (typeof uri !== 'string' || typeof cid !== 'string')
		throw invalidAnswer(nsid, 'no uri or cid');
	return { uri, cid, rkey: uri.slice(uri.lastIndexOf('/') + 1) };
}

type Mode = 'create' | 'put';

/** Creates (refused `already-exists` when one is there) or puts one of the account's own records
 *  in a space. Without `rkey`, a create takes a key the server makes. */
export async function writeOwnRecord(
	io: SessionIo,
	mode: Mode,
	space: string,
	collection: string,
	rkey: string | undefined,
	record: Record<string, unknown>
): Promise<WriteResult> {
	const nsid = mode === 'create' ? 'com.atproto.space.createRecord' : 'com.atproto.space.putRecord';
	const data = await sessionXrpc(
		io.session,
		nsid,
		{
			body: {
				space,
				repo: io.session.did,
				collection,
				...(rkey === undefined ? {} : { rkey }),
				record: { $type: collection, ...record }
			}
		},
		io.context,
		io.limits
	);
	return written(nsid, data);
}

/** Changes one of the account's own records that must already be there (refused
 *  `record-not-found` otherwise). */
export async function updateOwnRecord(
	io: SessionIo,
	space: string,
	collection: string,
	rkey: string,
	record: Record<string, unknown>
): Promise<void> {
	await sessionXrpc(
		io.session,
		'com.atproto.space.applyWrites',
		{
			body: {
				space,
				repo: io.session.did,
				writes: [
					{
						$type: 'com.atproto.space.applyWrites#update',
						collection,
						rkey,
						value: { $type: collection, ...record }
					}
				]
			}
		},
		io.context,
		io.limits
	);
}

export async function deleteOwnRecord(
	io: SessionIo,
	space: string,
	collection: string,
	rkey: string
): Promise<void> {
	await sessionXrpc(
		io.session,
		'com.atproto.space.deleteRecord',
		{ body: { space, repo: io.session.did, collection, rkey } },
		io.context,
		io.limits
	);
}

const UPLOAD_BLOB = 'com.atproto.repo.uploadBlob';

/** Uploads a file to the account's own server, for one of its own records to cite. The answer
 *  must name the bytes sent: their CID and their size. Until a record cites it the file is
 *  readable by nobody, and a server sweeps one no record takes. */
export async function uploadOwnBlob(
	io: SessionIo,
	bytes: Uint8Array | Blob,
	mimeType: string,
	maxBytes: number
): Promise<BlobRef> {
	const sent =
		bytes instanceof Blob ? new Uint8Array(await bytes.arrayBuffer()) : (bytes as Uint8Array);
	if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mimeType)) {
		throw invalidInput('not a media type');
	}
	if (sent.byteLength === 0) throw invalidInput('the file is empty');
	if (sent.byteLength > maxBytes) {
		throw new GroupsError('too-large', `the file is over ${maxBytes} bytes`, { source: 'local' });
	}
	let res: Response;
	try {
		res = await io.session.handle(`/xrpc/${UPLOAD_BLOB}`, {
			method: 'POST',
			signal: AbortSignal.timeout(io.limits.timeoutMs),
			headers: { 'content-type': mimeType },
			body: new Blob([sent as Uint8Array<ArrayBuffer>], { type: mimeType })
		});
	} catch (e) {
		throw sessionError(UPLOAD_BLOB, e, io.context);
	}
	const answer = await readAnswer(res, io.limits.maxAnswerBytes);
	if (!answer.ok) throw answerError(UPLOAD_BLOB, answer, io.context);
	const blob = parseBlob(answer.data.blob);
	const source = io.context === 'own-session' ? 'own-server' : 'host';
	if (!blob) throw invalidAnswer(UPLOAD_BLOB, 'no blob', source);
	if (blob.cid !== (await blobCid(sent)) || blob.size !== sent.byteLength) {
		throw invalidAnswer(UPLOAD_BLOB, 'the blob is not what was sent', source);
	}
	return blob;
}

/** An account's own repo in spaces, through its session at its own server. */
export interface SpaceRepo {
	readonly did: string;
	/** One of the account's own records; null when it is not there. */
	get(space: string, collection: string, rkey: string): Promise<SpaceRecord | null>;
	/** The account's own records of `collection`, at most `max` (default 1000). */
	list(
		space: string,
		collection: string,
		options?: { max?: number }
	): Promise<{ records: SpaceRecord[]; cutOff: boolean }>;
	/** Makes a record, at `rkey` or a key the server makes. Refused `already-exists`. */
	create(
		space: string,
		collection: string,
		record: Record<string, unknown>,
		rkey?: string
	): Promise<WriteResult>;
	/** Makes or replaces the record at `rkey`. */
	put(
		space: string,
		collection: string,
		rkey: string,
		record: Record<string, unknown>
	): Promise<WriteResult>;
	/** Deletes a record; one that is not there is no error. */
	delete(space: string, collection: string, rkey: string): Promise<void>;
	/** Uploads a file for one of the account's own records to cite, to its own server, and checks
	 *  the answer against the bytes. Put the result in a record with `blobJson`. The file belongs
	 *  to no space until a record in one cites it: from then on that space's readers can fetch it,
	 *  and nobody else. Never cite it from a public record as well, which
	 *  would make it public. `too-large` past `maxBytes` (default 2,000,000). Needs a `blob:` grant
	 *  for the type. */
	uploadBlob(
		bytes: Uint8Array | Blob,
		mimeType: string,
		options?: { maxBytes?: number }
	): Promise<BlobRef>;
}

export interface SpaceRepoOptions extends Partial<Limits> {
	/** `group-session` for a group's session at its group host, so a refusal reads as the host's.
	 *  Default: a person's own session at their own server. */
	context?: Extract<CallContext, 'own-session' | 'group-session'>;
}

/** The account's own records in spaces: written into its own repo in each space, on its own
 *  server, and never anywhere public. Nothing here checks who may write: the server does, by the
 *  session's grant (`reauthorize`, `no-permission`) and the space's policy. */
export function createSpaceRepo(
	session: AccountSession,
	options: SpaceRepoOptions = {}
): SpaceRepo {
	if (!isDid(session.did)) throw invalidInput('the session names no DID');
	const io: SessionIo = {
		session,
		context: options.context ?? 'own-session',
		limits: {
			timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			maxAnswerBytes: options.maxAnswerBytes ?? DEFAULT_ANSWER_LIMIT_BYTES
		}
	};
	function check(space: string, collection: string, rkey?: string) {
		if (!parseSpaceUri(space)) throw invalidInput('not a space URI');
		if (!isNsid(collection)) throw invalidInput('collection is not an NSID');
		if (rkey !== undefined && !isRecordKey(rkey)) throw invalidInput('not a record key');
	}
	return {
		did: session.did,
		async get(space, collection, rkey) {
			check(space, collection, rkey);
			return getOwnRecord(io, space, collection, rkey);
		},
		async list(space, collection, { max } = {}) {
			check(space, collection);
			return listOwnRecords(io, space, collection, max);
		},
		async create(space, collection, record, rkey) {
			check(space, collection, rkey);
			return writeOwnRecord(io, 'create', space, collection, rkey, record);
		},
		async put(space, collection, rkey, record) {
			check(space, collection, rkey);
			return writeOwnRecord(io, 'put', space, collection, rkey, record);
		},
		async delete(space, collection, rkey) {
			check(space, collection, rkey);
			return deleteOwnRecord(io, space, collection, rkey);
		},
		uploadBlob(bytes, mimeType, { maxBytes = 2_000_000 } = {}) {
			return uploadOwnBlob(io, bytes, mimeType, maxBytes);
		}
	};
}
