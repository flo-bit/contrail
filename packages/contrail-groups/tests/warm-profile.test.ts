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

// Newer posts by one writer, written where the old ones stand. There is one
// copy of a record, so every row here is a row a reader may be given: the
// earlier layout could hold the same number in a generation nobody served.
const newer = `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
  INSERT INTO isolated_records_gardenPost(scope_key,uri,did,rkey,cid,record,time_us,indexed_at)
  SELECT scope_key,uri||i,did,rkey||i,cid,record,time_us+i+1000,indexed_at
  FROM isolated_records_gardenPost CROSS JOIN n WHERE did=? AND scope_key=? AND rkey='one'`;
const older = "DELETE FROM isolated_records_gardenPost WHERE rkey LIKE 'one_%'";
// What a recovery too large for one transaction commits first and last (see
// beginRepoRebuildStatements and the checkpoint in contrail-spaces). The
// engine itself is run against SQLite and D1 in that package's tests.
const begin = [
  `INSERT INTO spaces_repo_state(space_uri,space_generation,repo_did,pds_url,rev,lt_hash,commit_hash,incomplete,updated_at)
   VALUES (?1,1,?2,'https://groups.example','',x'',x'',1,0)
   ON CONFLICT(space_uri,space_generation,repo_did) DO UPDATE SET rev='',incomplete=1`,
  "UPDATE spaces_watches SET rebuilds=rebuilds+1 WHERE space_uri=?1 AND ?2 IS NOT NULL",
  "UPDATE spaces_writer_clock SET token=hex(randomblob(8)) WHERE space_uri=?1 AND ?2 IS NOT NULL",
];
const finish = [
  "UPDATE spaces_repo_state SET rev='3kaaaaaaaaaab',incomplete=0 WHERE space_uri=?1 AND repo_did=?2",
  "UPDATE spaces_writer_clock SET token=hex(randomblob(8)) WHERE space_uri=?1 AND ?2 IS NOT NULL",
];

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
          `SELECT DISTINCT hex(scope_key) AS scope FROM isolated_records_groupPolicy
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
          for (const scenario of ["posts", "review", "retry", "busy", "rewriting", "paged"] as const) {
            if (scenario === "paged" && size === 10) continue;
            const exec = async (sqls: string[], ...args: (string | number)[]) => {
              if (local) await db.batch(sqls.map((sql) => db.prepare(sql).bind(...args)));
              else for (const sql of sqls) f.db.prepare(sql).run(...args);
            };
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
              const refused = scenario === "busy" || scenario === "rewriting";
              const answer = await release(batch, f.gate, review ? "mod" : "posts").catch((error) => {
                if (!refused || error.message !== "Unavailable") throw error;
                return null;
              });
              const ms = performance.now() - t;
              expect(!answer).toBe(refused);
              if (answer)
                expect(answer.records[0]).toHaveLength(review ? (scenario === "paged" ? 401 : 1) : 2);
              // An unfinished rewrite is decided by the header: one call, no record read.
              expect(calls).toBe(
                scenario === "rewriting"
                  ? 1
                  : scenario === "paged"
                    ? 7
                    : review
                      ? 5
                      : ["retry", "busy"].includes(scenario)
                        ? 8
                        : 4,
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
            if (scenario === "rewriting") {
              // The marker, then as many new rows as the scale: the worker
              // died before its checkpoint.
              await exec(begin, POSTS, BOB);
              await exec([newer], size, BOB, postKey);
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
            if (local && scenario !== "paged") expect(samples[2].read).toBeLessThan(500);
            if (scenario === "rewriting") {
              if (local) expect(samples[2].read).toBeLessThan(40);
              await exec([older]);
              await exec(finish, POSTS, BOB);
            }
          }
        }
        // The same request against 0 to 10,000 newer posts, all committed in
        // place. Work follows what is returned, not what is stored, and what
        // is returned is exactly the newest rows there are: none skipped.
        const scale = [];
        for (const count of [0, 100, 1000, 10000]) {
          await db.prepare(older).run();
          if (count) await db.prepare(newer).bind(count, BOB, postKey).run();
          let postVisits = 0;
          let postRows = 0;
          let calls = 0;
          const result = await release(
            async (qs) => {
              calls++;
              const results = await db.batch(qs.map((q) => db.prepare(q.sql).bind(...q.args)));
              qs.forEach((q, i) => {
                if (!q.sql.includes("isolated_records_gardenPost")) return;
                postVisits += results[i].meta.rows_read;
                postRows += results[i].results.length;
              });
              return results.map((r) => r.results);
            },
            f.gate,
            "posts",
          );
          const stored = await db
            .prepare("SELECT count(*) n FROM isolated_records_gardenPost WHERE scope_key=?")
            .bind(postKey)
            .first<number>("n");
          expect(stored).toBe(count + 2);
          const returned = result.records[0].length;
          // The plan's own window: five pages of 100 while one author dominates.
          expect(returned).toBe(Math.min(count + 2, 500));
          const newest = await db
            .prepare(
              "SELECT uri FROM isolated_records_gardenPost WHERE scope_key=? ORDER BY time_us DESC,uri ASC LIMIT ?",
            )
            .bind(postKey, returned)
            .all<{ uri: string }>();
          expect(result.records[0].map((r) => r.uri)).toEqual(newest.results.map((r) => r.uri));
          expect(postVisits).toBeLessThanOrEqual(2 * postRows + 10);
          scale.push({ members: size, newer: count, stored, returned, calls, postRows, postVisits });
        }
        await db.prepare(older).run();
        process.stdout.write(`In-place scan ${JSON.stringify(scale)}\n`);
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
    } finally {
      await mf.dispose();
      f.close();
      vi.useRealTimers();
    }
  },
  120000,
);
