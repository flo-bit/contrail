import { P256Keypair } from "@atproto/crypto";
import {
  COMMIT_MAC_PROFILE,
  createCommitMacHeaders,
  createRecordMacHeaders,
  decapsulate,
  encapsulate,
  parseMacRequest,
  RECORD_MAC_PROFILE,
  RepoCommit,
  serializeRecord,
  verifyCredentialSig,
  verifyRepoStarFull,
  writeRepoStar,
} from "@atproto/space";
import {
  SpaceCredentialTransport,
  getPublishedSpacePolicy,
  getSpaceBlob,
} from "../../dist/index.js";
import { createSpacesWorker } from "../../dist/worker.js";

const collection = "garden.example.note";
const space = "at:space/did:plc:alice/garden.example.circle/self";
const provider = createSpacesWorker({
  projection: {
    namespace: "garden.example.circle",
    profiles: [],
    collections: { note: { collection, validate: true } },
  },
  lexicons: [
    {
      lexicon: 1,
      id: collection,
      defs: {
        main: {
          type: "record",
          key: "any",
          record: {
            type: "object",
            required: ["text"],
            properties: { text: { type: "string" } },
          },
        },
      },
    },
  ],
  spaceTypes: {
    "garden.example.circle": {
      collections: [collection],
      policy: { $type: "com.atproto.memberspace.policy" },
    },
  },
  service: {
    endpoint: "https://spaces.example",
    audience: "did:web:spaces.example#spaces",
  },
});
const picture = new TextEncoder().encode("not really a picture");
/** CIDv1, raw codec, sha-256, base32: what a PDS gives an uploaded blob. */
async function rawCid(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let bits = "";
  for (const byte of [0x01, 0x55, 0x12, 0x20, ...digest])
    bits += byte.toString(2).padStart(8, "0");
  let out = "b";
  for (let index = 0; index < bits.length; index += 5)
    out += "abcdefghijklmnopqrstuvwxyz234567"[
      parseInt(bits.slice(index, index + 5).padEnd(5, "0"), 2)
    ];
  return out;
}

export default {
  async fetch(_request, env, ctx) {
    const kem = await P256Keypair.create({ exportable: true });
    const { keyShare, sharedSecret } = await encapsulate(kem.did());
    const hostSecret = decapsulate(kem, keyShare);
    const record = await serializeRecord(collection, "one", {
      $type: collection,
      text: "private",
    });
    const commit = RepoCommit.fromRecords([record]).toCommit({
      space,
      repo: "did:plc:alice",
      rev: "3h4oqw2vvxpwz",
    });
    const macRequest = parseMacRequest(
      `mac=("atproto-space-commit";sf);keyid="${keyShare}";tag="${COMMIT_MAC_PROFILE}"`,
      COMMIT_MAC_PROFILE,
    );
    const { headers: commitHeaders } = createCommitMacHeaders(commit, {
      ...macRequest,
      sharedSecret: hostSecret,
    });
    const verified = await verifyRepoStarFull(writeRepoStar(commit, [record]), {
      space,
      repo: "did:plc:alice",
      keyShare,
      sharedSecret,
      headers: new Headers(commitHeaders),
    });
    const transport = new SpaceCredentialTransport(
      "local-credential",
      kem,
      Date.now() + 60_000,
      async (request) => {
        await verifyCredentialSig(
          Object.fromEntries(request.headers.entries()),
          kem.did(),
        );
        if (new URL(request.url).pathname.endsWith("getRecord")) {
          const parsedReq = parseMacRequest(
            request.headers.get("accept-signature") ?? undefined,
            RECORD_MAC_PROFILE,
          );
          const secret = decapsulate(kem, parsedReq.keyShare);
          const value = {
            $type: "com.atproto.space.policy",
            policy: {
              $type: "com.atproto.memberspace.policy",
              publishPolicy: true,
            },
          };
          const policyRecord = await serializeRecord(
            "com.atproto.space.policy",
            "self",
            value,
          );
          const uri = `${space}/did:plc:alice/com.atproto.space.policy/self`;
          const { headers: recordHeaders } = createRecordMacHeaders(
            uri,
            policyRecord.cid,
            { ...parsedReq, sharedSecret: secret },
          );
          return Response.json(
            { uri, cid: policyRecord.cid.toString(), value },
            { headers: recordHeaders },
          );
        }
        if (new URL(request.url).pathname.endsWith("getBlob")) {
          return new Response(
            new URL(request.url).searchParams.get("repo") === "did:plc:alice"
              ? picture
              : new TextEncoder().encode("something else"),
          );
        }
        return Response.json({ signed: true });
      },
    );
    const cid = await rawCid(picture);
    const blob = await getSpaceBlob(transport, "https://unused.example", {
      space,
      repo: "did:plc:alice",
      cid,
      maxBytes: 1024,
    });
    const tampered = await getSpaceBlob(transport, "https://unused.example", {
      space,
      repo: "did:plc:mallory",
      cid,
      maxBytes: 1024,
    }).then(
      () => false,
      (error) => error.code === "InvalidResponse",
    );
    const signed = await transport.fetch(
      "https://unused.example/xrpc/local",
      {},
      "did:plc:alice",
    );
    const policy = await getPublishedSpacePolicy(
      transport,
      "https://unused.example",
      space,
      { kemDidKey: kem.did() },
    );
    const listed = await provider
      .integrated(
        {
          ...env,
          SPACES_CREDENTIAL_ENCRYPTION_KEY:
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        },
        ctx,
      )
      .listSpaces({ userDid: "did:plc:alice" });
    return Response.json({
      star: verified.records.length === 1,
      policy: policy.publishPolicy === true,
      signature: (await signed.json()).signed,
      privateD1: listed.spaces.length === 0,
      blob: blob?.byteLength === picture.byteLength && tampered,
    });
  },
};
