import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { loadAlluviumExport } from "../src/adapters/alluvium";
import { createSqliteDatabase } from "../src/adapters/sqlite";
import {
  builtinZstdDecompress,
  MAX_FRAME_BYTES,
  ZstdFormatError,
  ZstdTruncatedError,
  zstdFrames,
} from "../src/adapters/zstd-frames";
import { initSchema, queryRecords, resolveConfig } from "../src/index";

/** A real export from alluvium's own encoder (`Accept: application/zstd`):
 * 2,000 synthetic calendar events and the end line in 99 zstd frames, the
 * frames shrunk for the test. `zstd -dc` gives 775,849 bytes, 2,001 lines,
 * with this SHA-256. */
const FIXTURE = new Uint8Array(
  readFileSync(fileURLToPath(new URL("./fixtures/alluvium/calendar-events.zst", import.meta.url).href)),
);
const FIXTURE_SHA256 = "4ad6613846d73a2dea0c9c86bdad6cdff1daf6ebbce435feb4069a35423b73bc";
const FIXTURE_FRAMES = 99;
const RECORDS = 2_000;
const EVENT = "community.lexicon.calendar.event";
const ENDPOINT = "https://alluvium.test";

async function* chunked(data: Uint8Array, sizes: number[]): AsyncGenerator<Uint8Array> {
  let at = 0;
  for (let i = 0; at < data.length; i += 1) {
    const size = sizes[i % sizes.length]!;
    yield data.slice(at, at + size);
    at += size;
  }
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function decodeAll(data: Uint8Array, sizes: number[]): Promise<Uint8Array> {
  const frames = await collect(zstdFrames(chunked(data, sizes)));
  return concat(frames.map((frame) => new Uint8Array(zstdDecompressSync(frame))));
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

describe("zstd frame walker", () => {
  it("splits a real multi-frame export, however the bytes arrive", async () => {
    // Node's own stream decoder stops after the first frame.
    expect(zstdDecompressSync(FIXTURE).length).toBeLessThan(10_000);
    for (const sizes of [[FIXTURE.length], [1], [7, 3, 4096], [65_536], [1 << 20]]) {
      const frames = await collect(zstdFrames(chunked(FIXTURE, sizes)));
      expect(frames).toHaveLength(FIXTURE_FRAMES);
      expect(sha256(concat(frames))).toBe(sha256(FIXTURE));
    }
    const text = await decodeAll(FIXTURE, [1000]);
    expect(text.length).toBe(775_849);
    expect(sha256(text)).toBe(FIXTURE_SHA256);
  });

  it("handles frames with and without checksums, raw and RLE blocks, and skippable frames", async () => {
    const big = new TextEncoder().encode("x".repeat(300_000) + "\n"); // RLE, several blocks
    const random = new Uint8Array(200_000);
    for (let i = 0; i < random.length; i += 1) random[i] = (i * 2654435761) >>> 24; // raw blocks
    const skippable = new Uint8Array([0x5a, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);
    const parts = [
      zstdCompressSync(big),
      skippable,
      zstdCompressSync(random, { params: { [constants.ZSTD_c_checksumFlag]: 1 } }),
      zstdCompressSync(new Uint8Array(0)),
    ].map((b) => new Uint8Array(b));
    const stream = concat(parts);
    const frames = await collect(zstdFrames(chunked(stream, [5, 999])));
    expect(frames).toHaveLength(3);
    const out = concat(frames.map((f) => new Uint8Array(zstdDecompressSync(f))));
    expect(sha256(out)).toBe(sha256(concat([big, random])));
  });

  it("refuses a stream cut inside a frame, and bytes that are not zstd", async () => {
    for (const cut of [1, 4, 5, 100, FIXTURE.length - 1]) {
      await expect(collect(zstdFrames(chunked(FIXTURE.subarray(0, cut), [64])))).rejects.toThrow(
        ZstdTruncatedError,
      );
    }
    const text = new TextEncoder().encode('{"uri":"at://x"}\n');
    await expect(collect(zstdFrames(chunked(text, [64])))).rejects.toThrow(ZstdFormatError);
  });

  it("bounds frame size and decoded size", async () => {
    // A skippable frame that claims 4 GiB is refused from its header alone.
    const huge = new Uint8Array([0x50, 0x2a, 0x4d, 0x18, 0xff, 0xff, 0xff, 0xff]);
    await expect(collect(zstdFrames(chunked(huge, [8])))).rejects.toThrow(/larger than allowed/);
    // A frame of raw blocks past the cap is refused before it is buffered whole.
    const noise = new Uint8Array(randomBytes(MAX_FRAME_BYTES + 256 * 1024));
    const big = new Uint8Array(zstdCompressSync(noise));
    await expect(collect(zstdFrames(chunked(big, [1 << 20])))).rejects.toThrow(/larger than allowed/);
    // A small frame that decodes to more than 64 MiB is refused by the decoder.
    const bomb = new Uint8Array(zstdCompressSync(new Uint8Array(80 * 1024 * 1024)));
    expect(bomb.length).toBeLessThan(MAX_FRAME_BYTES);
    const [frame] = await collect(zstdFrames(chunked(bomb, [bomb.length])));
    expect(() => builtinZstdDecompress()!(frame!)).toThrow();
  });
});

function config() {
  return resolveConfig({
    namespace: "com.example",
    profiles: [],
    constellation: false,
    orderedSource: { source: "jetstream", epoch: "zstd-test" },
    collections: { event: { collection: EVENT } },
  });
}

interface Served {
  accept: string | null;
  body: Uint8Array;
  contentType: string;
}

/** Serves the fixture the way alluvium does: frames as the body for
 * `Accept: application/zstd`, decoded lines otherwise. `cut` drops bytes
 * from the end of the first export response. */
function service(options: { cut?: number; ignoreAccept?: boolean } = {}) {
  const plain = FIXTURE_PLAIN;
  const endLine = JSON.parse(
    new TextDecoder().decode(plain).trimEnd().split("\n").at(-1)!,
  ) as { cursor: number; time_us: number };
  const served: Served[] = [];
  let exports = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const accept = new Headers(init?.headers).get("accept");
    if (url.pathname === "/alluvium/head") {
      return Response.json({ cursor: endLine.cursor, time_us: endLine.time_us, excludes: [] });
    }
    exports += 1;
    const framed = !options.ignoreAccept && (accept ?? "").includes("application/zstd");
    let body = framed ? FIXTURE : plain;
    const after = url.searchParams.get("after");
    if (after) {
      // A resumed export: the records after `after`, and an end line
      // counting them, in frames of 100 lines.
      const all = new TextDecoder().decode(plain).trimEnd().split("\n");
      const records = all.slice(0, -1);
      const rest = records.slice(records.findIndex((l) => l.includes(`"uri":"${after}"`)) + 1);
      const end = { ...JSON.parse(all.at(-1)!), records: rest.length };
      const restLines = [...rest, JSON.stringify(end)];
      const encoder = new TextEncoder();
      const groups: Uint8Array[] = [];
      for (let i = 0; i < restLines.length; i += 100) {
        const text = encoder.encode(restLines.slice(i, i + 100).join("\n") + "\n");
        groups.push(framed ? new Uint8Array(zstdCompressSync(text)) : text);
      }
      body = concat(groups);
    }
    if (exports === 1 && options.cut !== undefined) body = body.subarray(0, body.length - options.cut);
    const contentType = framed ? "application/zstd" : "application/x-ndjson";
    served.push({ accept, body, contentType });
    return new Response(body.slice(), {
      headers: {
        "content-type": contentType,
        "alluvium-cursor": String(endLine.cursor),
        "alluvium-time-us": String(endLine.time_us),
      },
    });
  };
  return { fetchImpl, served, endLine };
}

let FIXTURE_PLAIN: Uint8Array;

describe("Alluvium export over zstd", () => {
  it("prepares the uncompressed form", async () => {
    FIXTURE_PLAIN = await decodeAll(FIXTURE, [FIXTURE.length]);
    expect(sha256(FIXTURE_PLAIN)).toBe(FIXTURE_SHA256);
  });

  const load = async (
    fetchImpl: typeof fetch,
    endLine: { time_us: number },
    extra: Parameters<typeof loadAlluviumExport>[2] = {},
  ) => {
    const resolved = config();
    const db = createSqliteDatabase(":memory:");
    await initSchema(db, resolved);
    const result = await loadAlluviumExport(db, resolved, {
      endpoint: ENDPOINT,
      fetch: fetchImpl,
      now: () => Math.floor(endLine.time_us / 1000) + 60_000,
      transport: { batchSize: 300, maxAttempts: 3 },
      ...extra,
    });
    const count = (
      await db.prepare("SELECT COUNT(*) AS n FROM records_event").first<{ n: number }>()
    )?.n;
    return { result, count, db, resolved };
  };

  it("asks for frames and loads every record of a multi-frame export", async () => {
    const { fetchImpl, served, endLine } = service();
    const { result, count, db, resolved } = await load(fetchImpl, endLine);
    expect(served.map((s) => s.contentType)).toEqual(["application/zstd"]);
    expect(served[0]!.accept).toContain("application/zstd");
    expect(result.recordsLoaded).toBe(RECORDS);
    expect(count).toBe(RECORDS);
    const page = await queryRecords(db, resolved, { collection: EVENT, limit: 1 });
    expect(page.records).toHaveLength(1);
  });

  it("resumes after a stream cut inside a frame, without losing or repeating records", async () => {
    const { fetchImpl, served, endLine } = service({ cut: 20_000 });
    const { result, count } = await load(fetchImpl, endLine);
    expect(served).toHaveLength(2);
    expect(result.recordsLoaded).toBe(RECORDS);
    expect(count).toBe(RECORDS);
  });

  it("treats a stream that ends at a frame boundary without the end line as cut short", async () => {
    // Drop the last frame, which holds only the end line.
    const frames = await collect(zstdFrames(chunked(FIXTURE, [FIXTURE.length])));
    const { fetchImpl, endLine } = service({ cut: frames.at(-1)!.length });
    const { result, count } = await load(fetchImpl, endLine);
    expect(result.recordsLoaded).toBe(RECORDS);
    expect(count).toBe(RECORDS);

    // With one attempt it is an error, not a silent success.
    const once = service({ cut: frames.at(-1)!.length });
    await expect(
      load(once.fetchImpl, once.endLine, { transport: { maxAttempts: 1 } }),
    ).rejects.toThrow(/did not complete.*closing line/);
  });

  it("reads uncompressed lines without a zstd decoder, or from a server that ignores Accept", async () => {
    const plain = service();
    const a = await load(plain.fetchImpl, plain.endLine, { zstd: false });
    expect(plain.served[0]!.accept).not.toContain("zstd");
    expect(plain.served[0]!.contentType).toBe("application/x-ndjson");
    expect(a.count).toBe(RECORDS);

    const ignoring = service({ ignoreAccept: true });
    const b = await load(ignoring.fetchImpl, ignoring.endLine);
    expect(b.count).toBe(RECORDS);
  });
});
