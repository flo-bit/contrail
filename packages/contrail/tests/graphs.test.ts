/** DID-to-DID graphs: `networkOf` reads and `syncGraph` acquisition.
 *
 * Everything is offline. The PDS is a `fetch` stub that serves paged
 * `com.atproto.repo.listRecords` listings for hosts under `.test` and records
 * any other request as a violation, which fails the test. Identities are
 * seeded locally, so no identity service is asked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Contrail } from "../src/contrail";
import { createServerClient } from "../src/server";
import { __resetPdsCachesForTests } from "../src/core/client";
import { getGraphs, resolveConfig, validateConfig } from "../src/core/types";
import { GraphQueryError, graphSource, ingestRecords, visibleRecordSql } from "../src/index";
import type { ContrailConfig, Database, IngestEvent } from "../src/index";
import { createTestDb } from "./helpers";

const POST = "com.example.post";
const FOLLOW = "app.bsky.graph.follow";
const WATCH = "watch.atmo.graph.follow";
const alice = "did:plc:alice";
const bob = "did:plc:bob";
const carol = "did:plc:carol";
const dave = "did:plc:dave";
const erin = "did:plc:erin";

const baseConfig = (extra: Partial<ContrailConfig> = {}): ContrailConfig => ({
  namespace: "com.example",
  collections: {
    post: {
      collection: POST,
      queryable: { topic: {}, score: { type: "range" } },
      searchable: ["text"],
      relations: { likes: { collection: "like" } },
    },
    like: { collection: "com.example.like" },
  },
  logger: { log() {}, warn() {}, error() {} },
  ...extra,
});

function post(did: string, n: number, record: Record<string, unknown> = {}): IngestEvent {
  const rkey = `p${String(n).padStart(3, "0")}`;
  return {
    uri: `at://${did}/${POST}/${rkey}`,
    did,
    collection: POST,
    rkey,
    operation: "create",
    cid: `bafy-${did.slice(-5)}-${n}`,
    record: JSON.stringify({ text: `post ${n} by ${did.slice(8)}`, topic: "misc", ...record }),
    // Distinct, interleaved across authors.
    time_us: 1_000_000 + n * 1000 + did.charCodeAt(8),
    indexed_at: 2_000_000,
  };
}

// --- offline PDS ----------------------------------------------------------

interface FakeRepo {
  /** collection → records in listing order */
  records: Record<string, { rkey: string; value: unknown }[]>;
}

class FakePds {
  repos = new Map<string, FakeRepo>();
  requests: string[] = [];
  violations: string[] = [];
  pageSize = 100;
  /** Called before each listing page is answered; may throw or return a Response. */
  intercept?: (url: URL, page: number) => Response | void | Promise<Response | void>;
  private pages = 0;

  set(did: string, collection: string, subjects: unknown[], field = "subject") {
    const repo = this.repos.get(did) ?? { records: {} };
    repo.records[collection] = subjects.map((subject, index) => {
      const value: Record<string, unknown> = { $type: collection, createdAt: "2026-01-01T00:00:00Z" };
      let target = value;
      const path = field.split(".");
      for (const key of path.slice(0, -1)) target = target[key] = {} as Record<string, unknown>;
      target[path.at(-1)!] = subject;
      return { rkey: `r${String(index).padStart(5, "0")}`, value };
    });
    this.repos.set(did, repo);
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (!url.hostname.endsWith(".test") || url.pathname !== "/xrpc/com.atproto.repo.listRecords") {
      this.violations.push(url.href);
      throw new Error(`unexpected request: ${url.href}`);
    }
    init?.signal?.throwIfAborted();
    this.requests.push(url.href);
    const answer = await this.intercept?.(url, this.pages++);
    if (answer) return answer;
    const did = url.searchParams.get("repo")!;
    const collection = url.searchParams.get("collection")!;
    const all = this.repos.get(did)?.records[collection] ?? [];
    const start = Number(url.searchParams.get("cursor") ?? 0);
    const page = all.slice(start, start + this.pageSize);
    const next = start + this.pageSize;
    return Response.json({
      records: page.map((r) => ({ uri: `at://${did}/${collection}/${r.rkey}`, cid: "bafy-follow", value: r.value })),
      ...(next < all.length ? { cursor: String(next) } : {}),
    });
  };
}

let pds: FakePds;
let db: Database;

async function setup(extra: Partial<ContrailConfig> = { graphs: true }) {
  db = createTestDb();
  const contrail = new Contrail({ ...baseConfig(extra), db });
  await contrail.init();
  for (const did of [alice, bob, carol, dave, erin]) {
    await db
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind(did, `${did.slice(8)}.test`, `https://pds-${did.slice(8)}.test`, Date.now())
      .run();
  }
  const app = contrail.app();
  const list = async (query: string, method = "post.listRecords") => {
    const response = await app.fetch(new Request(`http://localhost/xrpc/com.example.${method}?${query}`));
    return { status: response.status, body: (await response.json()) as any, headers: response.headers };
  };
  return { contrail, list };
}

const edges = async (actor = alice) =>
  (
    await db
      .prepare("SELECT graph, subject FROM graph_edges WHERE actor = ? ORDER BY graph, subject")
      .bind(actor)
      .all<{ graph: string; subject: string }>()
  ).results.map((row) => `${row.graph}:${row.subject.slice(8)}`);

const authors = (body: any) => [...new Set((body.records as any[]).map((r) => r.did.slice(8)))].sort();

