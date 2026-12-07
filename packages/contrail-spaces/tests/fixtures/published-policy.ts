// A Space authority answering `getRecord` for its published policy the way a
// PDS or group host does: a record MAC over a fresh KEM share from the
// request's `Accept-Signature`.
import { P256Keypair, formatMultikey } from "@atproto/crypto";
import {
  createRecordMacHeaders,
  decapsulate,
  parseMacRequest,
  RECORD_MAC_PROFILE,
  serializeRecord,
} from "@atproto/space";
import type { SpaceAtUriString } from "@atproto/syntax";
import { parseSpaceUri } from "../../src/uri";

export const kem = await P256Keypair.create();

/** The `#atproto_kem` verification method for a DID document. */
export function kemMethod(did: string) {
  return {
    id: `${did}#atproto_kem`,
    type: "Multikey",
    controller: did,
    publicKeyMultibase: formatMultikey("ES256", kem.publicKeyBytes()),
  };
}

export function isPolicyRead(url: URL): boolean {
  return (
    url.pathname === "/xrpc/com.atproto.space.getRecord" &&
    url.searchParams.get("collection") === "com.atproto.space.policy"
  );
}

/** The verified answer for `space`'s `com.atproto.space.policy/self`. */
export async function publishedPolicy(
  request: Request,
  space: string,
  policy: Record<string, unknown>,
): Promise<Response> {
  const macRequest = parseMacRequest(
    request.headers.get("accept-signature") ?? undefined,
    RECORD_MAC_PROFILE,
  )!;
  const sharedSecret = decapsulate(kem, macRequest.keyShare);
  const value = { $type: "com.atproto.space.policy", policy };
  const record = await serializeRecord(
    "com.atproto.space.policy",
    "self",
    value as never,
  );
  const uri =
    `${space}/${parseSpaceUri(space).authorityDid}/com.atproto.space.policy/self` as SpaceAtUriString;
  const { headers } = createRecordMacHeaders(uri, record.cid, {
    ...macRequest,
    sharedSecret,
  });
  return Response.json(
    { uri, cid: record.cid.toString(), value },
    { headers },
  );
}
