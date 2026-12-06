/**
 * Decoding a stream of many zstd frames, frame by frame.
 *
 * Alluvium stores exports as runs of independent zstd frames. Built-in
 * decoders are not reliable on such a stream: Node's `zlib` and `fetch`
 * before 24.22 / 26.10 stop after the first frame, Node 22's `fetch` does
 * not decode zstd at all, and workerd's `fetch` stops partway, all without
 * an error. Walking the frames here also bounds memory per frame and
 * detects a cut-off stream. So the adapter asks for the frames as the body
 * (`Accept: application/zstd`), finds each frame's end from the zstd format
 * itself (RFC 8878: frame header, block headers with their sizes, optional
 * checksum; skippable frames) and decodes one whole frame at a time with
 * the platform's built-in zstd.
 */

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC = 0x184d2a50;
const MAX_BLOCK_SIZE = 128 * 1024;
/** Alluvium's frames hold at most 4 MiB of lines; anything far larger is a
 * broken or hostile stream. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
/** Decoded bytes allowed per frame, against compression bombs. */
export const MAX_FRAME_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Thrown for bytes that are not a zstd frame. */
export class ZstdFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZstdFormatError";
  }
}

/** Thrown when the stream ends inside a frame. */
export class ZstdTruncatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZstdTruncatedError";
  }
}

export type ZstdDecompress = (frame: Uint8Array) => Uint8Array;

/** The platform's one-shot zstd decoder: `node:zlib`'s `zstdDecompressSync`
 * in Node 22.15+ and in Workers with `nodejs_compat`. Undefined elsewhere,
 * where the caller asks for uncompressed lines instead. Looked up without a
 * static import so that bundles for runtimes without `node:zlib` load. */
export function builtinZstdDecompress(): ZstdDecompress | undefined {
  try {
    const runtime = (globalThis as {
      process?: { getBuiltinModule?: (id: string) => unknown };
    }).process;
    const zlib = runtime?.getBuiltinModule?.("node:zlib") as
      | {
          zstdDecompressSync?: (
            data: Uint8Array,
            options?: { maxOutputLength?: number },
          ) => Uint8Array;
        }
      | undefined;
    const decompress = zlib?.zstdDecompressSync;
    if (typeof decompress !== "function") return undefined;
    return (frame) => decompress(frame, { maxOutputLength: MAX_FRAME_OUTPUT_BYTES });
  } catch {
    return undefined;
  }
}

function u32(buf: Uint8Array, at: number): number {
  return (
    (buf[at]! | (buf[at + 1]! << 8) | (buf[at + 2]! << 16) | (buf[at + 3]! << 24)) >>> 0
  );
}

/**
 * The length of the frame starting at `buf[start]`, `-1` when `buf` ends
 * before it does, and whether it is a skippable frame.
 */
export function frameLength(
  buf: Uint8Array,
  start: number,
  end: number,
): { length: number; skippable: boolean } {
  const incomplete = { length: -1, skippable: false };
  if (end - start < 4) return incomplete;
  const magic = u32(buf, start);
  if (((magic & SKIPPABLE_MASK) >>> 0) === SKIPPABLE_MAGIC) {
    if (end - start < 8) return incomplete;
    const length = 8 + u32(buf, start + 4);
    if (length > MAX_FRAME_BYTES) throw new ZstdFormatError("zstd frame larger than allowed");
    return { length: end - start >= length ? length : -1, skippable: true };
  }
  if (magic !== ZSTD_MAGIC) {
    throw new ZstdFormatError("not a zstd frame");
  }
  if (end - start < 5) return incomplete;
  const descriptor = buf[start + 4]!;
  if (descriptor & 0x08) throw new ZstdFormatError("zstd frame header has a reserved bit set");
  const singleSegment = (descriptor >> 5) & 1;
  const contentSizeFlag = descriptor >> 6;
  const checksum = (descriptor >> 2) & 1;
  const dictionaryId = [0, 1, 2, 4][descriptor & 3]!;
  const contentSize = [singleSegment, 2, 4, 8][contentSizeFlag]!;
  let at = start + 5 + (singleSegment ? 0 : 1) + dictionaryId + contentSize;
  for (;;) {
    if (end - at < 3) return incomplete;
    const header = buf[at]! | (buf[at + 1]! << 8) | (buf[at + 2]! << 16);
    const last = header & 1;
    const type = (header >> 1) & 3;
    const size = header >>> 3;
    if (type === 3) throw new ZstdFormatError("zstd block of reserved type");
    if (size > MAX_BLOCK_SIZE) throw new ZstdFormatError("zstd block larger than allowed");
    // A raw block holds `size` bytes, an RLE block one byte repeated
    // `size` times, a compressed block `size` bytes of compressed data.
    at += 3 + (type === 1 ? 1 : size);
    if (at - start > MAX_FRAME_BYTES) throw new ZstdFormatError("zstd frame larger than allowed");
    if (last) break;
  }
  at += checksum * 4;
  return { length: end >= at ? at - start : -1, skippable: false };
}

/**
 * Splits a byte stream into whole zstd frames, skipping skippable frames.
 * Throws {@link ZstdTruncatedError} when the stream ends inside a frame.
 */
export async function* zstdFrames(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  let buf = new Uint8Array(1 << 20);
  let start = 0;
  let end = 0;
  for await (const chunk of chunks) {
    if (end + chunk.length > buf.length) {
      // Move what is left to the front, and grow when that is not enough.
      const left = end - start;
      if (left + chunk.length > buf.length) {
        const next = new Uint8Array(Math.max(buf.length * 2, left + chunk.length));
        next.set(buf.subarray(start, end));
        buf = next;
      } else {
        buf.copyWithin(0, start, end);
      }
      start = 0;
      end = left;
    }
    buf.set(chunk, end);
    end += chunk.length;
    for (;;) {
      const { length, skippable } = frameLength(buf, start, end);
      if (length < 0) break;
      // A copy: the buffer is reused for later chunks.
      if (!skippable) yield buf.slice(start, start + length);
      start += length;
    }
    if (start === end) start = end = 0;
  }
  if (end > start) {
    throw new ZstdTruncatedError("zstd stream ended inside a frame");
  }
}
