// Opt in: WARM_PROFILE=1 pnpm exec vitest run tests/warm-profile.test.ts --reporter=verbose --disableConsoleIntercept
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { ALICE, MEMBERS, BOB } from "./support/runtime.js";
import { grow, history, setup, type Fixture } from "./support/warm-fixture.js";
import { POSTS, INBOX, release, type Batch, type Query } from "./support/warm-plan.js";

// Only copy the disposable fixture, never a developer database. Keep binary
// scope keys intact: node:sqlite string output truncates at embedded NUL.
async function copy(f: Fixture, db: D1Database) {
  const schema = f.db
    .prepare(
      `SELECT name,type,sql FROM sqlite_schema WHERE sql IS NOT NULL
    AND type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%fts%'
    ORDER BY type DESC`,
    )
    .all();
  for (const { sql } of schema) await db.prepare(String(sql)).run();
  for (const { name, type } of schema) {
    if (type !== "table" || name === "isolated_record_versions") continue;
    const table = String(name);
    const columns = f.db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => String(row.name));
    const fields = columns.map((c) => (c === "scope_key" ? "CAST(scope_key AS BLOB) AS scope_key" : c));
    const rows = f.db.prepare(`SELECT ${fields} FROM ${table}`).all();
    for (const row of rows) {
      const args = columns.map((c) =>
        c === "scope_key" ? Buffer.from(row[c] as Uint8Array).toString() : row[c],
      );
      await db
        .prepare(`INSERT INTO ${table} VALUES (${columns.map(() => "?")})`)
        .bind(...args)
        .run();
    }
  }
}

// An adversarial backlog of staged or retired records. These must not be
// visible, but can still dominate the cost of a correctly indexed query.
const backlog = `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
  INSERT INTO isolated_records_gardenPost(scope_key,partition_key,partition_generation,uri,did,rkey,cid,record,time_us,indexed_at)
  SELECT scope_key,partition_key,2,uri||i,did,rkey||i,cid,record,time_us+i+1000,indexed_at
  FROM isolated_records_gardenPost CROSS JOIN n WHERE did=? AND scope_key=? AND rkey='one'`;

// Control: cap physical candidates instead. Never mistake an exhausted
// budget with no matches for a complete empty page.
const capped = `WITH candidate AS MATERIALIZED (
    SELECT scope_key,partition_key,partition_generation FROM isolated_records_gardenPost
    WHERE scope_key=? ORDER BY time_us DESC,uri ASC LIMIT 201
  ) SELECT count(*) examined,count(v.partition_key) visible FROM candidate r
    LEFT JOIN isolated_projection_partitions v ON v.scope_key=r.scope_key
    AND v.partition_key=r.partition_key AND v.visible_generation=r.partition_generation`;

