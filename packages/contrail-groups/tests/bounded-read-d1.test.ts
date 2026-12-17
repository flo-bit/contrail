// The bounded reader on the local workerd D1 binding (Miniflare, as
// `wrangler dev --local` runs it): binding calls, statements and D1's own
// `rows_read`, at 10 and at 10,000 members, beside the readers it replaces.
// A fixture: real runtime, real records, a stand-in host that is never
// asked. Not an application endpoint and not a hosted database.
// NO_WORKERD=1 skips it.
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { ALICE, BOB, CAROL, GROUP, HOST, LABEL, MEMBERS, spaceOf, world } from "./support/runtime.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { calendar, event, orders, upcoming } from "../examples/upcoming.js";
import { copy, grow, history, setup } from "./support/warm-fixture.js";
import { INBOX, POSTS, collections, types } from "./support/warm-plan.js";
import type { GroupRead, GroupReadInput } from "../src/index.js";

type Cost = { calls: number; batches: number; statements: number; rowsRead: number; rowsWritten: number };
/** Count what the binding executes. Statements stay D1's own for `batch`. */
function metered(d1: D1Database) {
  let cost: Cost | null = null;
  const seen: { sql: string; args: unknown[] }[] = [];
  const inner = new WeakMap<object, D1PreparedStatement>();
  const meta = (result: { meta?: { rows_read?: number; rows_written?: number } }) => {
    if (!cost) return;
    cost.rowsRead += result.meta?.rows_read ?? 0;
    cost.rowsWritten += result.meta?.rows_written ?? 0;
  };
  const wrap = (statement: D1PreparedStatement, sql: string, args: unknown[]): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql, values),
      async all() {
        if (cost) (cost.calls++, cost.statements++);
        const result = await statement.all();
        meta(result);
        return result;
      },
      async run() {
        if (cost) (cost.calls++, cost.statements++);
        const result = await statement.run();
        meta(result);
        return result;
      },
      async first() {
        return (await wrapped.all()).results[0] ?? null;
      },
    } as unknown as D1PreparedStatement;
    inner.set(wrapped, statement);
    seen.push({ sql, args });
    return wrapped;
  };
  const db = {
    prepare: (sql: string) => wrap(d1.prepare(sql), sql, []),
    async batch(statements: D1PreparedStatement[]) {
      if (cost) (cost.calls++, cost.batches++, (cost.statements += statements.length));
      const results = await d1.batch(statements.map((statement) => inner.get(statement)!));
      results.forEach(meta);
      return results;
    },
  };
  return {
    db,
    seen,
    async measure<T>(work: () => Promise<T>) {
      cost = { calls: 0, batches: 0, statements: 0, rowsRead: 0, rowsWritten: 0 };
      try {
        const result = await work();
        return { result, ...cost };
      } finally {
        cost = null;
      }
    },
  };
}