beforeEach(() => {
  __resetPdsCachesForTests();
  pds = new FakePds();
  vi.stubGlobal("fetch", pds.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  expect(pds.violations).toEqual([]);
});

// ---------------------------------------------------------------------------

describe("graph configuration", () => {
  it("normalizes true, strings and objects, and picks an unambiguous default", () => {
    const one = resolveConfig(baseConfig({ graphs: true }));
    expect(getGraphs(one)).toEqual({
      follow: expect.objectContaining({ collection: FOLLOW, subject: "subject" }),
    });
    expect(one._resolved.defaultGraph).toBe("follow");

    const several = resolveConfig(
      baseConfig({
        graphs: {
          bluesky: FOLLOW,
          watch: WATCH,
          custom: { collection: "com.example.follow", subject: "target.did" },
        },
      }),
    );
    expect(Object.keys(getGraphs(several))).toEqual(["bluesky", "watch", "custom"]);
    expect(getGraphs(several).custom!.subject).toBe("target.did");
    expect(several._resolved.defaultGraph).toBeUndefined();

    const chosen = resolveConfig(
      baseConfig({ graphs: { bluesky: FOLLOW, watch: { collection: WATCH, default: true } } }),
    );
    expect(chosen._resolved.defaultGraph).toBe("watch");
    expect(getGraphs(resolveConfig(baseConfig()))).toEqual({});
    expect(getGraphs(resolveConfig(baseConfig({ graphs: false })))).toEqual({});
  });

  it.each([
    [{}, /non-empty/],
    [{ "bad-alias": FOLLOW }, /Invalid graph alias/],
    [{ a: "not an nsid" }, /NSID/],
    [{ a: { collection: FOLLOW, subject: "x'; DROP" } }, /field path/],
    [{ a: { collection: FOLLOW, default: true }, b: { collection: WATCH, default: true } }, /Only one graph/],
    [{ a: { collection: FOLLOW, maxRecords: 0 } }, /maxRecords/],
  ] as const)("rejects %j", (graphs, message) => {
    expect(() => resolveConfig(baseConfig({ graphs: graphs as any }))).toThrow(message);
  });

  it("rejects a queryable field that would collide with the graph parameters", () => {
    const withField = (field: string, graphs?: true): ContrailConfig => ({
      ...baseConfig(graphs ? { graphs } : {}),
      collections: { post: { collection: POST, queryable: { [field]: {} } } },
    });
    for (const field of ["graph", "networkOf", "network.of"]) {
      expect(() => validateConfig(resolveConfig(withField(field, true)))).toThrow(/collides/);
      // Unchanged while graphs are off.
      expect(() => validateConfig(resolveConfig(withField(field)))).not.toThrow();
    }
  });

  it("allows range fields that only share a prefix with the graph parameters", () => {
    // `graphMin` / `networkOfMax` are their own parameters, not `graph` / `networkOf`.
    const config = resolveConfig({
      ...baseConfig({ graphs: true }),
      collections: {
        post: { collection: POST, queryable: { graphMin: {}, networkOfMax: {}, graph: { type: "range" } } },
      },
    });
    expect(() => validateConfig(config)).not.toThrow();
  });

  it("does not let serviceAuth protect syncGraph without graphs", () => {
    expect(() =>
      resolveConfig(
        baseConfig({ serviceAuth: { audience: "did:web:api.example.com#contrail" as any, methods: ["syncGraph"] } }),
      ),
    ).toThrow(/syncGraph without configured graphs/);
  });
});

describe("graphs off", () => {
  it("creates no tables, makes no requests and rejects networkOf instead of ignoring it", async () => {
    const { list, contrail } = await setup({});
    await ingestRecords(db, [post(bob, 1)], contrail.config);
    const tables = await db
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'graph_%'")
      .all()
      .catch(() => db.prepare("SELECT tablename AS name FROM pg_tables WHERE tablename LIKE 'graph_%'").all());
    expect(tables.results).toEqual([]);

    expect((await list("")).body.records).toHaveLength(1);
    const refused = await list(`networkOf=${alice}`);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("InvalidGraphQuery");
    await expect(contrail.syncGraph(alice)).rejects.toThrow(GraphQueryError);
    expect(pds.requests).toEqual([]);
  });

  it("leaves a dotted field that maps to the networkOf parameter alone", async () => {
    db = createTestDb();
    const contrail = new Contrail({
      ...baseConfig(),
      collections: { post: { collection: POST, queryable: { "network.of": {} } } },
      db,
    });
    await contrail.init();
    await ingestRecords(
      db,
      [post(bob, 1, { network: { of: "x" } }), post(bob, 2, { network: { of: "y" } })],
      contrail.config,
    );
    const response = await contrail
      .app()
      .fetch(new Request("http://localhost/xrpc/com.example.post.listRecords?networkOf=x"));
    expect(response.status).toBe(200);
    expect(((await response.json()) as any).records).toHaveLength(1);
  });

  it("leaves a collection's own networkOf field filter alone", async () => {
    db = createTestDb();
    const contrail = new Contrail({
      ...baseConfig(),
      collections: { post: { collection: POST, queryable: { networkOf: {} } } },
      db,
    });
    await contrail.init();
    await ingestRecords(db, [post(bob, 1, { networkOf: "x" }), post(bob, 2, { networkOf: "y" })], contrail.config);
    const response = await contrail
      .app()
      .fetch(new Request("http://localhost/xrpc/com.example.post.listRecords?networkOf=x"));
    expect(((await response.json()) as any).records).toHaveLength(1);
  });
});

describe("networkOf reads", () => {
  it("returns records by accounts the actor follows, not by the actor or its followers", async () => {
    const { contrail, list } = await setup();
    // Alice follows Bob. Carol follows Alice. Dave is unrelated.
    pds.set(alice, FOLLOW, [bob]);
    pds.set(carol, FOLLOW, [alice]);
    await ingestRecords(db, [post(alice, 1), post(bob, 2), post(carol, 3), post(dave, 4)], contrail.config);
    await contrail.syncGraph(alice);
    await contrail.syncGraph(carol);

    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["bob"]);
    expect(authors((await list(`networkOf=${carol}`)).body)).toEqual(["alice"]);
    // Unfiltered reads are unchanged.
    expect(authors((await list("")).body)).toEqual(["alice", "bob", "carol", "dave"]);
    // The same through Contrail.query.
    const direct = await contrail.query("post", { networkOf: alice });
    expect(direct.records.map((r) => r.did)).toEqual([bob]);
  });

  it("answers GraphNotSynced for an actor without a complete membership, never an empty or unfiltered page", async () => {
    const { contrail, list } = await setup();
    await ingestRecords(db, [post(bob, 1)], contrail.config);
    const miss = await list(`networkOf=${alice}`);
    expect(miss.status).toBe(400);
    expect(miss.body.error).toBe("GraphNotSynced");
    expect(miss.body.records).toBeUndefined();
    // A read never fetches.
    expect(pds.requests).toEqual([]);
    await expect(contrail.query("post", { networkOf: alice })).rejects.toThrow(/sync it first/);

    // A synced actor who follows nobody is a real empty result.
    pds.set(alice, FOLLOW, []);
    await contrail.syncGraph(alice);
    const empty = await list(`networkOf=${alice}`);
    expect(empty.status).toBe(200);
    expect(empty.body.records).toEqual([]);
  });

  it.each([
    ["networkOf=alice.test", /must be a DID/],
    ["networkOf=", /must be a DID/],
    [`networkOf=${alice}&networkOf=${bob}`, /one DID/],
    [`networkOf=${alice}&graph=nope`, /unknown graph/],
    [`networkOf=${alice}&graph=constructor`, /unknown graph/],
    ["graph=follow", /requires networkOf/],
  ])("rejects %s", async (query, message) => {
    const { contrail, list } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await ingestRecords(db, [post(bob, 1)], contrail.config);
    await contrail.syncGraph(alice);
    const result = await list(query);
    expect(result.status).toBe(400);
    expect(result.body.error).toBe("InvalidGraphQuery");
    expect(result.body.message).toMatch(message);
    expect(result.body.records).toBeUndefined();
  });

  it("requires an explicit graph when several are configured without a default, and unions repeated ones without duplicates", async () => {
    const { contrail, list } = await setup({
      graphs: { bluesky: FOLLOW, watch: WATCH, custom: { collection: "com.example.follow", subject: "target.did" } },
    });
    pds.set(alice, FOLLOW, [bob, carol]);
    pds.set(alice, WATCH, [carol, dave]);
    pds.set(alice, "com.example.follow", [erin], "target.did");
    await ingestRecords(
      db,
      [bob, carol, dave, erin, alice].flatMap((did, i) => [post(did, i * 2 + 1), post(did, i * 2 + 2)]),
      contrail.config,
    );
    expect((await contrail.syncGraph(alice)).map((s) => `${s.graph}:${s.status}:${s.subjects}`)).toEqual([
      "bluesky:synced:2",
      "watch:synced:2",
      "custom:synced:1",
    ]);

    const ambiguous = await list(`networkOf=${alice}`);
    expect(ambiguous.status).toBe(400);
    expect(ambiguous.body.message).toMatch(/graph is required: one of bluesky, watch, custom/);

    expect(authors((await list(`networkOf=${alice}&graph=bluesky`)).body)).toEqual(["bob", "carol"]);
    expect(authors((await list(`networkOf=${alice}&graph=watch`)).body)).toEqual(["carol", "dave"]);
    expect(authors((await list(`networkOf=${alice}&graph=custom`)).body)).toEqual(["erin"]);

    // Carol is in both graphs: each of her records still appears once.
    const union = await list(`networkOf=${alice}&graph=bluesky&graph=watch&graph=bluesky`);
    expect(authors(union.body)).toEqual(["bob", "carol", "dave"]);
    const uris = union.body.records.map((r: any) => r.uri);
    expect(uris).toHaveLength(6);
    expect(new Set(uris).size).toBe(6);
  });

  it("takes a repeated graph parameter from the typed client", async () => {
    const { contrail } = await setup({ graphs: { bluesky: FOLLOW, watch: WATCH } });
    pds.set(alice, FOLLOW, [bob]);
    pds.set(alice, WATCH, [carol]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2), post(dave, 3)], contrail.config);
    await contrail.syncGraph(alice);
    const client = createServerClient(contrail.handler());
    const response = await client.get("com.example.post.listRecords" as any, {
      params: { networkOf: alice, graph: ["bluesky", "watch"] } as any,
    });
    expect(response.ok).toBe(true);
    expect(authors(response.data)).toEqual(["bob", "carol"]);
    const missing = await client.get("com.example.post.listRecords" as any, {
      params: { networkOf: dave, graph: ["bluesky"] } as any,
    });
    expect(missing.ok).toBe(false);
    expect((missing.data as any).error).toBe("GraphNotSynced");
  });

  it("uses the configured default graph when none is named", async () => {
    const { contrail, list } = await setup({
      graphs: { bluesky: FOLLOW, watch: { collection: WATCH, default: true } },
    });
    pds.set(alice, FOLLOW, [bob]);
    pds.set(alice, WATCH, [dave]);
    await ingestRecords(db, [post(bob, 1), post(dave, 2)], contrail.config);
    await contrail.syncGraph(alice);
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["dave"]);
  });

  it("paginates the filtered set: full pages, no gaps or repeats, across sort orders", async () => {
    const { contrail, list } = await setup();
    pds.set(alice, FOLLOW, [bob, carol]);
    const events: IngestEvent[] = [];
    // 3 of 4 authors' records are interleaved in time; half are not followed.
    for (let n = 1; n <= 30; n++) {
      for (const did of [bob, carol, dave, alice]) events.push(post(did, n, { score: String(n % 7) }));
    }
    await ingestRecords(db, events, contrail.config);
    await contrail.syncGraph(alice);

    for (const order of ["", "&sort=score&order=asc", "&sort=score&order=desc"]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await list(
          `networkOf=${alice}&limit=7${order}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        );
        expect(page.status).toBe(200);
        // The filter runs before LIMIT: every page but the last is full.
        if (page.body.cursor) expect(page.body.records).toHaveLength(7);
        seen.push(...page.body.records.map((r: any) => r.uri));
        cursor = page.body.cursor;
        pages++;
      } while (cursor && pages < 20);
      expect(seen).toHaveLength(60);
      expect(new Set(seen).size).toBe(60);
      expect(seen.every((uri) => uri.includes(bob) || uri.includes(carol))).toBe(true);
    }
  });

  it("combines with filters, search, actor, counts, profiles and pipeline queries", async () => {
    db = createTestDb();
    const contrail = new Contrail({
      ...baseConfig({ graphs: true }),
      collections: {
        post: {
          collection: POST,
          queryable: { topic: {} },
          searchable: ["text"],
          relations: { likes: { collection: "like" } },
          pipelineQueries: {
            // A managed query with its own condition; networkOf narrows it further.
            cats: async () => ({ conditions: ["json_extract(r.record, '$.topic') = ?"], params: ["cats"] }),
          },
        },
        like: { collection: "com.example.like" },
      },
      db,
    });
    await contrail.init();
    for (const did of [alice, bob, carol, dave]) {
      await db
        .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
        .bind(did, `${did.slice(8)}.test`, `https://pds-${did.slice(8)}.test`, Date.now())
        .run();
    }
    pds.set(alice, FOLLOW, [bob, carol]);
    const liked = post(bob, 1, { topic: "cats", text: "a tabby cat" });
    // Indexed profiles, so hydration has nothing to fetch.
    const profile = (did: string): IngestEvent => ({
      uri: `at://${did}/app.bsky.actor.profile/self`, did, collection: "app.bsky.actor.profile", rkey: "self",
      operation: "create", cid: `bafy-profile-${did.slice(8)}`, record: JSON.stringify({ displayName: did.slice(8) }),
      time_us: 900_000, indexed_at: 900_000,
    });
    await ingestRecords(
      db,
      [
        profile(bob),
        profile(carol),
        liked,
        post(bob, 2, { topic: "dogs", text: "a beagle" }),
        post(carol, 3, { topic: "cats", text: "a siamese cat" }),
        post(dave, 4, { topic: "cats", text: "a stray cat" }),
        {
          uri: `at://${dave}/com.example.like/l1`, did: dave, collection: "com.example.like", rkey: "l1",
          operation: "create", cid: "bafy-like", record: JSON.stringify({ subject: { uri: liked.uri } }),
          time_us: 5_000_000, indexed_at: 5_000_000,
        },
      ],
      contrail.config,
    );
    await contrail.syncGraph(alice);
    const app = contrail.app();
    const get = async (path: string) =>
      (await (await app.fetch(new Request(`http://localhost/xrpc/com.example.${path}`))).json()) as any;

    const filtered = await get(`post.listRecords?networkOf=${alice}&topic=cats&profiles=true`);
    expect(authors(filtered)).toEqual(["bob", "carol"]);
    expect(filtered.records.find((r: any) => r.did === bob).likesCount).toBe(1);
    expect(filtered.profiles.map((p: any) => p.did).sort()).toEqual([bob, carol]);

    if (!process.env.CONTRAIL_TEST_DIALECT) {
      const searched = await get(`post.listRecords?networkOf=${alice}&search=cat`);
      expect(authors(searched)).toEqual(["bob", "carol"]);
      const managed = await get(`post.cats?networkOf=${alice}`);
      expect(managed.records.map((r: any) => r.uri).sort()).toEqual([liked.uri, post(carol, 3).uri].sort());
      expect((await get("post.cats")).records).toHaveLength(3);
    }
    const byActor = await get(`post.listRecords?networkOf=${alice}&actor=${carol}`);
    expect(authors(byActor)).toEqual(["carol"]);
    expect((await get(`post.listRecords?networkOf=${alice}&actor=${dave}`)).records).toEqual([]);
    expect((await get(`post.listRecords?networkOf=${alice}&likesCountMin=1`)).records).toHaveLength(1);
  });

  it("keeps moderation: hidden authors and records stay out, and a hidden actor gets an empty answer", async () => {
    const { contrail, list } = await setup();
    pds.set(alice, FOLLOW, [bob, carol]);
    const hiddenPost = post(carol, 2);
    await ingestRecords(db, [post(bob, 1), hiddenPost, post(carol, 3)], contrail.config);
    await contrail.syncGraph(alice);
    expect((await list(`networkOf=${alice}`)).body.records).toHaveLength(3);

    const hide = (subject: string) =>
      db.prepare("INSERT INTO moderation_hidden (subject, kind, cid, exp) VALUES (?, 'action', '', NULL)").bind(subject).run();
    await hide(hiddenPost.uri);
    expect((await list(`networkOf=${alice}`)).body.records.map((r: any) => r.uri).sort()).toEqual(
      [post(bob, 1).uri, post(carol, 3).uri].sort(),
    );
    await hide(bob);
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["carol"]);
    await hide(alice);
    const hidden = await list(`networkOf=${alice}`);
    expect(hidden.status).toBe(200);
    expect(hidden.body.records).toEqual([]);
    expect((await contrail.query("post", { networkOf: alice })).records).toEqual([]);
  });

  it("isolates actors: one actor's membership never answers for another", async () => {
    const { contrail, list } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    pds.set(carol, FOLLOW, [dave]);
    await ingestRecords(db, [post(bob, 1), post(dave, 2)], contrail.config);
    await contrail.syncGraph(alice);
    expect((await list(`networkOf=${carol}`)).body.error).toBe("GraphNotSynced");
    await contrail.syncGraph(carol);
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["bob"]);
    expect(authors((await list(`networkOf=${carol}`)).body)).toEqual(["dave"]);
  });

  it("graphSource gives custom SQL the same parameterized membership", async () => {
    const { contrail } = await setup({ graphs: { bluesky: FOLLOW, watch: WATCH } });
    pds.set(alice, FOLLOW, [bob]);
    pds.set(alice, WATCH, [carol]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2), post(dave, 3)], contrail.config);
    await contrail.syncGraph(alice);

    const source = await graphSource(db, contrail.config, { networkOf: alice, graphs: ["bluesky", "watch"] }, "p");
    expect(source.conditions![0]).not.toContain(alice);
    expect(source.params).toEqual([alice, "bluesky", "watch"]);
    const rows = await db
      .prepare(
        `SELECT p.did, COUNT(*) AS n FROM records_post p
         WHERE ${source.conditions!.join(" AND ")} AND ${visibleRecordSql("p")}
         GROUP BY p.did ORDER BY p.did`,
      )
      .bind(...source.params!)
      .all<{ did: string }>();
    expect(rows.results.map((r) => r.did)).toEqual([bob, carol]);

    await expect(graphSource(db, contrail.config, { networkOf: alice }, "p; DROP")).rejects.toThrow(/alias/);
    await expect(graphSource(db, contrail.config, { networkOf: dave, graphs: ["watch"] })).rejects.toMatchObject({
      error: "GraphNotSynced",
    });
  });

  it("reads membership through the primary key, without scanning", async () => {
    if (process.env.CONTRAIL_TEST_DIALECT) return;
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await contrail.syncGraph(alice);
    const source = await graphSource(db, contrail.config, { networkOf: alice });
    const plan = await db
      .prepare(`EXPLAIN QUERY PLAN SELECT r.uri FROM records_post r WHERE ${source.conditions![0]} ORDER BY r.time_us DESC LIMIT 5`)
      .bind(...source.params!)
      .all<{ detail: string }>();
    const detail = plan.results.map((row) => row.detail).join("\n");
    expect(detail).not.toMatch(/SCAN ge\b/);
    expect(detail).toMatch(/graph_edges|ge/);
  });
});

