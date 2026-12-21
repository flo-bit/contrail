/** One scale run: seed a deterministic corpus through real ingestion, then drive
 * real XRPC routes through the framework's Hono app on one local backend. */
import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { Contrail, createIngestEvent, ingestRecords, saveCursor, type ContrailConfig, type IngestEvent } from "@atmo-dev/contrail";
import type { Backend } from "./backends.ts";
import {
  CATEGORIES, COMMON_TERM, FIXED_NOW, KINDS, NAMESPACE, NSIDS, RARE_TERM, actorDid, actorHandle, celebrityFollowers, createDigest,
  generateEvents, planDataset, postAuthor, postRecord, postUri, type DatasetPlan, type SyntheticEvent,
} from "./dataset.ts";
import { createMeter, type Counters, type SqlSample } from "./meter.ts";
import { summarize } from "./stats.ts";

export interface RunOptions {
  records: number; seed: number; batchSize: number; warmups: number; iterations: number; operations: number;
  maxSeconds: number; maxDbBytes: number; minFreeBytes: number; optimize: boolean; workDir: string;
  log: (message: string) => void;
}
class BudgetExceeded extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`Validation failed: ${message}`);
}
const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;
function perUnit(counters: Counters, units: number) {
  return {
    statements: round(counters.statements / units), batches: round(counters.batches / units),
    rowsReturned: round(counters.rowsReturned / units), changes: round(counters.changes / units),
    rowsRead: counters.rowsRead == null ? null : round(counters.rowsRead / units),
    rowsWritten: counters.rowsWritten == null ? null : round(counters.rowsWritten / units),
    dbMs: round(counters.dbMs / units),
  };
}
function addCounters(into: Counters, from: Counters) {
  into.statements += from.statements; into.batches += from.batches; into.rowsReturned += from.rowsReturned;
  into.changes += from.changes; into.dbMs += from.dbMs;
  if (into.rowsRead != null && from.rowsRead != null) into.rowsRead += from.rowsRead;
  if (into.rowsWritten != null && from.rowsWritten != null) into.rowsWritten += from.rowsWritten;
}

export function scaleConfig(warnings: string[]): ContrailConfig {
  return {
    namespace: NAMESPACE,
    collections: {
      post: {
        collection: NSIDS.post,
        queryable: { category: {}, lang: {}, createdAt: { type: "range" } },
        searchable: ["text"],
        relations: {
          comments: { collection: "comment" },
          reactions: { collection: "reaction", groupBy: "kind", groups: Object.fromEntries(KINDS.map(([kind]) => [kind, kind])) },
        },
      },
      comment: { collection: NSIDS.comment, references: { post: { collection: "post", field: "subject.uri" } } },
      reaction: { collection: NSIDS.reaction },
      profile: { collection: NSIDS.profile, discover: false },
      follow: { collection: NSIDS.follow, discover: false, subjectField: "subject" },
    },
    profiles: [NSIDS.profile],
    feeds: { following: { follow: "follow", targets: ["post"], maxItems: 100 } },
    constellation: false,
    logger: {
      log() {},
      warn(...args: unknown[]) { if (warnings.length < 20) warnings.push(args.join(" ").slice(0, 300)); },
      error(...args: unknown[]) { if (warnings.length < 20) warnings.push(`error: ${args.join(" ").slice(0, 300)}`); },
    },
  } as ContrailConfig;
}

interface Oracle {
  categories: Record<string, number>; rareTermPosts: number; commonTermPosts: number;
  hotPost: { uri: string; comments: number; reactions: number; byKind: Record<string, number> };
  hotAuthor: { did: string; posts: number };
  coldAuthor: { did: string; index: number; posts: number };
  coldPost: { uri: string; comments: number; reactions: number };
}
interface Page { status: number; body: any }
interface QueryCase {
  name: string; description: string;
  /** Performs one iteration; returns every HTTP response it made, in order. */
  run(get: (path: string) => Promise<Page>): Promise<Page[]>;
  validate(pages: Page[]): void;
}