it.skipIf(!process.env.WARM_PROFILE)(
  "profiles SQLite snapshots and the local workerd D1 binding",
  async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await setup();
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
      const db: D1Database = await mf.getD1Database("DB");
      await copy(f, db);
      const logged = new Set<string>();
      const logPlan = (q: Query) => {
        if (logged.has(q.sql)) return;
        logged.add(q.sql);
        const plan = f.db
          .prepare(`EXPLAIN QUERY PLAN ${q.sql}`)
          .all(...q.args)
          .map((r) => r.detail);
        process.stdout.write(`SQLite plan ${plan.join("; ")}\n`);
        expect(plan.join(" ")).not.toMatch(/SCAN (r|p|w|isolated_records_)/);
      };
      const key = `${MEMBERS}\x001`;
      const postKey = `${POSTS}\x001`;
      const modKey = `${INBOX}\x001`;
      const scopes = await db
        .prepare(
          `SELECT hex(scope_key) AS scope FROM isolated_projection_partitions
      WHERE scope_key IN (?,?,?)`,
        )
        .bind(key, postKey, modKey)
        .all<{ scope: string }>();
      expect(new Set(scopes.results.map((r) => r.scope))).toEqual(
        new Set([key, postKey, modKey].map((k) => Buffer.from(k).toString("hex").toUpperCase())),
      );
      // D1 must give a single atomic batch, not a series of independent reads.
      const change = db.prepare("UPDATE groups_hosts SET moved=1");
      await expect(
        db.batch([change, db.prepare("INSERT INTO groups_hosts SELECT * FROM groups_hosts")]),
      ).rejects.toThrow();
      expect(await db.prepare("SELECT moved FROM groups_hosts").first("moved")).toBe(0);
      // A competing local binding write may land on either side of a read
      // batch, never between its statements. The next batch must see the write.
      for (let i = 0; i < 10; i++) {
        const select = () => db.prepare("SELECT moved FROM groups_hosts");
        const results = db.batch<{ moved: number }>([select(), select(), select(), select()]);
        const write = db
          .prepare("UPDATE groups_hosts SET moved=?")
          .bind((i + 1) % 2)
          .run();
        const [snapshot] = await Promise.all([results, write]);
        expect(new Set(snapshot.map((r) => r.results[0].moved)).size).toBe(1);
        expect(await select().first("moved")).toBe((i + 1) % 2);
      }
      for (const size of [10, 10000]) {
        const reset = "DELETE FROM isolated_records_groupMembership WHERE rkey LIKE 'did:example:%'";
        f.db.exec(reset);
        f.db.prepare(grow).run(size - 3, ALICE, key);
        await db.prepare(reset).run();
        await db
          .prepare(grow)
          .bind(size - 3, ALICE, key)
          .run();
        expect(await db.prepare("SELECT count(*) n FROM isolated_records_groupMembership").first("n")).toBe(
          size,
        );
        for (const local of [false, true]) {
          for (const scenario of ["posts", "review", "retry", "busy", "staged", "paged"] as const) {
            if ((scenario === "staged" || scenario === "paged") && size === 10) continue;
            const review = scenario === "review" || scenario === "paged";
            const run = async () => {
              let calls = 0,
                statements = 0,
                returned = 0,
                bytes = 0,
                written = 0;
              const visits: number[] = [];
              const batch: Batch = async (qs) => {
                calls++;
                statements += qs.length;
                const rows = local
                  ? await db.batch(qs.map((q) => db.prepare(q.sql).bind(...q.args))).then((results) =>
                      results.map((r) => {
                        visits.push(r.meta.rows_read);
                        written += r.meta.rows_written;
                        return r.results;
                      }),
                    )
                  : await f.read(qs);
                for (const row of rows) {
                  returned += row.length;
                  bytes += Buffer.byteLength(JSON.stringify(row));
                }
                if ((scenario === "busy" && calls % 4 === 3) || (scenario === "retry" && calls === 3)) {
                  const sql = "UPDATE spaces_writer_clock SET token=? WHERE space_uri=?";
                  const token = crypto.randomUUID();
                  if (local) await db.prepare(sql).bind(token, POSTS).run();
                  else f.db.prepare(sql).run(token, POSTS);
                }
                return rows;
              };
              const t = performance.now();
              if (review) await release(batch, f.gate, "view");
              const answer = await release(batch, f.gate, review ? "mod" : "posts").catch((error) => {
                if (scenario !== "busy" || error.message !== "Unavailable") throw error;
                return null;
              });
              const ms = performance.now() - t;
              expect(!answer).toBe(scenario === "busy");
              if (answer)
                expect(answer.records[0]).toHaveLength(review ? (scenario === "paged" ? 401 : 1) : 2);
              expect(calls).toBe(
                scenario === "paged" ? 7 : review ? 5 : ["retry", "busy"].includes(scenario) ? 8 : 4,
              );
              expect(written).toBe(0);
              return {
                calls,
                statements,
                returned,
                bytes,
                visits,
                read: local ? visits.reduce((a, b) => a + b, 0) : null,
                retries: answer?.retries ?? 1,
                denied: !answer,
                ms,
              };
            };
            if (scenario === "staged") {
              if (local) await db.prepare(backlog).bind(size, BOB, postKey).run();
              else f.db.prepare(backlog).run(size, BOB, postKey);
            }
            if (scenario === "paged") {
              if (local) await db.prepare(history).bind(400, modKey).run();
              else f.db.prepare(history).run(400, modKey);
            }
            const samples = [];
            for (let i = 0; i < 5; i++) samples.push(await run());
            samples.sort((a, b) => a.ms - b.ms);
            process.stdout.write(
              JSON.stringify({
                engine: local ? "workerd D1 via bridge" : "SQLite",
                size,
                scenario,
                ...samples[2],
              }) + "\n",
            );
            if (local && scenario !== "staged" && scenario !== "paged")
              expect(samples[2].read).toBeLessThan(500);
            if (local && scenario === "staged") {
              const control = await db.prepare(capped).bind(postKey).all();
              expect(control.results).toEqual([{ examined: 201, visible: 0 }]);
              process.stdout.write(
                `Physical cap: ${JSON.stringify(control.results)} rows read ${control.meta.rows_read}\n`,
              );
            }
          }
        }
      }
      for (const mode of ["posts", "mod"] as const)
        await release(
          (queries) => {
            queries.forEach(logPlan);
            return f.read(queries);
          },
          f.gate,
          mode,
        );
      // Recoveries publish in a separate transaction. Show how the same
      // exact two visible posts scale against different unpublished prefixes.
      const scale = [];
      for (const count of [0, 100, 1000, 10000]) {
        await db.prepare("DELETE FROM isolated_records_gardenPost WHERE partition_generation=2").run();
        if (count) await db.prepare(backlog).bind(count, BOB, postKey).run();
        let postVisits = 0;
        const result = await release(
          async (qs) => {
            const results = await db.batch(qs.map((q) => db.prepare(q.sql).bind(...q.args)));
            qs.forEach((q, i) => {
              if (q.sql.includes("isolated_records_gardenPost")) postVisits += results[i].meta.rows_read;
            });
            return results.map((r) => r.results);
          },
          f.gate,
          "posts",
        );
        expect(result.records[0]).toHaveLength(2);
        scale.push({ staged: count, postVisits });
      }
      process.stdout.write(`Staged scan ${JSON.stringify(scale)}\n`);
    } finally {
      await mf.dispose();
      f.close();
      vi.useRealTimers();
    }
  },
  120000,
);
