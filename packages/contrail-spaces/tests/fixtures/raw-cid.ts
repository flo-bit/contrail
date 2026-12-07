import { createHash } from "node:crypto";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** CIDv1, raw codec, sha-256, base32: what a PDS gives an uploaded blob. */
export function rawCid(bytes: Uint8Array): string {
  const digest = createHash("sha256").update(bytes).digest();
  const cid = Uint8Array.from([0x01, 0x55, 0x12, 0x20, ...digest]);
  let bits = "";
  for (const byte of cid) bits += byte.toString(2).padStart(8, "0");
  let out = "b";
  for (let index = 0; index < bits.length; index += 5)
    out += BASE32[parseInt(bits.slice(index, index + 5).padEnd(5, "0"), 2)];
  return out;
}