it.skipIf(!process.env.PRIVATE_BENCH || process.env.NO_WORKERD)("benchmarks whole private calendar responses", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const dir = mkdtempSync(join(tmpdir(), "private-calendar-"));
  const path = join(dir, "projection.sqlite");
  const require = createRequire(import.meta.url);
  const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve("wrangler"))("miniflare");
  const mf = new Miniflare(convertV4MiniflareOptions({ cf: false, modules: true, script: "export default {fetch(){return new Response()}}", compatibilityDate: "2026-04-01", d1Databases: ["DB"], outboundService() { throw Error("network"); } }));
  try {
    const w = await world({}, { path, collections: { event }, types: { [calendar]: [event] }, orders });
    const groups = Array.from({ length: 50 }, (_, i) => `did:plc:${"t".repeat(22)}${String.fromCharCode(97+Math.floor(i/26),97+i%26)}`);
    for (const group of groups) {
      const members = spaceOf(group, "org.atgrp.members"), space = spaceOf(group, calendar);
      await w.store.pin(group, HOST, true);
      await w.publish(members, ["member"]);
      await w.publish(space, ["member"]);
      await w.member(BOB, ["member"], group);
      await w.put(members, group, LABEL, "account", { uri: CAROL, val: "!takedown" });
      await w.put(space, group, LABEL, "record", { uri: `${space}/${ALICE}/${event}/1`, val: "!takedown" });
      expect((await w.visit(BOB, space)).read).toBe(true);
    }
    await w.settled();
    const d1: D1Database = await mf.getD1Database("DB");
    const db = new DatabaseSync(path);
    try { await copy({ db }, d1); } finally { db.close(); }
    // Synthetic projection cardinality. Reverse order is adversarial for an IN + top-N scan.
    const from = Date.parse("2027-01-01T00:00:00Z") * 1000;
    await d1.batch(groups.map((group,i) => {
      const space = spaceOf(group, calendar);
      return d1.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<200)
        INSERT INTO isolated_records_event(scope_key,uri,did,rkey,cid,record,time_us,indexed_at,instant_us)
        SELECT ?, ? || n, ?, n, 'test-cid-' || n, json_object('$type',?,'name',? || n,'startsAt',strftime('%Y-%m-%dT%H:%M:%SZ',?+n,'unixepoch')), n, 0, (?+n)*1000000 FROM seq`)
        .bind(`${space}\x001`, `${space}/${ALICE}/${event}/`, ALICE, event, `${i}:`, from/1e6+(50-i)*200, from/1e6+(50-i)*200);
    }));
    const meter = metered(d1);
    const index = w.on(meter.db).groups;
    w.calls.length = 0;
    const read = (size: number, did = BOB) => upcoming(index, { did, session: "session", allows: () => true }, groups.slice(0,size), from);
    await read(1);
    for (const size of [1,10,50]) {
      for (let sample=0; sample<3; sample++) {
        const start = performance.now();
        const { result, ...cost } = await meter.measure(() => read(size));
        const ms = performance.now()-start;
        expect(result.records.map(r => (r.value as {name:string}).name)).toEqual(Array.from({length:10}, (_,i) => `${size-1}:${i+2}`));
        expect(result.cursor).toBeTruthy();
        expect(result.partial).toBe(false);
        expect(cost.rowsWritten).toBe(0);
        process.stdout.write(`calendar ${JSON.stringify({size,sample,...cost,ms})}\n`);
      }
    }
    const missing = await meter.measure(() => read(50, CAROL));
    expect(missing.result.records).toEqual([]);
    process.stdout.write(`no grants ${JSON.stringify(missing)}\n`);
    await d1.prepare("UPDATE spaces_repo_state SET incomplete=1 WHERE space_uri=?").bind(spaceOf(groups[49],calendar)).run();
    const {result,...cost} = await meter.measure(() => read(50));
    expect(result.partial).toBe(true);
    expect(result.records[0].value).toMatchObject({name:"48:2"});
    process.stdout.write(`one unavailable ${JSON.stringify(cost)}\n`);
    expect(w.calls).toEqual([]);
  } finally {
    await mf.dispose();
    vi.useRealTimers();
    rmSync(dir, {recursive:true,force:true});
  }
}, 120000);

it.skipIf(process.env.NO_WORKERD)(
  "reads Posts in four calls and a review in five on D1, whatever the roster's size",
  async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await setup({ ownTypes: [types[1]] });
    const require = createRequire(import.meta.url);
    const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve("wrangler"))("miniflare");
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        modules: true,
        script: "export default {fetch(){return new Response()}}",
        compatibilityDate: "2026-04-01",
        d1Databases: ["DB"],
        outboundService: () => {
          throw Error("network");
        },
      }),
    );
    try {
      const d1: D1Database = await mf.getD1Database("DB");
      await f.w.settled();
      await copy(f, d1);
      // The versions table is not copied: nothing read here uses it.
      const counted = metered(d1);
      // Whatever an earlier read left running behind its answer is done
      // before the next one is counted.
      const meter = {
        ...counted,
        measure: async <T>(work: () => Promise<T>) => {
          await f.w.settled();
          const cost = await counted.measure(work);
          await f.w.settled();
          return cost;
        },
      };
      const { groups, spaces } = f.w.on(meter.db);
      const posts: GroupReadInput = {
        userDid: ALICE,
        group: GROUP,
        space: POSTS,
        takedowns: true,
        lists: [
          { collection: collections.gardenPost, limit: 100 },
          { collection: collections.like, limit: 100 },
        ],
        // As Garden: an actual member whose roles the stored policy names.
        gate: (view) => view.standing.fresh && view.standing.member,
      };
      const review = (lists: GroupReadInput["lists"]): GroupReadInput => ({
        userDid: ALICE,
        group: GROUP,
        space: INBOX,
        lists,
        // As Mod: certified for this activation, healthy, credential live.
        also: (db) => [
          db
            .prepare("SELECT epoch, digest, generation FROM mod_inbox_verified WHERE space = ?")
            .bind(INBOX),
        ],
        gate: (view) => {
          const [certified] = view.also[0] as { epoch: string; digest: string; generation: number }[];
          return (
            certified?.epoch === f.gate.epoch &&
            certified.digest === f.gate.digest &&
            certified.generation === view.target.generation &&
            view.target.authorityWriter &&
            !view.target.failing &&
            (view.target.credentialExpiresAt ?? 0) > view.now &&
            view.standing.roles.includes("admin")
          );
        },
      });
      const panel = review(
        [collections.report, collections.appeal, collections.event].map((collection) => ({
          collection,
          did: GROUP,
          pages: 30,
        })),
      );
      // What the readers in use today cost for the same two pages.
      const legacyPosts = async () => {
        const opened = await groups.open({ userDid: ALICE, space: MEMBERS });
        const standing = await groups.standing({ userDid: ALICE, group: GROUP });
        const target = await groups.open({ userDid: ALICE, space: POSTS, policy: true });
        const labels = (reader: Parameters<Parameters<typeof spaces.readSpace>[1]>[0]) =>
          reader.listRecords({ collection: LABEL, did: GROUP, limit: 200 });
        await spaces.readSpace({ userDid: ALICE, space: MEMBERS }, labels);
        const found = await spaces.readSpace({ userDid: ALICE, space: POSTS }, async (reader) => {
          await labels(reader);
          return Promise.all(
            [collections.gardenPost, collections.like].map((collection) =>
              reader.listRecords<{ uri: string }>({ collection, limit: 100 }),
            ),
          );
        });
        expect(opened.read && standing?.fresh && target.read).toBe(true);
        return found.map((page) => page.records.map((row) => row.uri));
      };
      const legacyReview = async () => {
        await groups.open({ userDid: ALICE, space: MEMBERS });
        await Promise.all([
          groups.standing({ userDid: ALICE, group: GROUP }),
          groups.roles({ userDid: ALICE, group: GROUP }),
        ]);
        await spaces.getSpaceState({ userDid: GROUP, space: INBOX });
        await groups.open({ userDid: GROUP, space: INBOX });
        return spaces.readSpace({ userDid: GROUP, space: INBOX }, (reader) =>
          Promise.all(
            [collections.report, collections.appeal, collections.event].map(async (collection) =>
              (await reader.listRecords<{ uri: string }>({ collection, did: GROUP, limit: 200 })).records.map(
                (row) => row.uri,
              ),
            ),
          ),
        );
      };
      const uris = (found: GroupRead) => {
        if (!found.read) throw Error(`not read: ${found.reason}`);
        return found.lists.map((list) => list.records.map((row) => row.uri));
      };
      // A new isolate's own setup, once: the Spaces catalog read and the
      // Groups schema batch. Not part of a warm read.
      const cold = await meter.measure(() => groups.read(posts));
      expect(cold.result.read).toBe(true);
      // The visit that is due on a first read is written down behind the
      // answer, as `open` does it; within the next minute none is.
      await groups.read(panel);
      await f.w.settled();
      const table = [];
      for (const size of [10, 10_000]) {
        const reset = "DELETE FROM isolated_records_groupMembership WHERE rkey LIKE 'did:example:%'";
        await d1.prepare(reset).run();
        await d1.prepare(grow).bind(size - 3, ALICE, `${MEMBERS}\x001`).run();
        expect(await d1.prepare("SELECT count(*) n FROM isolated_records_groupMembership").first("n")).toBe(size);

        const read = await meter.measure(() => groups.read(posts));
        expect(read).toMatchObject({ calls: 4, batches: 4, statements: 20, rowsWritten: 0 });
        expect(read.result).toMatchObject({ read: true, retried: false, cost: { calls: 4, statements: 20 } });
        const old = await meter.measure(legacyPosts);
        expect(uris(read.result)).toEqual(old.result);

        const view = await meter.measure(() => groups.read(review([])));
        const history = await meter.measure(() => groups.read(panel));
        expect(view).toMatchObject({ calls: 2, batches: 2, statements: 14, rowsWritten: 0 });
        expect(history).toMatchObject({ calls: 3, batches: 3, statements: 19, rowsWritten: 0 });
        const oldReview = await meter.measure(legacyReview);
        expect(uris(history.result)).toEqual(oldReview.result);
        expect(uris(history.result).map((list) => list.length)).toEqual([1, 0, 1]);

        // Someone the stored facts do not prove: decided in the first call.
        const outsider = await meter.measure(() => groups.read({ ...posts, userDid: BOB, space: INBOX, lists: [] }));
        expect(outsider).toMatchObject({ calls: 1, result: { read: false, reason: "closed" } });

        const row = (name: string, cost: Cost) => ({
          members: size,
          read: name,
          calls: cost.calls,
          statements: cost.statements,
          rowsRead: cost.rowsRead,
        });
        table.push(
          row("Posts, bounded", read),
          row("Posts, readers in use", old),
          row("Review view + panel, bounded", {
            ...view,
            calls: view.calls + history.calls,
            statements: view.statements + history.statements,
            rowsRead: view.rowsRead + history.rowsRead,
          }),
          row("Review, readers in use", oldReview),
          row("Not provable", outsider),
        );
        // Index work does not grow with the roster.
        expect(read.rowsRead).toBeLessThan(150);
        expect(view.rowsRead + history.rowsRead).toBeLessThan(250);
      }
      expect(table.slice(0, 5).map(({ calls, statements, rowsRead }) => [calls, statements, rowsRead])).toEqual(
        table.slice(5).map(({ calls, statements, rowsRead }) => [calls, statements, rowsRead]),
      );

      // 401 reports of one time: three pages of 200, each an exact seek.
      await d1.prepare(history).bind(400, `${INBOX}\x001`).run();
      const paged = await meter.measure(() => groups.read(panel));
      expect(uris(paged.result).map((list) => list.length)).toEqual([401, 0, 1]);
      const oracle = await d1
        .prepare("SELECT uri FROM isolated_records_report WHERE scope_key = ? ORDER BY time_us DESC, uri ASC")
        .bind(`${INBOX}\x001`)
        .all<{ uri: string }>();
      expect(uris(paged.result)[0]).toEqual(oracle.results.map((row) => row.uri));
      expect(paged).toMatchObject({ calls: 5, statements: 25, rowsWritten: 0 });
      table.push({ members: 10_000, read: "Review panel, 401 reports of one time", calls: paged.calls, statements: paged.statements, rowsRead: paged.rowsRead });
      // What the pages returned, about twice over, and no more.
      expect(paged.rowsRead).toBeLessThan(1400);
      // 10,000 more of that same time: a later page costs what an early one did.
      await d1.prepare("DELETE FROM isolated_records_report WHERE rkey <> 'r1'").run();
      await d1.prepare(history).bind(10_000, `${INBOX}\x001`).run();
      const pages = [];
      let after: { timeUs: number; uri: string } | undefined;
      for (let page = 0; page < 4; page++) {
        const one = await meter.measure(() =>
          groups.read(review([{ collection: collections.report, did: GROUP, limit: 200, after }])),
        );
        if (!one.result.read) throw Error("closed");
        expect(one.result.lists[0].records).toHaveLength(200);
        after = one.result.lists[0].after;
        pages.push(one.rowsRead);
      }
      table.push({ members: 10_000, read: "One page of 200 among 10,001 reports of one time (pages 1 to 4)", calls: 3, statements: 17, rowsRead: pages.join(" / ") as never });
      expect(Math.max(...pages.slice(1)) - Math.min(...pages.slice(1))).toBeLessThan(10);
      expect(Math.max(...pages)).toBeLessThan(700);

      // A writer part-way through a rewrite: closed in the first call.
      await d1.batch([
        d1
          .prepare(
            `INSERT INTO spaces_repo_state(space_uri,space_generation,repo_did,pds_url,rev,lt_hash,commit_hash,incomplete,updated_at)
             VALUES (?,1,?,'https://groups.example','',x'',x'',1,0)`,
          )
          .bind(POSTS, BOB),
      ]);
      const rewriting = await meter.measure(() => groups.read(posts));
      expect(rewriting).toMatchObject({ calls: 1, result: { read: false, reason: "closed" } });
      table.push({ members: 10_000, read: "Posts, a writer mid-rewrite", calls: 1, statements: rewriting.statements, rowsRead: rewriting.rowsRead });
      await d1.prepare("DELETE FROM spaces_repo_state WHERE incomplete = 1").run();

      // Every statement the reader ran seeks an index: none scans records.
      const reader = meter.seen.filter(({ sql, args }) => /JOIN isolated_records_|FROM spaces_watches w WHERE|groups_hosts WHERE group_did|WITH wanted/.test(sql) && args.length);
      const plans = new Set<string>();
      for (const { sql, args } of reader) {
        const plan = await d1.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all<{ detail: string }>();
        const detail = plan.results.map((step) => step.detail).join("; ");
        expect(detail).not.toMatch(/SCAN (r|w|isolated_records_|spaces_|groups_)/);
        plans.add(detail);
      }
      expect(plans.size).toBeGreaterThan(5);
      process.stdout.write(`Bounded reader on workerd D1 ${JSON.stringify({ cold: { calls: cold.calls, statements: cold.statements }, table })}\n`);
      if (process.env.WARM_PROFILE) for (const plan of plans) process.stdout.write(`Plan ${plan}\n`);
    } finally {
      await mf.dispose();
      f.close();
      vi.useRealTimers();
    }
  },
  120_000,
);