export async function runScale(backend: Backend, options: RunOptions) {
  const started = performance.now();
  const plan = planDataset({ records: options.records, seed: options.seed });
  const warnings: string[] = [];
  const config = scaleConfig(warnings);
  const meter = createMeter(backend.db, { metadata: backend.metadata });
  const db = meter.db;
  const contrail = new Contrail({ ...config, db });
  const resolved = contrail.config;
  let assertions = 0;
  let networkAttempts = 0;
  let peakRss = 0;
  const rss = () => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); };
  const deadline = started + options.maxSeconds * 1000;
  const originalFetch = globalThis.fetch;
  // The suite is offline by contract: any acquisition/enrichment attempt is counted and fails.
  if (!backend.metadata) {
    globalThis.fetch = (async () => { networkAttempts++; throw new Error("Scale fixtures must not access the network"); }) as typeof fetch;
  }
  const result: Record<string, any> = {
    backend: backend.name, backendLabel: backend.label, counterSource: backend.counterSource, versions: backend.versions,
    dataset: { records: plan.records, seed: plan.seed, plan, digest: null as string | null },
    completed: false, incompleteReason: null as string | null,
    seed: null, storage: null, queries: [] as any[], ingestion: [] as any[],
  };

  async function guard(stage: string) {
    rss();
    if (performance.now() > deadline) throw new BudgetExceeded(`time budget of ${options.maxSeconds}s exceeded during ${stage}`);
    const free = await statfs(options.workDir);
    if (free.bavail * free.bsize < options.minFreeBytes) throw new BudgetExceeded(`free disk below ${options.minFreeBytes} bytes during ${stage}`);
  }
  const toIngest = (event: SyntheticEvent, operation: "create" | "update" | "delete" = "create"): IngestEvent => createIngestEvent({
    did: event.did, collection: event.collection, rkey: event.rkey, operation, value: operation === "delete" ? null : event.record,
    cid: operation === "delete" ? null : event.cid, timeUs: event.timeUs, indexedAt: FIXED_NOW * 1000,
    source: { id: "local", epoch: "scale-v1", time_us: event.seq, cursor: String(event.seq) },
  } as any);
  const knownDids = new Set(Array.from({ length: plan.actors }, (_, i) => actorDid(i)));
  async function ingestBatch(events: IngestEvent[]) {
    const outcome = await ingestRecords(db, events, resolved, { knownDids });
    await saveCursor(db, Number(events.at(-1)!.source!.cursor));
    return outcome;
  }

  try {
    await guard("start");
    const schema = await meter.measure(() => contrail.init());
    await meter.measure(async () => {
      for (let i = 0; i < plan.actors; i += 50) {
        await db.batch(Array.from({ length: Math.min(50, plan.actors - i) }, (_, j) =>
          db.prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
            .bind(actorDid(i + j), actorHandle(i + j), "https://pds.invalid", Date.now())));
      }
    });

    // ---- Seed through the normal ingestion path, streaming, with an oracle built from the generator.
    const digest = createDigest();
    const oracle: Oracle = {
      categories: {}, rareTermPosts: 0, commonTermPosts: 0,
      hotPost: { uri: postUri(plan, 0), comments: 0, reactions: 0, byKind: {} },
      hotAuthor: { did: actorDid(0), posts: 0 }, coldAuthor: { did: "", index: -1, posts: 0 },
      coldPost: { uri: postUri(plan, Math.floor(plan.posts / 3)), comments: 0, reactions: 0 },
    };
    const authorCounts = new Uint32Array(plan.actors);
    const tail: SyntheticEvent[] = [];
    const phases: any[] = [];
    let phase: { name: string; records: number; accepted: number; batches: number; ms: number; counters: Counters; progress: any[] } | undefined;
    let batch: IngestEvent[] = [];
    let batchesSinceGuard = 0;
    const phaseOf = (collection: string) => collection === NSIDS.profile ? "profiles" : collection === NSIDS.follow ? "follows" : "content";
    async function flush() {
      if (!batch.length || !phase) return;
      const events = batch; batch = [];
      const measured = await meter.measure(() => ingestBatch(events));
      const dropped = Object.entries(measured.value.dropped).filter(([, n]) => n);
      check(measured.value.accepted.length === events.length && !dropped.length, `seed ingestion dropped ${JSON.stringify(dropped)}`);
      phase.records += events.length; phase.accepted += measured.value.accepted.length; phase.batches++; phase.ms += measured.ms;
      addCounters(phase.counters, measured.counters);
      if (++batchesSinceGuard >= 40) {
        batchesSinceGuard = 0;
        await guard(`seed ${phase.name}`);
        if (phase.name === "content" && (phase.progress.at(-1)?.records ?? 0) + plan.records / 10 <= phase.records) {
          phase.progress.push({ records: phase.records, ms: round(phase.ms, 0) });
          options.log(`  seed ${phase.records.toLocaleString()} content records, ${Math.round(phase.records / (phase.ms / 1000))}/s`);
          const size = (await backend.storage()) as any;
          if ((size.directoryBytes ?? 0) > options.maxDbBytes) throw new BudgetExceeded(`database exceeded ${options.maxDbBytes} bytes during seed`);
        }
      }
    }
    for (const event of generateEvents(plan)) {
      const name = phaseOf(event.collection);
      if (phase?.name !== name) {
        await flush();
        if (phase) phases.push(phase);
        phase = { name, records: 0, accepted: 0, batches: 0, ms: 0, counters: { statements: 0, batches: 0, rowsReturned: 0, changes: 0, rowsRead: backend.metadata ? 0 : null, rowsWritten: backend.metadata ? 0 : null, dbMs: 0 }, progress: [] };
      }
      digest.add(event);
      if (event.collection === NSIDS.post) {
        const index = Number(event.rkey.slice(1));
        authorCounts[postAuthor(plan, index)]!++;
        const category = event.record.category as string;
        oracle.categories[category] = (oracle.categories[category] ?? 0) + 1;
        const words = (event.record.text as string).split(" ");
        if (words.includes(RARE_TERM)) oracle.rareTermPosts++;
        if (words.includes(COMMON_TERM)) oracle.commonTermPosts++;
      } else if (event.collection === NSIDS.comment || event.collection === NSIDS.reaction) {
        const target = (event.record.subject as { uri: string }).uri;
        for (const post of [oracle.hotPost, oracle.coldPost]) {
          if (target !== post.uri) continue;
          if (event.collection === NSIDS.comment) post.comments++;
          else {
            post.reactions++;
            if (post === oracle.hotPost) { const kind = event.record.kind as string; oracle.hotPost.byKind[kind] = (oracle.hotPost.byKind[kind] ?? 0) + 1; }
          }
        }
      }
      if (name === "content") { tail.push(event); if (tail.length > options.operations) tail.shift(); }
      batch.push(toIngest(event));
      if (batch.length >= options.batchSize) await flush();
    }
    await flush();
    if (phase) phases.push(phase);
    oracle.hotAuthor.posts = authorCounts[0]!;
    for (let i = plan.actors - 2; i > celebrityFollowers(plan.actors) + 1; i--) {
      if (authorCounts[i]! >= 1) { oracle.coldAuthor = { did: actorDid(i), index: i, posts: authorCounts[i]! }; break; }
    }
    check(oracle.coldAuthor.index > 0, "dataset has a cold author");
    result.dataset.digest = digest.done();
    result.dataset.oracle = oracle;
    result.seed = {
      path: "ingestRecords + saveCursor per batch (normal live-ingest projection path, not the bulk loader)",
      batchSize: options.batchSize, schemaMs: round(schema.ms, 1),
      phases: phases.map((entry) => ({
        name: entry.name, records: entry.records, batches: entry.batches, ms: round(entry.ms, 1),
        recordsPerSecond: round(entry.records / (entry.ms / 1000), 1), perRecord: perUnit(entry.counters, entry.records),
        totals: { ...entry.counters, dbMs: round(entry.counters.dbMs, 1) }, ...(entry.progress.length ? { progress: entry.progress } : {}),
      })),
    };
    const seededRecords = phases.reduce((sum, entry) => sum + entry.accepted, 0);
    check(seededRecords === plan.records, `seeded ${seededRecords} of ${plan.records}`);
    assertions++;

    // ---- Post-seed state the routes need so they never attempt network acquisition.
    const feedHot = actorDid(2), feedCold = actorDid(oracle.coldAuthor.index + 1);
    await meter.measure(async () => {
      for (const did of [oracle.hotAuthor.did, oracle.coldAuthor.did]) for (const nsid of [NSIDS.post, NSIDS.profile]) {
        await db.prepare("INSERT INTO backfills (did, collection, completed) VALUES (?, ?, 1) ON CONFLICT DO NOTHING").bind(did, nsid).run();
      }
      for (const actor of [feedHot, feedCold]) {
        await db.prepare("INSERT INTO feed_backfills (actor, feed, completed) VALUES (?, 'following', 1) ON CONFLICT DO NOTHING").bind(actor).run();
      }
    });
    const optimize = options.optimize ? await meter.measure(() => contrail.optimize()) : null;
    result.planner = options.optimize
      ? { statistics: "contrail.optimize() after seed (bounded planner statistics; no-op on Postgres)", ms: round(optimize!.ms, 1) }
      : { statistics: "none (--skip-optimize)" };

    // ---- Verify the corpus against the generator before timing anything.
    const tables: Record<string, number> = {};
    await meter.measure(async () => {
      for (const [short, expected] of Object.entries({ post: plan.posts, comment: plan.comments, reaction: plan.reactions, profile: plan.profiles, follow: plan.follows })) {
        const row = await db.prepare(`SELECT COUNT(*) AS n FROM records_${short}`).first<{ n: number }>();
        tables[`records_${short}`] = Number(row!.n);
        check(Number(row!.n) === expected, `records_${short} has ${row!.n}, expected ${expected}`);
        assertions++;
      }
      for (const table of ["feed_items", "record_versions", "identities"]) {
        tables[table] = Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n);
      }
    });
    result.storage = { rows: tables, ...(await backend.storage()) };
    await guard("verification");

    // ---- Query workloads through the real Hono routes.
    const app = contrail.app();
    const get = async (path: string): Promise<Page> => {
      const response = await app.fetch(new Request(`http://scale.invalid/xrpc/${NAMESPACE}.${path}`));
      return { status: response.status, body: await response.json() };
    };
    const deepCursor = async (index: number) => {
      const page = await contrail.query("post", { limit: 1, source: { conditions: ["r.uri = ?"], params: [postUri(plan, index)] } } as any);
      check(page.cursor, "deep cursor fixture");
      return encodeURIComponent(page.cursor!);
    };
    let deep = "", deepest = "";
    await meter.measure(async () => { deep = await deepCursor(Math.floor(plan.posts / 2)); deepest = await deepCursor(Math.floor(plan.posts / 20)); });

    const records = (page: Page, max: number, min = 1) => {
      check(page.status === 200, `HTTP ${page.status}: ${JSON.stringify(page.body).slice(0, 200)}`);
      const list = page.body.records;
      check(Array.isArray(list) && list.length >= min && list.length <= max, `page size ${list?.length} outside ${min}..${max}`);
      for (const record of list) {
        check(typeof record.uri === "string" && typeof record.did === "string" && typeof record.rkey === "string" &&
          typeof record.collection === "string" && typeof record.time_us === "number" && record.value && typeof record.value === "object", "record shape");
      }
      return list as any[];
    };
    const chronological = (list: any[]) => check(list.every((record, i) => i === 0 || list[i - 1].time_us >= record.time_us), "newest-first order");
    const disjoint = (pages: any[][]) => {
      const uris = pages.flat().map((record) => record.uri);
      check(new Set(uris).size === uris.length, "cursor pages overlap");
    };
    const every = (list: any[], predicate: (record: any) => boolean, message: string) => check(list.every(predicate), message);
    const walk = (path: string, pages: number, first = "") => async (fetchPage: (path: string) => Promise<Page>) => {
      const out: Page[] = [];
      let cursor = first;
      for (let i = 0; i < pages; i++) {
        const page = await fetchPage(`${path}${cursor ? `&cursor=${cursor}` : ""}`);
        out.push(page);
        if (!page.body?.cursor) break;
        cursor = encodeURIComponent(page.body.cursor);
      }
      return out;
    };
    const window = { min: new Date(FIXED_NOW - Math.floor(plan.posts / 2) * 3000).toISOString(), max: new Date(FIXED_NOW - Math.floor(plan.posts / 2) * 3000 + 3_600_000).toISOString() };
    const hot = encodeURIComponent(oracle.hotPost.uri), cold = encodeURIComponent(oracle.coldPost.uri);
    const one = (path: string) => async (fetchPage: (path: string) => Promise<Page>) => [await fetchPage(path)];
    const hasWord = (record: any, term: string) => String(record.value.text).split(" ").includes(term);

    const cases: QueryCase[] = [
      { name: "list.first-page", description: "newest 50 posts", run: one("post.listRecords?limit=50"),
        validate: ([page]) => { const list = records(page!, 50, 50); chronological(list); check(page!.body.cursor, "cursor"); } },
      { name: "list.cursor-walk", description: "5 consecutive chronological pages of 50 via cursor", run: walk("post.listRecords?limit=50", 5),
        validate: (pages) => { const lists = pages.map((page) => records(page, 50)); lists.forEach(chronological); chronological(lists.flat()); disjoint(lists); check(lists.length >= 2, "walked pages"); } },
      { name: "list.deep-page", description: "chronological page 50% into the corpus", run: one(`post.listRecords?limit=50&cursor=${deep}`),
        validate: ([page]) => chronological(records(page!, 50, 50)) },
      { name: "list.deepest-page", description: "chronological page 95% into the corpus", run: one(`post.listRecords?limit=50&cursor=${deepest}`),
        validate: ([page]) => chronological(records(page!, 50, Math.min(50, Math.floor(plan.posts / 40)))) },
      { name: "filter.common", description: `category=notes (${Math.round(CATEGORIES[0][1] * 100)}% of posts)`, run: one("post.listRecords?limit=50&category=notes"),
        validate: ([page]) => { const list = records(page!, 50, 50); chronological(list); every(list, (r) => r.value.category === "notes", "filter"); } },
      { name: "filter.rare", description: "category=rare (0.5% of posts)", run: one("post.listRecords?limit=50&category=rare"),
        validate: ([page]) => { const list = records(page!, 50, Math.min(50, oracle.categories.rare ?? 0)); chronological(list); every(list, (r) => r.value.category === "rare", "filter"); } },
      { name: "filter.cursor-walk", description: "4 filtered pages of 25 (category=photos) via cursor", run: walk("post.listRecords?limit=25&category=photos", 4),
        validate: (pages) => { const lists = pages.map((page) => records(page, 25)); disjoint(lists); chronological(lists.flat()); every(lists.flat(), (r) => r.value.category === "photos", "filter survives cursor"); check(lists.length >= 2, "walked pages"); } },
      { name: "filter.deep-page", description: "filtered page (category=links) 50% into the corpus", run: one(`post.listRecords?limit=25&category=links&cursor=${deep}`),
        validate: ([page]) => { const list = records(page!, 25); chronological(list); every(list, (r) => r.value.category === "links", "filter"); } },
      { name: "filter.combined", description: "category=photos AND lang=de", run: one("post.listRecords?limit=50&category=photos&lang=de"),
        validate: ([page]) => every(records(page!, 50), (r) => r.value.category === "photos" && r.value.lang === "de", "both filters") },
      { name: "range.window", description: "createdAt within a 1h window mid-corpus", run: one(`post.listRecords?limit=50&createdAtMin=${encodeURIComponent(window.min)}&createdAtMax=${encodeURIComponent(window.max)}`),
        validate: ([page]) => every(records(page!, 50), (r) => r.value.createdAt >= window.min && r.value.createdAt <= window.max, "range") },
      { name: "actor.hot", description: "posts by the hot author", run: one(`post.listRecords?limit=50&actor=${oracle.hotAuthor.did}`),
        validate: ([page]) => { const list = records(page!, 50, Math.min(50, oracle.hotAuthor.posts)); chronological(list); every(list, (r) => r.did === oracle.hotAuthor.did, "author"); } },
      { name: "actor.hot-filtered", description: "hot author's posts with category=links", run: one(`post.listRecords?limit=50&actor=${oracle.hotAuthor.did}&category=links`),
        validate: ([page]) => every(records(page!, 50), (r) => r.did === oracle.hotAuthor.did && r.value.category === "links", "author+filter") },
      { name: "actor.cold", description: "posts by a cold author", run: one(`post.listRecords?limit=50&actor=${oracle.coldAuthor.did}`),
        validate: ([page]) => { const list = records(page!, 50); check(list.length === Math.min(50, oracle.coldAuthor.posts), "cold author post count"); every(list, (r) => r.did === oracle.coldAuthor.did, "author"); } },
      { name: "search.common", description: `full-text term in ~30% of posts ("${COMMON_TERM}")`, run: one(`post.listRecords?limit=50&search=${COMMON_TERM}`),
        validate: ([page]) => every(records(page!, 50, 50), (r) => hasWord(r, COMMON_TERM), "search match") },
      { name: "search.rare", description: `full-text term in ~0.1% of posts ("${RARE_TERM}")`, run: one(`post.listRecords?limit=50&search=${RARE_TERM}`),
        validate: ([page]) => { const list = records(page!, 50, Math.min(50, oracle.rareTermPosts)); every(list, (r) => hasWord(r, RARE_TERM), "search match"); if (oracle.rareTermPosts <= 50) check(list.length === oracle.rareTermPosts, `rare term count ${list.length} != ${oracle.rareTermPosts}`); } },
      { name: "search.filtered", description: "full-text term with category=photos", run: one(`post.listRecords?limit=50&search=${COMMON_TERM}&category=photos`),
        validate: ([page]) => every(records(page!, 50), (r) => hasWord(r, COMMON_TERM) && r.value.category === "photos", "search+filter") },
      { name: "sort.relation-count", description: "posts ordered by reaction count", run: one("post.listRecords?limit=50&sort=reactionsCount"),
        validate: ([page]) => { const list = records(page!, 50, 50); check(list[0].uri === oracle.hotPost.uri && list[0].reactionsCount === oracle.hotPost.reactions, "hot post first with exact count"); check(list.every((r, i) => i === 0 || (list[i - 1].reactionsCount ?? 0) >= (r.reactionsCount ?? 0)), "count order"); } },
      { name: "preview.list", description: "20 posts with 3 comment + 3 reaction previews and profiles", run: one("post.listRecords?limit=20&hydrateComments=3&hydrateReactions=3&profiles=true"),
        validate: ([page]) => { const list = records(page!, 20, 20); check(Array.isArray(page!.body.profiles) && page!.body.profiles.length > 0, "profiles"); every(list, (r) => (r.commentsCount ?? 0) > 0 === (JSON.stringify(r.comments ?? null).includes(NSIDS.comment)), "comment previews agree with counts"); check(list.some((r) => (r.commentsCount ?? 0) > 0), "some previews"); } },
      { name: "relation.hot", description: "hot post (15% of all children) with 10+10 previews", run: one(`post.getRecord?uri=${hot}&hydrateComments=10&hydrateReactions=10`),
        validate: ([page]) => {
          check(page!.status === 200 && page!.body.uri === oracle.hotPost.uri, "hot record");
          check(page!.body.commentsCount === oracle.hotPost.comments && page!.body.reactionsCount === oracle.hotPost.reactions, `hot counts ${page!.body.commentsCount}/${page!.body.reactionsCount} != ${oracle.hotPost.comments}/${oracle.hotPost.reactions}`);
          check(page!.body.reactionsLikeCount === oracle.hotPost.byKind.like, "grouped count");
          check(JSON.stringify(page!.body.comments ?? null).includes(NSIDS.comment) && JSON.stringify(page!.body.reactions ?? null).includes(NSIDS.reaction), "previews present");
        } },
      { name: "relation.cold", description: "cold post with 10+10 previews", run: one(`post.getRecord?uri=${cold}&hydrateComments=10&hydrateReactions=10`),
        validate: ([page]) => { check(page!.status === 200 && page!.body.uri === oracle.coldPost.uri, "cold record"); check((page!.body.commentsCount ?? 0) === oracle.coldPost.comments && (page!.body.reactionsCount ?? 0) === oracle.coldPost.reactions, "cold counts"); } },
      { name: "reference.list", description: "20 comments each hydrating its parent post", run: one("comment.listRecords?limit=20&hydratePost=true"),
        validate: ([page]) => every(records(page!, 20, 20), (r) => r.post && typeof r.post === "object", "reference hydrated") },
      { name: "feed.hot", description: "following feed of a follower of the hot author, 2 pages", run: walk(`getFeed?feed=following&actor=${feedHot}&limit=25`, 2),
        validate: (pages) => { const lists = pages.map((page) => records(page, 25)); disjoint(lists); every(lists.flat(), (r) => r.did === actorDid(0) || r.did === actorDid(1), "feed authors are followed"); } },
      { name: "feed.cold", description: "following feed of an actor following one cold author", run: one(`getFeed?feed=following&actor=${feedCold}&limit=25`),
        validate: ([page]) => { const list = records(page!, 25); check(list.length === Math.min(25, oracle.coldAuthor.posts), "cold feed size"); every(list, (r) => r.did === oracle.coldAuthor.did, "feed author"); } },
      { name: "profile.get", description: "getProfile for the hot author", run: one(`getProfile?actor=${oracle.hotAuthor.did}`),
        validate: ([page]) => check(page!.status === 200 && JSON.stringify(page!.body).includes(oracle.hotAuthor.did), `profile ${page!.status}`) },
    ];

    const fingerprint = (pages: Page[]) => createHash("sha256").update(JSON.stringify(pages.map((page) => [page.status,
      Array.isArray(page.body?.records) ? page.body.records.map((r: any) => [r.uri, r.cid, r.commentsCount, r.reactionsCount]) : [page.body?.uri, page.body?.cid, page.body?.commentsCount, page.body?.reactionsCount, page.body?.did],
    ]))).digest("hex").slice(0, 16);
    for (const queryCase of cases) {
      await guard(`query ${queryCase.name}`);
      const samples = new Map<string, SqlSample>();
      const first = await meter.measure(() => queryCase.run(get), samples);
      queryCase.validate(first.value);
      assertions++;
      const expected = fingerprint(first.value);
      const requests = first.value.length;
      for (let i = 0; i < options.warmups; i++) await meter.measure(() => queryCase.run(get));
      const timings: number[] = [];
      const totals: Counters = { ...first.counters, statements: 0, batches: 0, rowsReturned: 0, changes: 0, dbMs: 0, rowsRead: backend.metadata ? 0 : null, rowsWritten: backend.metadata ? 0 : null };
      for (let i = 0; i < options.iterations; i++) {
        const measured = await meter.measure(() => queryCase.run(get));
        check(fingerprint(measured.value) === expected, `${queryCase.name}: unstable result across iterations`);
        timings.push(measured.ms / requests);
        addCounters(totals, measured.counters);
      }
      const plans: any[] = [];
      for (const sample of samples.values()) {
        if (!/^\s*(SELECT|WITH)/i.test(sample.sql)) continue;
        let planRows: unknown;
        try {
          const explained = await backend.db.prepare(backend.explainPrefix + sample.sql).bind(...sample.binds).all<any>();
          planRows = explained.results.map((row) => row.detail ?? row["QUERY PLAN"] ?? JSON.stringify(row));
        } catch (error) { planRows = `unavailable: ${error instanceof Error ? error.message.slice(0, 160) : error}`; }
        plans.push({ sql: sample.sql.length > 1500 ? `${sample.sql.slice(0, 1500)}...` : sample.sql, statementsInFirstCall: sample.statements, plan: planRows });
      }
      const body = first.value[0]!.body;
      result.queries.push({
        name: queryCase.name, description: queryCase.description, requestsPerIteration: requests,
        warmups: options.warmups, iterations: options.iterations,
        firstCallMsPerRequest: round(first.ms / requests), timing: summarize(timings),
        perRequest: perUnit(totals, options.iterations * requests),
        shape: { status: first.value.map((page) => page.status), records: first.value.map((page) => Array.isArray(page.body?.records) ? page.body.records.length : 1), hasCursor: Boolean(body?.cursor), keys: Object.keys(body ?? {}).slice(0, 12) },
        validation: "passed", fingerprint: expected, plans,
      });
      options.log(`  ${queryCase.name.padEnd(22)} p50 ${result.queries.at(-1).timing.p50Ms.toFixed(2)}ms  p95 ${result.queries.at(-1).timing.p95Ms.toFixed(2)}ms  stmts ${result.queries.at(-1).perRequest.statements}${backend.metadata ? `  rowsRead ${result.queries.at(-1).perRequest.rowsRead}` : ""}`);
    }

    // ---- Mutation workloads last: they change the corpus, so query fingerprints above stay reproducible.
    let seq = plan.records;
    const synth = (did: string, collection: string, rkey: string, record: Record<string, unknown>): SyntheticEvent => {
      seq++;
      return { did, collection, rkey, record, cid: `bafymutation${seq.toString(36)}`, timeUs: (FIXED_NOW - 86_400_000) * 1000 + seq, seq };
    };
    async function workload(name: string, description: string, events: IngestEvent[], expect: (accepted: number, dropped: Record<string, number>) => void) {
      await guard(`ingest ${name}`);
      let accepted = 0;
      const dropped: Record<string, number> = {};
      const measured = await meter.measure(async () => {
        for (let i = 0; i < events.length; i += options.batchSize) {
          const outcome = await ingestBatch(events.slice(i, i + options.batchSize));
          accepted += outcome.accepted.length;
          for (const [key, count] of Object.entries(outcome.dropped)) if (count) dropped[key] = (dropped[key] ?? 0) + (count as number);
        }
      });
      expect(accepted, dropped);
      assertions++;
      result.ingestion.push({
        name, description, units: events.length, accepted, dropped, ms: round(measured.ms, 1),
        unitsPerSecond: round(events.length / (measured.ms / 1000), 1), perUnit: perUnit(measured.counters, events.length),
      });
      options.log(`  ${name.padEnd(22)} ${Math.round(events.length / (measured.ms / 1000))}/s`);
    }
    const n = options.operations;
    const all = (accepted: number, dropped: Record<string, number>) => check(accepted === n && !Object.keys(dropped).length, `expected ${n} accepted, got ${accepted} ${JSON.stringify(dropped)}`);
    const created = Array.from({ length: n }, (_, i) => synth(actorDid(postAuthor(plan, i)), NSIDS.post, `new${i}`, postRecord(plan, i)));
    await workload("ingest.create", "new posts from skewed authors (index, FTS, feed fan-out)", created.map((event) => toIngest(event)), all);
    const updated = Array.from({ length: n }, (_, i) => {
      const index = Math.floor(plan.posts / 4) + i;
      return synth(actorDid(postAuthor(plan, index)), NSIDS.post, `p${index}`, { ...postRecord(plan, index), text: `edited ${i} ${COMMON_TERM}` });
    });
    await workload("ingest.update", "edits to distinct cold posts", updated.map((event) => toIngest(event, "update")), all);
    await workload("ingest.exact-replay", "replay of the newest seed events (same CID and source position)", tail.map((event) => toIngest(event)),
      (accepted, dropped) => check(accepted === 0 && dropped.superseded === tail.length, `replay must be fully superseded: ${accepted} ${JSON.stringify(dropped)}`));
    const hotReactions = Array.from({ length: n }, (_, i) => synth(actorDid(i % plan.actors), NSIDS.reaction, `hot${i}`, { $type: NSIDS.reaction, subject: { uri: oracle.hotPost.uri }, kind: "like", createdAt: new Date(FIXED_NOW).toISOString() }));
    await workload("ingest.hot-reactions", "new reactions on the hot post (hot counter maintenance)", hotReactions.map((event) => toIngest(event)), all);
    const coldReactions = Array.from({ length: n }, (_, i) => synth(actorDid(i % plan.actors), NSIDS.reaction, `cold${i}`, { $type: NSIDS.reaction, subject: { uri: postUri(plan, Math.floor(plan.posts / 5) + i) }, kind: "love", createdAt: new Date(FIXED_NOW).toISOString() }));
    await workload("ingest.cold-reactions", "new reactions spread over distinct cold posts", coldReactions.map((event) => toIngest(event)), all);
    await workload("ingest.delete", "deletes of the posts created above", created.map((event) => toIngest(synth(event.did, event.collection, event.rkey, {}), "delete")), all);
    const after = await get(`post.getRecord?uri=${hot}`);
    check(after.body.reactionsCount === oracle.hotPost.reactions + n && after.body.reactionsLikeCount === (oracle.hotPost.byKind.like ?? 0) + n, "hot counts after mutation workloads");
    const postsAfter = Number((await backend.db.prepare("SELECT COUNT(*) AS n FROM records_post").first<{ n: number }>())!.n);
    check(postsAfter === plan.posts, `posts after create+delete: ${postsAfter}`);
    assertions += 2;
    if (!backend.metadata) check(networkAttempts === 0, `${networkAttempts} network attempts`);
    result.storageAfterWorkloads = await backend.storage();
    result.completed = true;
  } catch (error) {
    result.incompleteReason = error instanceof Error ? error.message : String(error);
    if (!(error instanceof BudgetExceeded)) result.failure = error instanceof Error ? (error.stack ?? "").split("\n").slice(0, 6).join("\n") : null;
  } finally {
    globalThis.fetch = originalFetch;
    rss();
  }
  result.verification = { assertions, networkAttempts: backend.metadata ? "not instrumented (fetch is used by the local D1 binding)" : networkAttempts, warnings };
  result.peakRssBytes = peakRss;
  result.elapsedMs = round(performance.now() - started, 0);
  return result;
}