describe("alongside feeds", () => {
  it("getFeed refuses graph parameters instead of ignoring them, and is otherwise unchanged", async () => {
    const { list } = await setup({ graphs: true, feeds: { network: { targets: ["post"] } }, constellation: false });
    await db.prepare("INSERT INTO feed_backfills (actor, feed, completed) VALUES (?, 'network', 1)").bind(alice).run();
    expect((await list(`feed=network&actor=${alice}`, "getFeed")).status).toBe(200);
    const refused = await list(`feed=network&actor=${alice}&networkOf=${alice}`, "getFeed");
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("InvalidGraphQuery");
    expect(pds.requests).toEqual([]);
  });
});

describe("syncGraph", () => {
  it("reads every page, keeps unknown targets, drops duplicates and non-DIDs", async () => {
    const { contrail, list } = await setup();
    const many = Array.from({ length: 248 }, (_, i) => `did:plc:unknown${i}`);
    pds.set(alice, FOLLOW, [
      bob,
      ...many,
      bob, // duplicate follow record
      carol,
      "not-a-did",
      { did: dave }, // wrong shape
      null,
    ]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2), post(dave, 3)], contrail.config);

    const [state] = await contrail.syncGraph(alice);
    expect(state).toMatchObject({ graph: "follow", status: "synced", subjects: 250 });
    // 254 records at 100 per page.
    expect(pds.requests).toHaveLength(3);
    expect(pds.requests.every((url) => url.startsWith("https://pds-alice.test/"))).toBe(true);
    const stored = await edges();
    expect(stored).toHaveLength(250);
    // Targets Contrail has never seen are kept: their records count once indexed.
    expect(stored).toContain("follow:unknown247");
    expect(authors((await list(`networkOf=${alice}&limit=200`)).body)).toEqual(["bob", "carol"]);

    await ingestRecords(db, [{ ...post("did:plc:unknown7", 9) }], contrail.config);
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["bob", "carol", "unknown7"]);
  });

  it("reuses a fresh membership without a request and refreshes a stale one, applying unfollows", async () => {
    const { contrail, list } = await setup();
    pds.set(alice, FOLLOW, [bob, carol]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2), post(dave, 3)], contrail.config);
    await contrail.syncGraph(alice);
    expect(pds.requests).toHaveLength(1);

    // Alice unfollows Carol and follows Dave.
    pds.set(alice, FOLLOW, [bob, dave]);
    expect((await contrail.syncGraph(alice))[0]).toMatchObject({ status: "fresh", subjects: 2 });
    expect(pds.requests).toHaveLength(1);
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["bob", "carol"]);

    // Stale by age.
    await db.prepare("UPDATE graph_sync SET synced_at = synced_at - ? WHERE actor = ?").bind(11 * 60_000, alice).run();
    expect((await contrail.syncGraph(alice))[0]).toMatchObject({ status: "synced", subjects: 2 });
    expect(pds.requests).toHaveLength(2);
    expect(await edges()).toEqual(["follow:bob", "follow:dave"]);
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["bob", "dave"]);

    // Forced.
    pds.set(alice, FOLLOW, []);
    expect((await contrail.syncGraph(alice, { maxAgeMs: 0 }))[0]).toMatchObject({ status: "synced", subjects: 0 });
    expect(await edges()).toEqual([]);
    expect((await list(`networkOf=${alice}`)).body.records).toEqual([]);
  });

  it.each([
    ["an HTTP error on the second page", () => Response.json({ error: "InternalServerError" }, { status: 500 })],
    ["a network error on the second page", () => { throw new TypeError("fetch failed"); }],
    ["a malformed second page", () => Response.json({ records: "nope" })],
    ["a redirect on the second page", () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } })],
    ["a repeated cursor", () => Response.json({ records: [{ uri: `at://${alice}/${FOLLOW}/x`, value: { subject: erin } }], cursor: "100" })],
    ["a foreign record in the listing", () => Response.json({ records: [{ uri: `at://${erin}/${FOLLOW}/x`, value: { subject: erin } }] })],
  ])("keeps the last complete membership after %s", async (_name, secondPage) => {
    const { contrail, list } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2)], contrail.config);
    const [first] = await contrail.syncGraph(alice);

    // Now a 150-record listing whose second page fails.
    pds.set(alice, FOLLOW, [carol, ...Array.from({ length: 149 }, (_, i) => `did:plc:new${i}`)]);
    pds.intercept = (_url, page) => (page === 1 ? secondPage() : undefined);
    const [failed] = await contrail.syncGraph(alice, { maxAgeMs: 0 });
    expect(failed).toMatchObject({ status: "stale", syncedAt: first!.syncedAt, subjects: 1 });
    expect(failed!.error).toBeTruthy();
    // Nothing of the first page was applied.
    expect(await edges()).toEqual(["follow:bob"]);
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["bob"]);
    expect((await contrail.graphStatus(alice))[0]).toMatchObject({ status: "stale", subjects: 1 });

    // Recovery.
    pds.intercept = undefined;
    const [recovered] = await contrail.syncGraph(alice, { maxAgeMs: 0 });
    expect(recovered).toMatchObject({ status: "synced", subjects: 150 });
    expect(recovered!.error).toBeUndefined();
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["carol"]);
  });

  it("a first sync that fails leaves the actor unavailable, not empty", async () => {
    const { contrail, list } = await setup();
    pds.set(alice, FOLLOW, [bob, ...Array.from({ length: 120 }, (_, i) => `did:plc:x${i}`)]);
    await ingestRecords(db, [post(bob, 1)], contrail.config);
    pds.intercept = (_url, page) => (page === 1 ? new Response("busy", { status: 503 }) : undefined);
    const [state] = await contrail.syncGraph(alice);
    expect(state).toMatchObject({ status: "unavailable", syncedAt: null, subjects: null, error: "listRecords HTTP 503" });
    expect(await edges()).toEqual([]);
    expect((await list(`networkOf=${alice}`)).body.error).toBe("GraphNotSynced");

    // A failure is not retried at once by ordinary calls...
    pds.intercept = undefined;
    const before = pds.requests.length;
    expect((await contrail.syncGraph(alice))[0]!.status).toBe("unavailable");
    expect(pds.requests).toHaveLength(before);
    // ...but is after the pause.
    await db.prepare("UPDATE graph_sync SET attempted_at = attempted_at - 31000 WHERE actor = ?").bind(alice).run();
    expect((await contrail.syncGraph(alice))[0]).toMatchObject({ status: "synced", subjects: 121 });
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["bob"]);
  });

  it("fails rather than truncating a listing over maxRecords or past the deadline", async () => {
    const { contrail } = await setup({ graphs: { follow: { collection: FOLLOW, maxRecords: 150 } } });
    pds.set(alice, FOLLOW, Array.from({ length: 151 }, (_, i) => `did:plc:x${i}`));
    const [capped] = await contrail.syncGraph(alice);
    expect(capped).toMatchObject({ status: "unavailable" });
    expect(capped!.error).toMatch(/more than 150/);
    expect(await edges()).toEqual([]);

    pds.set(bob, FOLLOW, Array.from({ length: 150 }, (_, i) => `did:plc:x${i}`));
    pds.intercept = async (_url) => { await new Promise((resolve) => setTimeout(resolve, 30)); };
    const [late] = await contrail.syncGraph(bob, { timeoutMs: 20 });
    expect(late).toMatchObject({ status: "unavailable" });
    expect(late!.error).toMatch(/timed out|aborted|timeout/i);
    expect(await edges(bob)).toEqual([]);
  });

  it("does not let concurrent or superseded syncs corrupt the membership", async () => {
    const { contrail, list } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2)], contrail.config);

    // Two overlapping first syncs: one fetches, the other reports it is running.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    pds.intercept = async () => { await gate; };
    const running = contrail.syncGraph(alice);
    await vi.waitFor(() => expect(pds.requests).toHaveLength(1));
    const [second] = await contrail.syncGraph(alice);
    expect(second).toMatchObject({ status: "unavailable", error: "sync already running" });
    expect(pds.requests).toHaveLength(1);
    release();
    expect((await running)[0]).toMatchObject({ status: "synced", subjects: 1 });

    // A sync that lost its lease while fetching (crash takeover) applies nothing.
    pds.set(alice, FOLLOW, [carol]);
    pds.intercept = async () => {
      await db.prepare("UPDATE graph_sync SET lease = 'someone-else' WHERE actor = ?").bind(alice).run();
    };
    const [superseded] = await contrail.syncGraph(alice, { maxAgeMs: 0 });
    expect(superseded).toMatchObject({ status: "stale", subjects: 1 });
    expect(await edges()).toEqual(["follow:bob"]);
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["bob"]);

    // The abandoned lease is taken over once it is old enough.
    pds.intercept = undefined;
    expect((await contrail.syncGraph(alice, { maxAgeMs: 0 }))[0]).toMatchObject({ status: "stale", error: "sync already running" });
    await db.prepare("UPDATE graph_sync SET started_at = started_at - ? WHERE actor = ?").bind(3 * 60_000, alice).run();
    expect((await contrail.syncGraph(alice, { maxAgeMs: 0 }))[0]).toMatchObject({ status: "synced", subjects: 1 });
    expect(await edges()).toEqual(["follow:carol"]);
  });

  it("syncs graphs independently: one failing graph does not block or empty another", async () => {
    const { contrail, list } = await setup({ graphs: { bluesky: FOLLOW, watch: WATCH } });
    pds.set(alice, FOLLOW, [bob]);
    pds.set(alice, WATCH, [carol]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2)], contrail.config);
    pds.intercept = (url) =>
      url.searchParams.get("collection") === WATCH ? new Response("no", { status: 502 }) : undefined;
    expect((await contrail.syncGraph(alice)).map((s) => `${s.graph}:${s.status}`)).toEqual([
      "bluesky:synced",
      "watch:unavailable",
    ]);
    expect(authors((await list(`networkOf=${alice}&graph=bluesky`)).body)).toEqual(["bob"]);
    // A union needs every selected graph: no partial answer.
    const partial = await list(`networkOf=${alice}&graph=bluesky&graph=watch`);
    expect(partial.body.error).toBe("GraphNotSynced");
    expect(partial.body.message).toMatch(/watch/);

    // Only the requested graph is fetched.
    pds.intercept = undefined;
    const before = pds.requests.length;
    expect((await contrail.syncGraph(alice, { graphs: ["watch"], maxAgeMs: 0 }))[0]).toMatchObject({ graph: "watch", status: "synced" });
    expect(pds.requests.slice(before).every((url) => url.includes(encodeURIComponent(WATCH)))).toBe(true);
    expect(authors((await list(`networkOf=${alice}&graph=bluesky&graph=watch`)).body)).toEqual(["bob", "carol"]);
  });

  it("treats a changed graph definition as unsynced until the next sync", async () => {
    await setup({ graphs: { follow: FOLLOW } });
    const first = new Contrail({ ...baseConfig({ graphs: { follow: FOLLOW } }), db });
    pds.set(alice, FOLLOW, [bob]);
    pds.set(alice, WATCH, [carol]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2)], first.config);
    await first.syncGraph(alice);

    // Same alias, now another collection.
    const second = new Contrail({ ...baseConfig({ graphs: { follow: WATCH } }), db });
    await second.init();
    await expect(second.query("post", { networkOf: alice })).rejects.toMatchObject({ error: "GraphNotSynced" });
    expect((await second.graphStatus(alice))[0]!.status).toBe("unavailable");
    // Not "fresh" under the old definition either.
    expect((await second.syncGraph(alice))[0]).toMatchObject({ status: "synced", subjects: 1 });
    expect((await second.query("post", { networkOf: alice })).records.map((r) => r.did)).toEqual([carol]);
  });

  it("rejects bad actors and selections, and an unresolvable or unsafe PDS without any request", async () => {
    const { contrail } = await setup();
    await expect(contrail.syncGraph("alice.test")).rejects.toThrow(/must be a DID/);
    await expect(contrail.syncGraph(alice, { graphs: ["nope"] })).rejects.toThrow(/unknown graph/);

    // An identity row pointing at an internal address is not fetched.
    await db.prepare("UPDATE identities SET pds = 'http://127.0.0.1:2583' WHERE did = ?").bind(dave).run();
    const [unsafe] = await contrail.syncGraph(dave);
    expect(unsafe).toMatchObject({ status: "unavailable", error: "PDS not found" });
    expect(pds.requests).toEqual([]);
  });

  it("applies a large membership in a few bounded statements", async () => {
    const { contrail } = await setup();
    const many = Array.from({ length: 9_000 }, (_, i) => `did:plc:${"a".repeat(18)}${String(i).padStart(6, "0")}`);
    pds.set(alice, FOLLOW, many);
    let maxBindings = 0;
    let writes = 0;
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...values: unknown[]) => {
        maxBindings = Math.max(maxBindings, values.length);
        if (/graph_edges/.test(sql) && /^\s*(INSERT|DELETE)/.test(sql)) writes++;
        return bind(...values);
      };
      return statement;
    });
    expect((await contrail.syncGraph(alice))[0]).toMatchObject({ status: "synced", subjects: 9_000 });
    vi.restoreAllMocks();
    vi.stubGlobal("fetch", pds.fetch);
    expect(maxBindings).toBeLessThan(20);
    expect(writes).toBeLessThan(6);
    expect(await edges()).toHaveLength(9_000);

    // Dropping most of them is one pass too.
    pds.set(alice, FOLLOW, many.slice(0, 10));
    await contrail.syncGraph(alice, { maxAgeMs: 0 });
    expect(await edges()).toHaveLength(10);
  });
});

