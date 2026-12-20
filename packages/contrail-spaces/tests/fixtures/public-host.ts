// A group's host as an anonymous reader meets it: the DID document, a
// credential issued without a delegation, the published policy and the
// group's own repo, over a `protocol.fetch`. Requests are recorded by name.
import { jsonToLex } from "@atproto/lex-json";
import {
  COMMIT_MAC_PROFILE,
  createCommitMacHeaders,
  decapsulate,
  parseMacRequest,
  RepoCommit,
  serializeRecord,
  writeRepoStar,
} from "@atproto/space";
import { isPolicyRead, kem, kemMethod, publishedPolicy } from "./published-policy";

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

export async function publicHost(input: {
  group: string;
  space: string;
  /** Where the group's DID document says its host is. */
  origin: string;
  collection: string;
  /** The published policy; it must let anyone read. */
  policy: Record<string, unknown>;
  records: Record<string, Record<string, unknown>>;
}) {
  const { group, space, origin, collection, policy, records } = input;
  const serialized = [
    await serializeRecord("com.atproto.space.policy", "self", {
      $type: "com.atproto.space.policy",
      policy,
    } as never),
    ...(await Promise.all(
      Object.entries(records)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([rkey, value]) =>
          serializeRecord(collection as never, rkey as never, jsonToLex(value as never) as never),
        ),
    )),
  ];
  const commit = RepoCommit.fromRecords(serialized).toCommit({
    space: space as never,
    repo: group as never,
    rev: "3kaaaaaaaaaaa" as never,
  });
  const requests: string[] = [];
  return {
    requests,
    async fetch(request: RequestInfo | URL, init?: RequestInit) {
      const asked = new Request(request, init);
      const url = new URL(asked.url);
      requests.push(url.pathname.split(".").pop() || url.hostname);
      if (url.hostname === "plc.directory") {
        const did = decodeURIComponent(url.pathname.slice(1));
        return Response.json({
          id: did,
          verificationMethod: [kemMethod(did)],
          service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: origin }],
        });
      }
      if (url.pathname.endsWith("authorizeSpaceSync")) {
        const body = (await asked.json()) as { credentialKey: string; delegationToken?: string };
        if (body.delegationToken) throw new Error("an anonymous open sent a delegation");
        const now = Math.floor(Date.now() / 1000);
        return Response.json({
          spaceRev: commit.rev,
          credential: `${part({ typ: "atproto-space-credential+jwt", kid: "#atproto" })}.${part({
            iss: group,
            sub: space,
            iat: now,
            exp: now + 600,
            jti: crypto.randomUUID(),
            cnf: { kid: body.credentialKey },
          })}.signature`,
        });
      }
      if (isPolicyRead(url)) return publishedPolicy(asked, space, policy);
      if (url.pathname.endsWith("listWriters"))
        return Response.json({
          repos: [
            {
              $type: "com.atproto.space.defs#repoWrite",
              repo: commit.repo,
              repoRev: commit.rev,
              data: { $bytes: Buffer.from(commit.data).toString("base64") },
              spaceRev: commit.rev,
            },
          ],
        });
      if (url.pathname.endsWith("getRepo")) {
        const mac = parseMacRequest(asked.headers.get("accept-signature") ?? undefined, COMMIT_MAC_PROFILE)!;
        const chunks: Uint8Array[] = [];
        for await (const chunk of writeRepoStar(commit, serialized)) chunks.push(chunk);
        return new Response(Buffer.concat(chunks), {
          headers: {
            "content-type": "application/vnd.dasl.star",
            ...createCommitMacHeaders(commit, { ...mac, sharedSecret: decapsulate(kem, mac.keyShare) }).headers,
          },
        });
      }
      return new Response("unexpected", { status: 500 });
    },
  };
}
