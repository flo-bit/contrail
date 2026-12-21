// The directory's SQL on the local workerd D1 binding (Miniflare, as
// `wrangler dev --local` runs it): its own batch, its row-value paging and
// its LIKE search, without Spaces. NO_WORKERD=1 skips it.
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { directory, entryOf, type Entry } from "../src/directory.js";
import { groupsStore } from "../src/store.js";

const HOST = "https://groups.example";
const DAY = 24 * 60 * 60_000;
const didOf = (n: number) => `did:plc:${String(n).padStart(24, "d")}`;
const metaOf = (group: string) => `at:space/${group}/org.atgrp.meta/self`;
const policy = { policy: { $type: "org.atgrp.policy", publicRead: true, grants: [] } };

it.skipIf(process.env.NO_WORKERD)("lists, searches and pages on D1", async () => {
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
    // Count what the binding executes.
    let calls = 0;
    const inner = new WeakMap<object, D1PreparedStatement>();
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
      const wrapped = {
        bind: (...values: unknown[]) => wrap(statement.bind(...values)),
        all: () => (calls++, statement.all()),
        run: () => (calls++, statement.run()),
        first: () => (calls++, statement.first()),
      } as unknown as D1PreparedStatement;
      inner.set(wrapped, statement);
      return wrapped;
    };
    const counted = {
      prepare: (sql: string) => wrap(d1.prepare(sql)),
      batch: (statements: D1PreparedStatement[]) => (calls++, d1.batch(statements.map((s) => inner.get(s)!))),
    };
    const db = counted as never;
    await groupsStore(db).ready();
    const dir = directory(db, { hosts: [HOST], maxAgeMs: DAY });
    const now = Date.now();
    const entries: Entry[] = [];
    for (let n = 0; n < 150; n++) {
      const group = didOf(n);
      await groupsStore(db).pin(group, HOST, true);
      entries.push(
        entryOf(
          group,
          metaOf(group),
          {
            about: {
              uri: `${metaOf(group)}/${group}/org.atgrp.about/self`,
              did: group,
              cid: "c",
              value: { displayName: `Group ${String(n).padStart(3, "0")}`, description: n % 3 ? "plain" : "50% off_road" },
            },
            config: undefined,
            policy: { value: policy },
            labels: [],
            cutOff: false,
          },
          now,
        ),
      );
    }
    // A public watch and the same anonymous grant epoch as at verification.
    await d1.batch([
      d1.prepare(`CREATE TABLE spaces_watches AS SELECT value AS space_uri, 1 AS generation,
        'active' AS status, 1 AS public_read FROM json_each(?)`).bind(JSON.stringify(entries.map((entry) => entry.space))),
      d1.prepare(`CREATE TABLE spaces_anonymous AS SELECT space_uri, generation, 0 AS epoch,
        'policy' AS policy_cid FROM spaces_watches`),
      d1.prepare(`CREATE TABLE spaces_direct_grants AS SELECT * FROM spaces_anonymous`),
    ]);
    await dir.list({}, now); // the table exists
    calls = 0;
    await dir.save(entries);
    expect(calls).toBe(1);

    calls = 0;
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await dir.list({ limit: 100, ...(cursor ? { cursor } : {}) }, now);
      seen.push(...page.groups.map((group) => group.did));
      cursor = page.cursor;
    } while (cursor);
    expect(calls).toBe(2);
    expect(seen).toEqual(Array.from({ length: 150 }, (_, n) => didOf(n)));
    expect((await dir.list({ groups: seen.slice(25, 125) }, now)).groups).toHaveLength(100);
    expect((await dir.pick({ limit: 1, force: true, now })).picked).toEqual([...seen].sort().slice(0, 1));

    // The application's order: every fourth group ranked, higher for later
    // ones, set in one call, also for groups with no profile here; then paged
    // by rank, highest first.
    calls = 0;
    const rankedOnes = seen.filter((_, n) => n % 4 === 0);
    await dir.ranks([
      ...rankedOnes.map((did, i) => ({ did, rank: i / 10 - 1 })),
      { did: didOf(800), rank: 1e300 },
    ]);
    await dir.ranks([{ did: didOf(800), rank: null }, { did: didOf(1), rank: null }]);
    expect(calls).toBe(2);
    calls = 0;
    const byRank: string[] = [];
    do {
      const page = await dir.list({ limit: 40, order: "rank", ...(cursor ? { cursor } : {}) }, now);
      byRank.push(...page.groups.map((group) => group.did));
      cursor = page.cursor;
    } while (cursor);
    expect(calls).toBe(4);
    expect(byRank).toEqual([...[...rankedOnes].reverse(), ...seen.filter((_, n) => n % 4 !== 0)]);
    expect((await dir.list({ groups: seen.slice(0, 13), order: "rank", query: "50%" }, now)).groups.map((g) => g.did))
      .toEqual([12, 0, 3, 6, 9].map((n) => seen[n]));
    // The most ranks one call takes: one batch on D1, 50 to a statement,
    // each at D1's limit of 100 bound parameters.
    calls = 0;
    const most = Array.from({ length: 500 }, (_, i) => ({ did: didOf(2000 + i), rank: i / 7 - 30 }));
    await dir.ranks(most);
    expect(calls).toBe(1);
    const kept = await d1.prepare("SELECT group_did, rank FROM groups_directory_rank WHERE group_did IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(most.map((item) => item.did))).all<{ group_did: string; rank: number }>();
    expect(kept.results).toHaveLength(500);
    for (const row of kept.results) expect(row.rank).toBe(most[Number(row.group_did.slice(-4)) - 2000]!.rank);
    // D1 keeps a bound double exactly, and pages on it one at a time: equal,
    // one bit apart, signed zero, the extremes.
    const exact = [0.1 + 0.2, 0.3, 0.3, 1 / 3, -0, 0, 5e-324, -5e-324, Number.MAX_VALUE, -Number.MAX_VALUE, 2 ** 53 + 2, 1e21];
    // Only these twelve ranked among the sixteen listed below; 12 to 15 not.
    await dir.ranks([...exact.map((rank, i) => ({ did: seen[i]!, rank })), { did: seen[12]!, rank: null }]);
    const stored = await d1.prepare("SELECT group_did, rank FROM groups_directory_rank WHERE group_did IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(seen.slice(0, exact.length))).all<{ group_did: string; rank: number }>();
    for (const row of stored.results) expect(Object.is(row.rank, exact[seen.indexOf(row.group_did)]! || 0)).toBe(true);
    const one: string[] = [];
    do {
      const page = await dir.list({ limit: 1, order: "rank", groups: seen.slice(0, 16), ...(cursor ? { cursor } : {}) }, now);
      one.push(...page.groups.map((group) => group.did));
      cursor = page.cursor;
    } while (cursor);
    expect(one).toEqual((await dir.list({ limit: 16, order: "rank", groups: seen.slice(0, 16) }, now)).groups.map((g) => g.did));
    expect(one.slice(0, exact.length)).toEqual(
      exact.map((rank, i) => ({ rank, i })).sort((a, b) => b.rank - a.rank || a.i - b.i).map(({ i }) => seen[i]),
    );

    // Wildcards in the search are text, and the search is one query.
    calls = 0;
    expect((await dir.list({ query: "50% off_r", limit: 100 }, now)).groups).toHaveLength(50);
    expect((await dir.list({ query: "off_r%d", limit: 100 }, now)).groups).toHaveLength(0);
    expect(calls).toBe(2);

    // Choosing among hundreds of candidates is one query; none is due.
    calls = 0;
    const candidates = Array.from({ length: 500 }, (_, n) => didOf(n));
    const picked = await dir.pick({ groups: candidates, limit: 5, force: false, now });
    expect(calls).toBe(1);
    // The missing come first.
    expect(picked.picked).toEqual([150, 151, 152, 153, 154].map(didOf));
    expect(picked.fresh).toHaveLength(150);
    expect(picked.deferred).toHaveLength(350 - 5);

    // A host this application does not ask, and one that moved, are not listed.
    await groupsStore(db).pin(didOf(0), "https://elsewhere.example", true);
    expect((await dir.list({ limit: 100 }, now)).groups[0].did).toBe(didOf(1));
    // A profile past its time is not listed.
    expect((await dir.list({ limit: 100 }, now + DAY + 1)).groups).toEqual([]);

    // A failed read costs one call, also for a group with no row yet, and the
    // group waits; its row cannot be listed.
    const away = didOf(900);
    calls = 0;
    await dir.save([], [{ group: away, space: metaOf(away) }], now);
    expect(calls).toBe(1);
    const waiting = await dir.pick({ groups: [away, didOf(1)], limit: 5, force: true, now: now + 1000 });
    expect(waiting.backedOff).toEqual([away]);
    expect(waiting.picked).toEqual([didOf(1)]);
    expect((await dir.pick({ groups: [away], limit: 5, force: true, now: now + 61 * 60_000 })).picked).toEqual([away]);
    expect((await dir.list({ limit: 100 }, now)).groups.map((group) => group.did)).not.toContain(away);

    // A change and a close each cost one call too, and make a row that cannot
    // be listed, a close only for a group with a host.
    const closing = didOf(901);
    const changed = didOf(902);
    await groupsStore(db).pin(closing, HOST, true);
    calls = 0;
    await dir.close(closing, metaOf(closing), now);
    await dir.close(didOf(903), metaOf(didOf(903)), now); // no host: no row
    await dir.stale(changed, metaOf(changed), now);
    expect(calls).toBe(3);
    const rows = await dir.pick({ groups: [closing, changed, didOf(903)], limit: 5, force: false, now: now + 1 });
    expect(rows.picked).toEqual([didOf(903), changed, closing]); // only explicit candidates can nominate them
    const listed = (await dir.list({ limit: 100 }, now)).groups.map((group) => group.did);
    expect(listed).not.toContain(closing);
    expect(listed).not.toContain(changed);

    // A withdrawn declaration can race the first sync, before any pin.
    const removed = didOf(904);
    await dir.close(removed, metaOf(removed), now, "removed");
    await groupsStore(db).pin(removed, HOST, true);
    await dir.close(removed, metaOf(removed), now + 1);
    const due = { limit: 500, force: false, now: now + DAY };
    expect((await dir.pick(due)).picked).not.toContain(removed);
    expect((await dir.pick({ ...due, groups: [removed] })).picked).toEqual([removed]);
  } finally {
    await mf.dispose();
  }
}, 120000);