describe("automatic sync for a verified viewer (Contrail.query)", () => {
  const age = (ms: number, actor = alice) =>
    db.prepare("UPDATE graph_sync SET synced_at = synced_at - ? WHERE actor = ?").bind(ms, actor).run();

  it("cold: awaits the viewer's own selected graphs, then answers; fresh: no request", async () => {
    const { contrail } = await setup({ graphs: { bluesky: FOLLOW, watch: WATCH } });
    pds.set(alice, FOLLOW, [bob, ...Array.from({ length: 120 }, (_, i) => `did:plc:x${i}`)]);
    pds.set(alice, WATCH, [carol]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2), post(dave, 3)], contrail.config);

    const first = await contrail.query("post", { networkOf: alice, graphs: ["bluesky"], viewer: alice });
    expect(first.records.map((r) => r.did)).toEqual([bob]);
    // Two pages of the selected graph only; the other graph was not fetched.
    expect(pds.requests).toHaveLength(2);
    expect(pds.requests.every((url) => url.includes(encodeURIComponent(FOLLOW)))).toBe(true);
    expect((await contrail.graphStatus(alice, ["watch"]))[0]!.status).toBe("unavailable");

    const again = await contrail.query("post", { networkOf: alice, graphs: ["bluesky"], viewer: alice });
    expect(again.records.map((r) => r.did)).toEqual([bob]);
    expect(pds.requests).toHaveLength(2);

    // Adding a graph to the selection fetches just that one.
    const both = await contrail.query("post", { networkOf: alice, graphs: ["bluesky", "watch"], viewer: alice });
    expect(both.records.map((r) => r.did).sort()).toEqual([bob, carol]);
    expect(pds.requests).toHaveLength(3);
  });

  it("never syncs without a viewer, or for another actor's network", async () => {
    const { contrail, list } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await ingestRecords(db, [post(bob, 1)], contrail.config);

    // Trusted code that does not say who is asking stays local.
    await expect(contrail.query("post", { networkOf: alice })).rejects.toMatchObject({ error: "GraphNotSynced" });
    // Carol is signed in and asks for Alice's network.
    await expect(contrail.query("post", { networkOf: alice, viewer: carol })).rejects.toMatchObject({
      error: "GraphNotSynced",
      status: 400,
    });
    // networkOf is input: a handle or junk viewer proves nothing either.
    await expect(contrail.query("post", { networkOf: alice, viewer: "" })).rejects.toMatchObject({ error: "GraphNotSynced" });
    expect((await list(`networkOf=${alice}`)).body.error).toBe("GraphNotSynced");
    expect(pds.requests).toEqual([]);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM graph_sync").first<{ n: number }>()).toMatchObject({ n: 0 });

    // Once Alice herself has opened it, others read the stored set, still without requests.
    await contrail.query("post", { networkOf: alice, viewer: alice });
    expect(pds.requests).toHaveLength(1);
    await age(60 * 60_000);
    expect((await contrail.query("post", { networkOf: alice, viewer: carol })).records).toHaveLength(1);
    expect((await contrail.query("post", { networkOf: alice })).records).toHaveLength(1);
    expect(pds.requests).toHaveLength(1);
  });

  it("cold failure: an error naming the cause, never an empty or unfiltered answer; then recovery", async () => {
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await ingestRecords(db, [post(bob, 1), post(dave, 2)], contrail.config);
    pds.intercept = () => new Response("down", { status: 502 });
    await expect(contrail.query("post", { networkOf: alice, viewer: alice })).rejects.toMatchObject({
      error: "GraphNotSynced",
      status: 503,
      message: expect.stringContaining("listRecords HTTP 502"),
    });
    // Repeated opens during the pause do not hammer the PDS.
    const attempts = pds.requests.length;
    await expect(contrail.query("post", { networkOf: alice, viewer: alice })).rejects.toMatchObject({ status: 503 });
    expect(pds.requests).toHaveLength(attempts);

    pds.intercept = undefined;
    await db.prepare("UPDATE graph_sync SET attempted_at = attempted_at - 31000").run();
    expect((await contrail.query("post", { networkOf: alice, viewer: alice })).records.map((r) => r.did)).toEqual([bob]);
  });

  it("stale: answers at once from the stored set and refreshes behind it through waitUntil", async () => {
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await ingestRecords(db, [post(bob, 1), post(carol, 2)], contrail.config);
    await contrail.query("post", { networkOf: alice, viewer: alice });
    await age(11 * 60_000);
    pds.set(alice, FOLLOW, [carol]);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    pds.intercept = async () => { await gate; };
    const background: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => void background.push(promise);

    // The PDS has not answered yet, and the read is already done.
    const served = await contrail.query("post", { networkOf: alice, viewer: alice, waitUntil });
    expect(served.records.map((r) => r.did)).toEqual([bob]);
    expect(background).toHaveLength(1);
    // A second stale read joins the running refresh instead of starting one.
    await contrail.query("post", { networkOf: alice, viewer: alice, waitUntil });
    await vi.waitFor(() => expect(pds.requests).toHaveLength(2));

    release();
    await Promise.all(background);
    expect(pds.requests).toHaveLength(2);
    expect((await contrail.query("post", { networkOf: alice, viewer: alice })).records.map((r) => r.did)).toEqual([carol]);
    expect(pds.requests).toHaveLength(2);
  });

  it("stale refresh failure keeps the last complete set and its timestamp, and is not retried at once", async () => {
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await ingestRecords(db, [post(bob, 1)], contrail.config);
    await contrail.query("post", { networkOf: alice, viewer: alice });
    await age(11 * 60_000);
    const before = (await contrail.graphStatus(alice))[0]!;

    pds.intercept = () => { throw new TypeError("fetch failed"); };
    const background: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => void background.push(promise);
    for (let i = 0; i < 3; i++) {
      const served = await contrail.query("post", { networkOf: alice, viewer: alice, waitUntil });
      expect(served.records.map((r) => r.did)).toEqual([bob]);
      await Promise.all(background);
    }
    // One failed attempt; the two later reads fell inside the failure pause.
    expect(pds.requests).toHaveLength(2);
    const after = (await contrail.graphStatus(alice))[0]!;
    expect(after).toMatchObject({ syncedAt: before.syncedAt, subjects: 1, error: "fetch failed" });
    expect(await edges()).toEqual(["follow:bob"]);
    // A waitUntil that throws (no usable context) does not fail the read.
    const served = await contrail.query("post", {
      networkOf: alice, viewer: alice, waitUntil: () => { throw new Error("no context"); },
    });
    expect(served.records).toHaveLength(1);
  });

  it("concurrent cold reads share one sync", async () => {
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob, ...Array.from({ length: 150 }, (_, i) => `did:plc:x${i}`)]);
    await ingestRecords(db, [post(bob, 1)], contrail.config);
    pds.intercept = async () => { await new Promise((resolve) => setTimeout(resolve, 10)); };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => contrail.query("post", { networkOf: alice, viewer: alice })),
    );
    expect(results.every((result) => result.records.length === 1 && result.records[0]!.did === bob)).toBe(true);
    // One two-page listing in total, not eight.
    expect(pds.requests).toHaveLength(2);
  });

  it("cold: waits for a sync another process holds instead of failing or duplicating it", async () => {
    const { contrail } = await setup();
    await ingestRecords(db, [post(bob, 1)], contrail.config);
    // Another process claimed the lease and is fetching.
    await db
      .prepare("INSERT INTO graph_sync (actor, graph, lease, started_at) VALUES (?, 'follow', 'other-process', ?)")
      .bind(alice, Date.now())
      .run();
    const pending = contrail.query("post", { networkOf: alice, viewer: alice });
    await new Promise((resolve) => setTimeout(resolve, 100));
    // It finishes.
    await db.batch([
      db.prepare("INSERT INTO graph_edges (actor, graph, subject) VALUES (?, 'follow', ?)").bind(alice, bob),
      db
        .prepare("UPDATE graph_sync SET source = ?, synced_at = ?, subjects = 1, lease = NULL, started_at = NULL WHERE actor = ?")
        .bind(`${FOLLOW}#subject`, Date.now(), alice),
    ]);
    expect((await pending).records.map((r) => r.did)).toEqual([bob]);
    expect(pds.requests).toEqual([]);
  });

  it("a hidden viewer gets an empty answer without a sync", async () => {
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await db.prepare("INSERT INTO moderation_hidden (subject, kind, cid, exp) VALUES (?, 'action', '', NULL)").bind(alice).run();
    expect((await contrail.query("post", { networkOf: alice, viewer: alice })).records).toEqual([]);
    expect(pds.requests).toEqual([]);
  });

  it("explicit syncGraph still prewarms, and a prewarmed viewer's first read makes no request", async () => {
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await ingestRecords(db, [post(bob, 1)], contrail.config);
    expect((await contrail.syncGraph(alice))[0]!.status).toBe("synced");
    expect((await contrail.query("post", { networkOf: alice, viewer: alice })).records).toHaveLength(1);
    expect(pds.requests).toHaveLength(1);
  });
});

