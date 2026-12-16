// CIDs of what this package writes and what a server answers with. @atcute does the hashing.
import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, CODEC_RAW, create, toString } from '@atcute/cid';

/** The CID of a record's DRISL encoding. Records arrive as JSON, and @atcute/cbor reads their
 *  `$link` and `$bytes` as a link and bytes, as the repo host did. */
export async function recordCid(value: unknown): Promise<string> {
	return toString(await create(CODEC_DCBOR, encode(value)));
}

/** The CID of a blob's bytes: raw codec, SHA-256, as a PDS gives an upload. */
export async function blobCid(bytes: Uint8Array): Promise<string> {
	return toString(await create(CODEC_RAW, bytes));
}
