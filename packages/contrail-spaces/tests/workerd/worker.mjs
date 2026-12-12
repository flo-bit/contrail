import { P256Keypair, formatMultikey } from "@atproto/crypto";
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
const config = {
  projection: {
    namespace: "garden.example.circle",
    profiles: [],
    collections: {
      note: { collection, validate: true, queryable: { subject: {}, uri: {} } },
    },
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
            properties: {
              text: { type: "string" },
              subject: { type: "string" },
              uri: { type: "string" },
            },
          },
        },
      },
    },
  ],
  spaceTypes: {
    "garden.example.circle": {
      collections: [collection],
      policy: { $type: "com.atproto.memberspace.policy", publicRead: true },
    },
  },
  service: {
    endpoint: "https://spaces.example",
    audience: "did:web:spaces.example#spaces",
  },
};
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
    const address = (key) => `${space}/did:plc:alice/${collection}/${key}`;
    const record = await serializeRecord(collection, "one", {
      $type: collection,
      text: "private",
      uri: address("row000"),
    });
    const value = {
      $type: "com.atproto.space.policy",
      policy: {
        $type: "com.atproto.memberspace.policy",
        publishPolicy: true,
        publicRead: true,
      },
    };
    const policyRecord = await serializeRecord(
      "com.atproto.space.policy",
      "self",
      value,
    );
    const keys = [
      "one",
      ...Array.from(
        { length: 249 },
        (_, i) => `row${String(i).padStart(3, "0")}`,
      ),
    ];
    const records = [
      policyRecord,
      record,
      ...(await Promise.all(
        keys.slice(1).map((key, index) =>
          serializeRecord(collection, key, {
            $type: collection,
            text: key,
            subject: address(keys[1 + (index % 50)]),
            ...(index < 2 ? { uri: address(keys[index + 2]) } : {}),
          }),
        ),
      )),
    ];
    const commit = RepoCommit.fromRecords(records).toCommit({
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
    const verified = await verifyRepoStarFull(writeRepoStar(commit, records), {
      space,
      repo: "did:plc:alice",
      keyShare,
      sharedSecret,
      headers: new Headers(commitHeaders),
    });
    const respond = async (request) => {
      if (new URL(request.url).pathname.endsWith("getRecord")) {
        const parsedReq = parseMacRequest(
          request.headers.get("accept-signature") ?? undefined,
          RECORD_MAC_PROFILE,
        );
        const secret = decapsulate(kem, parsedReq.keyShare);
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
    };
    const transport = new SpaceCredentialTransport(
      "local-credential",
      kem,
      Date.now() + 60_000,
      async (request) => {
        await verifyCredentialSig(
          Object.fromEntries(request.headers.entries()),
          kem.did(),
        );
        return respond(request);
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
    let prepared = 0;
    let measurement;
    let replaceEdition = false;
    function recordCost(result) {
      measurement.statements++;
      measurement.rows += result.meta.rows_read;
      measurement.writes += result.meta.rows_written;
      return result;
    }
    function measure(statement) {
      return {
        bind(...values) {
          measurement.maxBinds = Math.max(measurement.maxBinds, values.length);
          return measure(statement.bind(...values));
        },
        async first() {
          return (await this.all()).results[0] ?? null;
        },
        async run() {
          return recordCost(await statement.run());
        },
        async all() {
          const result = recordCost(await statement.all());
          if (replaceEdition && result.results[0]?.uri) {
            replaceEdition = false;
            await env.DB.prepare(
              "UPDATE spaces_direct_grants SET edition = 'changed'",
            ).run();
          }
          return result;
        },
      };
    }
    const bindings = {
      ...env,
      DB: {
        prepare(sql) {
          prepared++;
          const statement = env.DB.prepare(sql);
          return measurement ? measure(statement) : statement;
        },
        batch(statements) {
          if (measurement) throw new Error("unexpected batch during read");
          return env.DB.batch(statements);
        },
      },
      SPACES_CREDENTIAL_ENCRYPTION_KEY:
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    };
    const did = commit.repo;
    const other = RepoCommit.fromRecords([record]).toCommit({
      space,
      repo: "did:plc:bob",
      rev: commit.rev,
    });
    const part = (value) =>
      btoa(JSON.stringify(value))
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
    let offline = false;
    const provider = (options = config) =>
      createSpacesWorker({
        scheduledReconcileMode: "public-only",
        ...options,
        protocol: {
          async fetch(input, init) {
            if (offline) throw new Error("unexpected network read");
            const request = new Request(input, init);
            const url = new URL(request.url);
            if (url.hostname === "plc.directory") {
              const did = decodeURIComponent(url.pathname.slice(1));
              return Response.json({
                id: did,
                verificationMethod: [
                  {
                    id: `${did}#atproto_kem`,
                    controller: did,
                    type: "Multikey",
                    publicKeyMultibase: formatMultikey(
                      "ES256",
                      kem.publicKeyBytes(),
                    ),
                  },
                ],
                service: [
                  {
                    id: "#atproto_pds",
                    type: "AtprotoPersonalDataServer",
                    serviceEndpoint: "https://unused.example",
                  },
                ],
              });
            }
            if (url.pathname.endsWith("authorizeSpaceSync")) {
              const { delegationToken, credentialKey } = await request.json();
              if (delegationToken) throw new Error("unexpected delegation");
              const iat = Math.floor(Date.now() / 1000);
              const header = part({
                typ: "atproto-space-credential+jwt",
                kid: "#atproto",
              });
              const claims = part({
                iss: did,
                sub: space,
                iat,
                exp: iat + 600,
                jti: crypto.randomUUID(),
                cnf: { kid: credentialKey },
              });
              return Response.json({
                credential: `${header}.${claims}.signature`,
                spaceRev: commit.rev,
              });
            }
            if (url.pathname.endsWith("listWriters"))
              return Response.json({
                repos: url.searchParams.has("cursor")
                  ? []
                  : [commit, other].map((writer) => ({
                      $type: "com.atproto.space.defs#repoWrite",
                      repo: writer.repo,
                      repoRev: writer.rev,
                      spaceRev: writer.rev,
                      data: {
                        $bytes: btoa(String.fromCharCode(...writer.data)),
                      },
                    })),
                ...(url.searchParams.has("cursor")
                  ? {}
                  : { cursor: commit.rev }),
              });
            if (url.pathname.endsWith("getRepo")) {
              const mac = parseMacRequest(
                request.headers.get("accept-signature"),
                COMMIT_MAC_PROFILE,
              );
              const secret = decapsulate(kem, mac.keyShare);
              const chunks = [];
              const writer =
                url.searchParams.get("repo") === other.repo ? other : commit;
              for await (const chunk of writeRepoStar(
                writer,
                writer === other ? [record] : records,
              ))
                chunks.push(chunk);
              return new Response(new Blob(chunks), {
                headers: {
                  "content-type": "application/vnd.dasl.star",
                  ...createCommitMacHeaders(writer, {
                    ...mac,
                    sharedSecret: secret,
                  }).headers,
                },
              });
            }
            return respond(request);
          },
        },
      });
    const runtime = provider().integrated(bindings, ctx);
    const listed = await runtime.listSpaces({ userDid: did });
    await runtime.follow({
      space,
      mode: "public",
      refreshMs: 300_000,
      maxAgeMs: 600_000,
    });
    const tasks = [];
    await provider().scheduled({}, bindings, {
      waitUntil(task) {
        tasks.push(task);
      },
    });
    await Promise.all(tasks);
    await runtime.authorizeSpace({ space, wait: true });
    offline = true;
    const read = { space, uris: [`${space}/${did}/${collection}/one`] };
    // A larger projection sharing this DB: nine collections, two field indexes.
    const extra = Array.from({ length: 8 }, (_, i) => `extra${i}`);
    const expanded = {
      ...config,
      projection: {
        ...config.projection,
        collections: {
          ...config.projection.collections,
          ...Object.fromEntries(
            extra.map((short) => [
              short,
              { collection: `garden.example.${short}`, validate: true },
            ]),
          ),
        },
      },
      lexicons: [
        ...config.lexicons,
        ...extra.map((short) => ({
          ...config.lexicons[0],
          id: `garden.example.${short}`,
        })),
      ],
    };
    const open = () => provider(expanded).integrated(bindings, ctx);
    const newest = { space, collection, limit: 1 };
    await open().listSpaceRecords(newest);
    const startup = [];
    for (let i = 0; i < 5; i++) {
      let instance;
      for (const phase of ["cold", "warm"]) {
        measurement = { statements: 0, rows: 0, writes: 0, maxBinds: 0 };
        const start = Date.now();
        instance ??= open();
        if (!(await instance.getAccess({ space })).read)
          throw new Error("lost grant");
        const page = await instance.listSpaceRecords(newest);
        if (page.records.length !== 1) throw new Error("missing first record");
        startup.push({ phase, ...measurement, ms: Date.now() - start });
        measurement = undefined;
      }
    }
    const freshRuntime = provider().integrated(bindings, ctx);
    const snapshot = await freshRuntime.getPublicSnapshot(read);
    const member = await freshRuntime.getSpaceRecord({
      space,
      collection,
      uri: `${space}/${other.repo}/${collection}/one`,
    });
    const start = Date.now();
    prepared = 0;
    const full = await freshRuntime.getPublicSnapshot({
      space,
      uris: keys
        .slice(0, 20)
        .map((key) => `${space}/${did}/${collection}/${key}`),
    });
    const localRead = { prepared, ms: Date.now() - start };
    measurement = { statements: 0, rows: 0, writes: 0, maxBinds: 0 };
    const base = { space, collection };
    const parents = keys.slice(1, 51).map(address);
    const { records: exact } = await freshRuntime.getSpaceRecords({
      ...base,
      uris: parents,
    });
    const matches = [];
    let cursor;
    do {
      const page = await freshRuntime.listSpaceRecords({
        ...base,
        cursor,
        limit: 200,
        filterIn: { field: "subject", values: parents },
      });
      matches.push(...page.records);
      cursor = page.cursor;
    } while (cursor && matches.length <= keys.length);
    // Both writers label row000. Only the authority's label should match.
    const labels = await freshRuntime.listSpaceRecords({
      ...base,
      did,
      filterIn: { field: "uri", values: parents },
    });
    const batchCost = { ...measurement };
    const mixed = await freshRuntime.getSpaceRecords({
      ...base,
      uris: [member.record.uri, ...parents, ...parents.slice(0, 29)],
    });
    const maxPage = await freshRuntime.listSpaceRecords({
      ...base,
      did,
      limit: 200,
      filterIn: { field: "subject", values: keys.slice(0, 80).map(address) },
    });
    const denied = await freshRuntime
      .getSpaceRecords({
        ...base,
        userDid: other.repo,
        uris: parents,
      })
      .then(
        () => false,
        (error) => error.code === "Forbidden",
      );
    replaceEdition = true;
    const fenced = await freshRuntime
      .getSpaceRecords({ ...base, uris: parents })
      .then(
        () => false,
        (error) => error.code === "Forbidden",
      );
    measurement = undefined;
    await runtime.unfollow({ space });
    const stopped = await runtime.getPublicSnapshot(read);
    return Response.json({
      localRead,
      startup,
      batchCost,
      batches:
        denied &&
        fenced &&
        !replaceEdition &&
        exact.length === 50 &&
        exact.every((row, i) => row?.uri === parents[i]) &&
        mixed.records.length === 80 &&
        mixed.records[0]?.uri === member.record.uri &&
        mixed.records[79]?.uri === parents[28] &&
        maxPage.records.length === 200 &&
        matches.length === 249 &&
        new Set(matches.map((row) => row.uri)).size === 249 &&
        matches.every((row) => parents.includes(row.value.subject)) &&
        labels.records.length === 3 &&
        labels.records.every((row) => row.did === did),
      star: verified.records.length === records.length,
      policy: policy.publishPolicy === true,
      signature: (await signed.json()).signed,
      privateD1: listed.spaces.length === 0,
      publicWatch:
        member.record.value.text === "private" &&
        snapshot?.records[0]?.value.text === "private" &&
        stopped === null &&
        full?.records.length === 20 &&
        full.records.every(Boolean),
      blob: blob?.byteLength === picture.byteLength && tampered,
    });
  },
};
