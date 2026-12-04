import { describe, expect, it } from "vitest";
import { initSchema, type Database, type Statement } from "../src/index";
import { getMetaValues, setMeta } from "../src/core/db/meta";
import { createTestDb, TEST_CONFIG, TEST_POSTGRES } from "./helpers";

function recording(real: Database) {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  const db: Database = {
    dialect: real.dialect,
    prepare(sql) {
      function wrap(statement: Statement, args: unknown[] = []): Statement {
        return {
          bind: (...values) => wrap(statement.bind(...values), values),
          async all<T>() { calls.push({ sql, args }); return statement.all<T>(); },
          async first<T>() { calls.push({ sql, args }); return statement.first<T>(); },
          async run() { calls.push({ sql, args }); return statement.run(); },
        };
      }
      return wrap(real.prepare(sql));
    },
    batch: (statements) => real.batch(statements),
  };
  return { db, calls };
}

describe("reading several meta keys", () => {
  it("returns the stored keys and leaves out the missing ones", async () => {
    const db = createTestDb();
    await initSchema(db, TEST_CONFIG);
    await setMeta(db, "one", "1");
    await setMeta(db, "two", "2");
    await setMeta(db, "empty", "");
    const values = await getMetaValues(db, ["two", "absent", "one", "empty"]);
    expect([...values].sort()).toEqual([["empty", ""], ["one", "1"], ["two", "2"]]);
    // More keys than D1 allows terms in a compound SELECT (five).
    const many = await getMetaValues(db, ["a", "b", "c", "one", "d", "e", "f", "two"]);
    expect([...many].sort()).toEqual([["one", "1"], ["two", "2"]]);
    expect(await getMetaValues(db, [])).toEqual(new Map());
  });

  it("resolves to nothing rather than throwing before the table exists", async () => {
    expect(await getMetaValues(createTestDb(), ["schema_fingerprint"])).toEqual(new Map());
  });

  // The table grows by a row per cached profile miss while the planner's
  // statistics still describe the handful of rows it started with.
  it.skipIf(TEST_POSTGRES)("looks each key up on a warm init, however large the table has grown", async () => {
    const db = createTestDb();
    await initSchema(db, TEST_CONFIG);
    await db.prepare("ANALYZE").run();
    await db.batch(Array.from({ length: 600 }, (_, i) =>
      db.prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, '1')")
        .bind(`profile-miss:at://did:plc:${i}/app.bsky.actor.profile/self`)));

    const warm = recording(db);
    await initSchema(warm.db, TEST_CONFIG);
    expect(warm.calls).toHaveLength(1);
    const { sql, args } = warm.calls[0]!;
    expect(args.length).toBeGreaterThan(4);
    const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all<{ detail: string }>();
    const details = plan.results.map((row) => row.detail);
    expect(details.some((detail) => /^SCAN _contrail_meta/.test(detail))).toBe(false);
    expect(details.filter((detail) => /^SEARCH _contrail_meta USING .*\(key=\?\)/.test(detail)))
      .toHaveLength(args.length);

    // The statement it replaces, for the record: a scan of every row.
    const before = await db
      .prepare(`EXPLAIN QUERY PLAN SELECT key, value FROM _contrail_meta WHERE key IN (${args.map(() => "?").join(", ")})`)
      .bind(...args).all<{ detail: string }>();
    expect(before.results.map((row) => row.detail)).toEqual(["SCAN _contrail_meta"]);
  });
});