describe("review regressions", () => {
  const snapshot = async (actor = alice) =>
    db.prepare("SELECT synced_at, subjects FROM graph_sync WHERE actor = ?").bind(actor).first<{ synced_at: number; subjects: number }>();
  const page = (subjects: unknown[], cursor?: string, extra: object[] = []) =>
    Response.json({
      records: [
        ...subjects.map((subject, i) => ({ uri: `at://${alice}/${FOLLOW}/m${cursor ?? "end"}${i}`, cid: "bafy", value: { subject } })),
        ...extra,
      ],
      ...(cursor ? { cursor } : {}),
    });

  it.each([
    ["an empty page that still carries a cursor", (n: number) => (n === 0 ? page([carol], "one") : n === 1 ? page([], "two") : page([bob]))],
    ["a record with no value", () => page([carol], undefined, [{ uri: `at://${alice}/${FOLLOW}/novalue`, cid: "bafy" }])],
    ["a record whose value is not an object", () => page([], undefined, [{ uri: `at://${alice}/${FOLLOW}/str`, cid: "bafy", value: "x" }])],
    ["a null record", () => Response.json({ records: [null] })],
  ])("finding 1: %s fails the sync, first and on refresh", async (_name, respond) => {
    const { contrail, list } = await setup();
    await ingestRecords(db, [post(bob, 1), post(carol, 2)], contrail.config);

    // First sync: stays unavailable, nothing stored.
    let n = 0;
    pds.intercept = () => respond(n++);
    const [first] = await contrail.syncGraph(alice);
    expect(first).toMatchObject({ status: "unavailable", subjects: null });
    expect(await edges()).toEqual([]);
    expect((await list(`networkOf=${alice}`)).body.error).toBe("GraphNotSynced");

    // A good sync, then the same bad listing on refresh: set and timestamp stay.
    pds.intercept = undefined;
    pds.set(alice, FOLLOW, [bob]);
    await contrail.syncGraph(alice, { maxAgeMs: 0 });
    const before = await snapshot();
    n = 0;
    pds.intercept = () => respond(n++);
    const [refreshed] = await contrail.syncGraph(alice, { maxAgeMs: 0 });
    expect(refreshed).toMatchObject({ status: "stale", subjects: 1, syncedAt: Number(before!.synced_at) });
    expect(refreshed!.error).toBeTruthy();
    expect(await snapshot()).toEqual(before);
    expect(await edges()).toEqual(["follow:bob"]);
    expect(authors((await list(`networkOf=${alice}`)).body)).toEqual(["bob"]);
  });

  it("finding 1: follows every cursor to the end, and still ignores well-formed non-DID targets", async () => {
    const { contrail } = await setup();
    let n = 0;
    pds.intercept = () => [page([carol, "not-a-did"], "one"), page([{ did: dave }], "two"), page([bob])][n++]!;
    expect((await contrail.syncGraph(alice))[0]).toMatchObject({ status: "synced", subjects: 2 });
    expect(pds.requests).toHaveLength(3);
    expect(await edges()).toEqual(["follow:bob", "follow:carol"]);
  });

  it("smaller: a final page that arrives after the deadline is not applied", async () => {
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    pds.intercept = async () => { await new Promise((resolve) => setTimeout(resolve, 40)); };
    const [late] = await contrail.syncGraph(alice, { timeoutMs: 15 });
    expect(late!.status).toBe("unavailable");
    expect(await edges()).toEqual([]);
  });

  it("finding 2: an OR inside a pipeline condition cannot escape the graph, moderation or the cursor", async () => {
    db = createTestDb();
    const contrail = new Contrail({
      ...baseConfig({ graphs: true }),
      collections: {
        post: {
          collection: POST,
          pipelineQueries: {
            // Ungrouped on purpose, as a handler might write it.
            either: async () => ({ conditions: ["r.did = ? OR r.did = ?"], params: [carol, bob] }),
          },
        },
      },
      db,
    });
    await contrail.init();
    for (const did of [alice, bob, carol]) {
      await db
        .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
        .bind(did, `${did.slice(8)}.test`, `https://pds-${did.slice(8)}.test`, Date.now())
        .run();
    }
    pds.set(alice, FOLLOW, [bob]);
    const events = [1, 2, 3, 4, 5].flatMap((n) => [post(bob, n), post(carol, n)]);
    await ingestRecords(db, events, contrail.config);
    await contrail.syncGraph(alice);
    const app = contrail.app();
    const get = async (query: string) =>
      (await (await app.fetch(new Request(`http://localhost/xrpc/com.example.post.either?${query}`))).json()) as any;

    // Without the graph: both branches of the handler's OR.
    expect(authors(await get("limit=50"))).toEqual(["bob", "carol"]);
    // With it: Carol is not followed, whichever branch names her.
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await get(`networkOf=${alice}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(authors(result).every((author) => author === "bob")).toBe(true);
      seen.push(...result.records.map((r: any) => r.uri));
      cursor = result.cursor;
    } while (cursor && seen.length < 20);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    // And a hidden record of Bob's stays hidden.
    await db.prepare("INSERT INTO moderation_hidden (subject, kind, cid, exp) VALUES (?, 'action', '', NULL)").bind(post(bob, 3).uri).run();
    expect((await get(`networkOf=${alice}&limit=50`)).records).toHaveLength(4);
    // Contrail.query with a caller-supplied source is grouped the same way.
    const direct = await contrail.query("post", {
      networkOf: alice,
      source: { conditions: ["r.did = ? OR r.did = ?"], params: [carol, bob] },
    });
    expect([...new Set(direct.records.map((r) => r.did))]).toEqual([bob]);
  });

  it("finding 3: a newer excluded host wins over an older cached identity, before any claim or fetch", async () => {
    const { contrail } = await setup({ graphs: true, excludeRepos: { pds: ["https://pds-excluded.test"] } });
    pds.set(alice, FOLLOW, [bob]);
    // identities says an allowed PDS (older); repo_hosts says the excluded one (newer).
    await db.prepare("UPDATE identities SET resolved_at = ?, pds_resolved_at = ? WHERE did = ?").bind(1_000, 1_000, alice).run();
    await db
      .prepare("INSERT INTO repo_hosts (did, pds, resolved_at) VALUES (?, 'https://pds-excluded.test', ?)")
      .bind(alice, Date.now())
      .run();
    await expect(contrail.syncGraph(alice, { maxAgeMs: 0 })).rejects.toThrow(/excluded/);
    await expect(contrail.query("post", { networkOf: alice, viewer: alice })).rejects.toThrow(/excluded/);
    expect(pds.requests).toEqual([]);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM graph_sync").first<{ n: number }>()).toMatchObject({ n: 0 });
    expect(await edges()).toEqual([]);

    // An ordinary excluded host (identities only) leaves no row either.
    await db.prepare("UPDATE identities SET pds = 'https://pds-excluded.test' WHERE did = ?").bind(carol).run();
    await expect(contrail.syncGraph(carol)).rejects.toThrow(/excluded/);
    // An admitted actor on the same instance still syncs.
    pds.set(bob, FOLLOW, [dave]);
    expect((await contrail.syncGraph(bob))[0]!.status).toBe("synced");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM graph_sync").first<{ n: number }>()).toMatchObject({ n: 1 });
  });

  it("finding 3: an anonymous read of an excluded or unknown actor does no lookup", async () => {
    const { list } = await setup({ graphs: true, excludeRepos: { pds: ["https://pds-excluded.test"] } });
    expect((await list("networkOf=did:plc:nobodyknows")).body.error).toBe("GraphNotSynced");
    expect(pds.requests).toEqual([]);
  });

  it("finding 4: graphSource matches nothing for a hidden actor, and its shape is guaranteed", async () => {
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await ingestRecords(db, [post(bob, 1)], contrail.config);
    await contrail.syncGraph(alice);
    const run = async () => {
      const source = await graphSource(db, contrail.config, { networkOf: alice }, "p");
      // No optional chaining needed: both are always arrays.
      const conditions: string[] = source.conditions;
      const params: (string | number)[] = source.params;
      const rows = await db
        .prepare(`SELECT p.uri FROM records_post p WHERE ${conditions.join(" AND ")} AND ${visibleRecordSql("p")}`)
        .bind(...params)
        .all();
      return rows.results.length;
    };
    expect(await run()).toBe(1);
    await db.prepare("INSERT INTO moderation_hidden (subject, kind, cid, exp) VALUES (?, 'action', '', NULL)").bind(alice).run();
    expect(await run()).toBe(0);
    expect((await contrail.query("post", { networkOf: alice })).records).toEqual([]);
    // Hidden and never synced: still nothing, and no error that would reveal state.
    await db.prepare("INSERT INTO moderation_hidden (subject, kind, cid, exp) VALUES (?, 'action', '', NULL)").bind(dave).run();
    expect((await graphSource(db, contrail.config, { networkOf: dave })).conditions).toEqual(["1 = 0"]);
  });

  it("smaller: status tells an old or failed-refresh set from a fresh one, consistently", async () => {
    const { contrail } = await setup();
    pds.set(alice, FOLLOW, [bob]);
    await contrail.syncGraph(alice);
    expect((await contrail.graphStatus(alice))[0]!.status).toBe("fresh");

    // A failed forced refresh: both report stale, and the next ordinary call retries after the pause.
    pds.intercept = () => new Response("no", { status: 500 });
    expect((await contrail.syncGraph(alice, { maxAgeMs: 0 }))[0]!.status).toBe("stale");
    expect((await contrail.graphStatus(alice))[0]).toMatchObject({ status: "stale", error: "listRecords HTTP 500" });
    const paused = pds.requests.length;
    expect((await contrail.syncGraph(alice))[0]).toMatchObject({ status: "stale", error: "listRecords HTTP 500" });
    expect(pds.requests).toHaveLength(paused);
    pds.intercept = undefined;
    await db.prepare("UPDATE graph_sync SET attempted_at = attempted_at - 31000").run();
    expect((await contrail.syncGraph(alice))[0]!.status).toBe("synced");
    expect((await contrail.graphStatus(alice))[0]!.status).toBe("fresh");

    // A year-old success is not fresh.
    await db.prepare("UPDATE graph_sync SET synced_at = synced_at - ?").bind(365 * 86_400_000).run();
    expect((await contrail.graphStatus(alice))[0]).toMatchObject({ status: "stale", subjects: 1 });
  });
});
