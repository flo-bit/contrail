/** The service-auth `syncGraph` procedure and the generated Lexicons for
 * graphs. Offline: the PDS is a `fetch` stub and the token is verified with a
 * local resolver. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secp256k1PrivateKeyExportable } from "@atcute/crypto";
import type { AtprotoAudience, Did, Nsid } from "@atcute/lexicons/syntax";
import { createServiceJwt } from "@atcute/xrpc-server/auth";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Contrail } from "../src/contrail";
import { __resetPdsCachesForTests } from "../src/core/client";
import { buildLexiconBundle } from "../src/lexicons/generate";
import { describePublicService, ingestRecords, type ContrailConfig } from "../src/index";
import { createTestDb } from "./helpers";

const issuer = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" as Did;
const other = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb" as Did;
const audience = "did:web:api.example.com#contrail" as AtprotoAudience;
let keypair: Secp256k1PrivateKeyExportable;

beforeAll(async () => {
  keypair = await Secp256k1PrivateKeyExportable.createKeypair();
});
const violations: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  // A swallowed attempt to reach anything but the stub PDS still fails the test.
  expect(violations.splice(0)).toEqual([]);
});

const config = (methods: ("syncGraph" | "notifyOfUpdate")[] = ["syncGraph"]): ContrailConfig => ({
  namespace: "com.example",
  profiles: [],
  orderedSource: { source: "jetstream", epoch: "graphs-test" },
  graphs: { bluesky: "app.bsky.graph.follow", watch: "watch.atmo.graph.follow" },
  ...(methods.includes("notifyOfUpdate") ? { notify: true as const } : {}),
  serviceAuth: {
    audience,
    methods,
    resolver: {
      async resolve(did) {
        return {
          "@context": [],
          id: did,
          verificationMethod: [
            {
              id: `${did}#atproto`,
              type: "Multikey",
              controller: did,
              publicKeyMultibase: await keypair.exportPublicKey("multikey"),
            },
          ],
        };
      },
    },
  },
  collections: { post: { collection: "com.example.post", queryable: { topic: {} } } },
  logger: { log() {}, warn() {}, error() {} },
});

async function setup(cfg = config()) {
  __resetPdsCachesForTests();
  const db = createTestDb();
  const contrail = new Contrail({ ...cfg, db });
  await contrail.init();
  for (const did of [issuer, other]) {
    await db
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      // Complete rows: a missing handle would send getPDS to an identity service.
      .bind(did, `${did.slice(8, 12)}.test`, `https://pds-${did.slice(8, 12)}.test`, Date.now())
      .run();
  }
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (!url.hostname.endsWith(".test")) {
      violations.push(url.href);
      throw new Error(`unexpected request: ${url.href}`);
    }
    requests.push(`${url.searchParams.get("repo")} ${url.searchParams.get("collection")}`);
    return Response.json({
      records: [
        {
          uri: `at://${url.searchParams.get("repo")}/${url.searchParams.get("collection")}/a`,
          cid: "bafy",
          value: { subject: other },
        },
      ],
    });
  });
  const app = contrail.app();
  const call = async (body: unknown, jwt?: string) => {
    const response = await app.fetch(
      new Request("https://api.example.com/xrpc/com.example.syncGraph", {
        method: "POST",
        headers: { "content-type": "application/json", ...(jwt ? { authorization: `Bearer ${jwt}` } : {}) },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json().catch(() => null)) as any };
  };
  return { db, contrail, app, call, requests };
}

const token = (lxm = "com.example.syncGraph", iss: Did = issuer) =>
  createServiceJwt({ keypair, issuer: iss, audience, lxm: lxm as Nsid });

describe("syncGraph procedure", () => {
  it("syncs only the token issuer's graphs", async () => {
    const { call, requests, db } = await setup();
    const result = await call({}, await token());
    expect(result.status).toBe(200);
    expect(result.body.graphs).toEqual([
      { graph: "bluesky", status: "synced", syncedAt: expect.any(Number), subjects: 1 },
      { graph: "watch", status: "synced", syncedAt: expect.any(Number), subjects: 1 },
    ]);
    expect(requests).toEqual([`${issuer} app.bsky.graph.follow`, `${issuer} watch.atmo.graph.follow`]);
    const actors = await db.prepare("SELECT DISTINCT actor FROM graph_edges").all<{ actor: string }>();
    expect(actors.results.map((row) => row.actor)).toEqual([issuer]);

    // A body cannot make it act for another actor: unknown keys are ignored,
    // and a stated `actor` that is not the issuer is refused.
    const second = await call({ did: other, graphs: ["watch"] }, await token());
    expect(second.body.graphs).toEqual([expect.objectContaining({ graph: "watch", status: "fresh" })]);
    expect((await call({ actor: other, graphs: ["watch"] }, await token())).status).toBe(403);
    expect(requests).toHaveLength(2);
  });

  it("requires a token bound to this method and rejects bad selections", async () => {
    const { call, requests, app } = await setup(config(["syncGraph", "notifyOfUpdate"]));
    expect((await call({})).status).toBe(401);
    expect((await call({}, await token("com.example.notifyOfUpdate"))).status).toBe(401);
    const unknown = await call({ graphs: ["nope"] }, await token());
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toBe("InvalidGraphQuery");
    expect((await call({ graphs: "bluesky" }, await token())).status).toBe(400);
    // A malformed or non-object body is refused, not read as "all graphs".
    for (const raw of ["{not json", "[]", "null", '"bluesky"']) {
      const response = await app.fetch(
        new Request("https://api.example.com/xrpc/com.example.syncGraph", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
          body: raw,
        }),
      );
      expect(response.status).toBe(400);
    }
    expect(requests).toEqual([]);
  });

  it("is not registered without service auth for it, so no anonymous request can start a sync", async () => {
    const { call, requests, app } = await setup(config(["notifyOfUpdate"]));
    expect((await call({}, await token())).status).toBe(404);
    // An unsynced networkOf read does not fetch either.
    const read = await app.fetch(
      new Request(`https://api.example.com/xrpc/com.example.post.listRecords?networkOf=${issuer}&graph=bluesky`),
    );
    expect(read.status).toBe(400);
    expect(((await read.json()) as any).error).toBe("GraphNotSynced");
    expect(requests).toEqual([]);
  });
});

describe("syncGraph as read preparation, and anonymous reads", () => {
  const read = async (app: any, query: string, jwt?: string, method = "post.listRecords") => {
    const response: Response = await app.fetch(
      new Request(`https://api.example.com/xrpc/com.example.${method}?${query}`, {
        headers: jwt ? { authorization: `Bearer ${jwt}` } : {},
      }),
    );
    return { status: response.status, headers: response.headers, body: (await response.json().catch(() => null)) as any };
  };
  const prepare = async (app: any, body: unknown, jwt: string, ctx?: any) => {
    const response: Response = await app.fetch(
      new Request("https://api.example.com/xrpc/com.example.syncGraph", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` },
        body: JSON.stringify(body),
      }),
      undefined,
      ctx,
    );
    return { status: response.status, body: (await response.json().catch(() => null)) as any };
  };
  const seed = async (db: any, contrail: any) =>
    ingestRecords(db, [
      {
        uri: `at://${other}/com.example.post/a`, did: other, collection: "com.example.post", rkey: "a",
        operation: "create" as const, cid: "bafy-a", record: JSON.stringify({ topic: "cats" }),
        time_us: 1_000_000, indexed_at: 1_000_000,
      },
    ], contrail.config);
  const query = `networkOf=${issuer}&graph=bluesky`;

  it("a read never authorizes a token: a syncGraph token on GET is ignored and syncs nothing", async () => {
    const { app, requests } = await setup();
    for (const jwt of [await token(), await token("com.example.post.listRecords"), "not-a-jwt"]) {
      const result = await read(app, query, jwt);
      // Exactly the anonymous answer.
      expect(result.status).toBe(400);
      expect(result.body.error).toBe("GraphNotSynced");
      expect(result.headers.get("cache-control")).toBeNull();
    }
    expect(requests).toEqual([]);
  });

  it("requires the expected actor to be the issuer before any work", async () => {
    const { app, db, requests } = await setup();
    // Signed in as `issuer`, about to read `other`'s network.
    const mismatch = await prepare(app, { actor: other, read: true, graphs: ["bluesky"] }, await token());
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error).toBe("ActorMismatch");
    // Also for the plain form, and before the selection is even looked at.
    expect((await prepare(app, { actor: other }, await token())).status).toBe(403);
    expect((await prepare(app, { actor: other, graphs: ["nope"] }, await token())).status).toBe(403);
    expect((await prepare(app, { actor: 7 }, await token())).status).toBe(400);
    expect((await prepare(app, { actor: issuer, read: "yes" }, await token())).status).toBe(400);
    expect(requests).toEqual([]);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM graph_sync").first()).toMatchObject({ n: 0 });
    // The other account's own token is what it takes.
    const theirs = await prepare(app, { actor: other, read: true, graphs: ["bluesky"] }, await token("com.example.syncGraph", other));
    expect(theirs.status).toBe(200);
    expect(requests).toEqual([`${other} app.bsky.graph.follow`]);
  });

  it("cold: fetches the selected graphs and waits; fresh: no request; then the anonymous read answers", async () => {
    const { app, db, contrail, requests } = await setup();
    await seed(db, contrail);
    const first = await prepare(app, { actor: issuer, read: true, graphs: ["bluesky"] }, await token());
    expect(first.status).toBe(200);
    expect(first.body.graphs).toEqual([expect.objectContaining({ graph: "bluesky", status: "fresh", subjects: 1 })]);
    // Only the selected graph.
    expect(requests).toEqual([`${issuer} app.bsky.graph.follow`]);

    const again = await prepare(app, { actor: issuer, read: true, graphs: ["bluesky"] }, await token());
    expect(again.body.graphs[0].status).toBe("fresh");
    expect(requests).toHaveLength(1);

    const result = await read(app, query);
    expect(result.status).toBe(200);
    expect(result.body.records.map((r: any) => r.did)).toEqual([other]);
    expect(requests).toHaveLength(1);
  });

  it("uses the read's default graph when none is named, and refuses an ambiguous one", async () => {
    const { app } = await setup();
    const ambiguous = await prepare(app, { read: true }, await token());
    expect(ambiguous.status).toBe(400);
    expect(ambiguous.body.error).toBe("InvalidGraphQuery");

    const single = await setup({ ...config(), graphs: true });
    const prepared = await prepare(single.app, { read: true }, await token());
    expect(prepared.body.graphs.map((g: any) => g.graph)).toEqual(["follow"]);
    expect(single.requests).toEqual([`${issuer} app.bsky.graph.follow`]);
  });

  it("stale: answers at once and refreshes through the execution context", async () => {
    const { app, db, requests } = await setup();
    await prepare(app, { read: true, graphs: ["bluesky"] }, await token());
    await db.prepare("UPDATE graph_sync SET synced_at = synced_at - ?").bind(11 * 60_000).run();
    const background: Promise<unknown>[] = [];
    const ctx = { waitUntil: (promise: Promise<unknown>) => void background.push(promise), passThroughOnException() {} };

    const served = await prepare(app, { read: true, graphs: ["bluesky"] }, await token(), ctx);
    expect(served.status).toBe(200);
    // Reported as it was when answered: usable, a refresh is under way.
    expect(served.body.graphs[0]).toMatchObject({ graph: "bluesky", subjects: 1 });
    expect(background).toHaveLength(1);
    await Promise.all(background);
    expect(requests).toHaveLength(2);
    const row = await db.prepare("SELECT synced_at FROM graph_sync WHERE graph = 'bluesky'").first<{ synced_at: number }>();
    expect(Date.now() - Number(row!.synced_at)).toBeLessThan(60_000);
  });

  it("cold failure answers 503 GraphNotSynced, and the read stays an explicit error", async () => {
    const { app } = await setup();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (!url.hostname.endsWith(".test")) {
        violations.push(url.href);
        throw new Error("unexpected");
      }
      return new Response("down", { status: 500 });
    });
    const failed = await prepare(app, { read: true, graphs: ["bluesky"] }, await token());
    expect(failed.status).toBe(503);
    expect(failed.body.error).toBe("GraphNotSynced");
    const result = await read(app, query);
    expect(result.status).toBe(400);
    expect(result.body.records).toBeUndefined();
  });

  it("a hidden account prepares nothing", async () => {
    const { app, db, requests } = await setup();
    await db.prepare("INSERT INTO moderation_hidden (subject, kind, cid, exp) VALUES (?, 'action', '', NULL)").bind(issuer).run();
    const result = await prepare(app, { read: true, graphs: ["bluesky"] }, await token());
    expect(result).toMatchObject({ status: 200, body: { graphs: [] } });
    expect(requests).toEqual([]);
  });
});

describe("graph Lexicons", () => {
  const roots: string[] = [];
  afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
  const bundle = (cfg: ContrailConfig) => {
    const root = mkdtempSync(join(tmpdir(), "contrail-graph-lexicons-"));
    roots.push(root);
    return buildLexiconBundle({ config: cfg, rootDir: root, quiet: true });
  };

  it("adds networkOf and a repeatable graph to listRecords, and the protected procedure", async () => {
    const result = bundle(config());
    const list = result.generated["com.example.post.listRecords"] as any;
    const params = list.defs.main.parameters.properties;
    expect(params.networkOf).toMatchObject({ type: "string", format: "did" });
    expect(params.graph).toMatchObject({
      type: "array",
      items: { type: "string", knownValues: ["bluesky", "watch"] },
    });
    expect(params.graph.description).toMatch(/required/);
    expect(list.defs.main.errors.map((e: any) => e.name)).toEqual(["InvalidGraphQuery", "GraphNotSynced"]);
    const sync = result.generated["com.example.syncGraph"] as any;
    expect(sync.defs.main.type).toBe("procedure");
    expect(result.methods).toContain("com.example.syncGraph");

    // The public manifest lists it as a protected procedure with a scope.
    const description = await describePublicService(
      config(),
      { endpoint: "https://api.example.com" },
      result.lexicons,
    );
    expect(description.manifest.serviceAuth?.methods).toEqual([{ id: "com.example.syncGraph", type: "procedure" }]);
    expect(description.manifest.serviceAuth?.scope).toContain("com.example.syncGraph");
  });

  it("checks a pipeline query's authored Lexicon against the reserved graph parameters", () => {
    const withPipeline = (parameters: object, graphs: ContrailConfig["graphs"] = { bluesky: "app.bsky.graph.follow" }) => {
      const root = mkdtempSync(join(tmpdir(), "contrail-graph-lexicons-"));
      roots.push(root);
      const path = join(root, "lexicons", "custom", "com", "example", "post", "cats.json");
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, JSON.stringify({
        lexicon: 1,
        id: "com.example.post.cats",
        defs: { main: { type: "query", parameters: { type: "params", properties: parameters },
          output: { encoding: "application/json", schema: { type: "object", properties: {} } } } },
      }));
      const { serviceAuth: _auth, ...base } = config();
      return buildLexiconBundle({
        config: {
          ...base,
          graphs,
          collections: { post: { collection: "com.example.post", pipelineQueries: { cats: async () => ({}) } } },
        },
        rootDir: root,
        quiet: true,
      });
    };
    // Declared as documented, or not at all: fine.
    expect(() => withPipeline({ networkOf: { type: "string", format: "did" }, graph: { type: "array", items: { type: "string" } } })).not.toThrow();
    expect(() => withPipeline({ limit: { type: "integer" } })).not.toThrow();
    // Meaning something else: refused at generation.
    expect(() => withPipeline({ graph: { type: "string" } })).toThrow(/"graph" as an array of strings/);
    expect(() => withPipeline({ networkOf: { type: "string" } })).toThrow(/networkOf/);
    // Graphs off: the names are the author's own.
    expect(() => withPipeline({ graph: { type: "string" }, networkOf: { type: "integer" } }, false)).not.toThrow();
  });

  it("keeps graph and networkOf field filters in getFeed while graphs are off, and drops the graph ones when on", () => {
    const { serviceAuth: _auth, graphs: _graphs, ...base } = config();
    const feedConfig = (field: string, graphs?: true): ContrailConfig => ({
      ...base,
      ...(graphs ? { graphs } : {}),
      constellation: false,
      collections: { post: { collection: "com.example.post", queryable: { [field]: {} } } },
      feeds: { network: { targets: ["post"] } },
    });
    const feedParams = (cfg: ContrailConfig) =>
      (bundle(cfg).generated["com.example.getFeed"] as any).defs.main.parameters.properties;
    expect(feedParams(feedConfig("graph")).graph).toMatchObject({ type: "string", description: "Filter by graph" });
    expect(feedParams(feedConfig("network.of")).networkOf).toMatchObject({ type: "string" });
    const on = feedParams(feedConfig("topic", true));
    expect(on.topic).toBeDefined();
    expect(on.graph).toBeUndefined();
    expect(on.networkOf).toBeUndefined();
  });

  it("names the default graph, and changes nothing while graphs are off", () => {
    const single = bundle({ ...config(), graphs: true });
    const params = (single.generated["com.example.post.listRecords"] as any).defs.main.parameters.properties;
    expect(params.graph.description).toMatch(/default: follow/);

    const { graphs: _graphs, serviceAuth: _auth, ...off } = config();
    const plain = bundle(off);
    const list = plain.generated["com.example.post.listRecords"] as any;
    expect(list.defs.main.parameters.properties.networkOf).toBeUndefined();
    expect(list.defs.main.parameters.properties.graph).toBeUndefined();
    expect(list.defs.main.errors).toBeUndefined();
    expect(plain.generated["com.example.syncGraph"]).toBeUndefined();
  });
});
