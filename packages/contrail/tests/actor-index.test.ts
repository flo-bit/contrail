import { describe, expect, it } from "vitest";
import {
  ingestRecords,
  initSchema,
  postgresDialect,
  queryRecords,
  resolveConfig,
  sqliteDialect,
  validateConfig,
  type ContrailConfig,
  type Database,
  type Statement,
} from "../src/index";
import { actorIndexName, buildDynamicIndexes } from "../src/core/db/schema";
import { getMeta } from "../src/core/db/meta";
import { createTestDb, makeEvent, TEST_POSTGRES } from "./helpers";

const NSID = "com.example.event";
const BIG = "did:plc:importer";

function config(actorIndex: boolean): ContrailConfig {
  return {
    namespace: "com.example",
    profiles: [],
    collections: {
      event: {
        collection: NSID,
        queryable: {
          mode: {},
          startsAt: actorIndex ? { type: "range", actorIndex: true } : { type: "range" },
        },
      },
    },
  };
}
const PLAIN = resolveConfig(config(false));
const INDEXED = resolveConfig(config(true));

/** Records the statements a query runs, so their plans can be read back. */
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

async function seed(db: Database, resolved = PLAIN) {
  await ingestRecords(db, Array.from({ length: 90 }, (_, i) => {
    const did = i % 3 ? BIG : `did:plc:other${i % 5}`;
    return makeEvent({
      did, collection: NSID, rkey: `e${String(i).padStart(3, "0")}`,
      uri: `at://${did}/${NSID}/e${String(i).padStart(3, "0")}`,
      cid: `cid-${i}`, time_us: 1_000_000 + i, indexed_at: 1_000_000,
      // Pairs share a start, so the tiebreak within one start is exercised.
      record: { mode: "online", startsAt: `2026-12-${String(1 + (i >> 2)).padStart(2, "0")}T19:00:00Z` },
    });
  }), resolved);
}

const FROM = { collection: "event", did: BIG, limit: 20, rangeFilters: { startsAt: { min: "2026-12-05T00:00:00Z" } }, sort: { recordField: "startsAt", direction: "asc" as const } };
const UNTIL = { collection: "event", did: BIG, limit: 20, rangeFilters: { startsAt: { max: "2026-12-15T00:00:00Z" } }, sort: { recordField: "startsAt", direction: "desc" as const } };

async function walk(db: Database, resolved: typeof PLAIN, options: typeof FROM | typeof UNTIL) {
  const uris: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await queryRecords(db, resolved, { ...options, cursor });
    uris.push(...page.records.map((record) => record.uri));
    cursor = page.cursor;
  } while (cursor);
  return uris;
}

async function plans(db: Database, resolved: typeof PLAIN, options: typeof FROM | typeof UNTIL) {
  const recorded = recording(db);
  await queryRecords(recorded.db, resolved, options);
  const { sql, args } = recorded.calls.find((call) => /FROM records_event r/.test(call.sql))!;
  const rows = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all<{ detail: string }>();
  return rows.results.map((row) => row.detail);
}

describe("per-actor queryable index", () => {
  it("is declared per field and built as (did, field, time_us DESC, uri ASC) in both dialects", () => {
    for (const dialect of [sqliteDialect, postgresDialect]) {
      const expression = dialect.indexExpression(dialect.jsonExtract("record", "startsAt"));
      const statement = `CREATE INDEX IF NOT EXISTS idx_event_did_startsAt ON records_event(did, ${expression}, time_us DESC, uri ASC)`;
      expect(buildDynamicIndexes(INDEXED, dialect)).toContain(statement);
      // The field keeps its own index; nothing changes for a config without the option.
      expect(buildDynamicIndexes(INDEXED, dialect)).toContain(`CREATE INDEX IF NOT EXISTS idx_event_startsAt ON records_event(${expression})`);
      expect(buildDynamicIndexes(PLAIN, dialect).join("\n")).not.toContain("idx_event_did_");
      expect(buildDynamicIndexes(INDEXED, dialect).filter((sql) => !sql.includes("idx_event_did_startsAt")))
        .toEqual(buildDynamicIndexes(PLAIN, dialect));
    }
    expect(actorIndexName("event", "nested.kind")).toBe("idx_event_did_nested_kind");
  });

  it("refuses a field whose own index would take the per-actor index's name", () => {
    const clash = config(true);
    clash.collections.event!.queryable!["did_startsAt"] = {};
    expect(() => validateConfig(clash)).toThrow(/actorIndex.*idx_event_did_startsAt/);
    const fine = config(false);
    fine.collections.event!.queryable!["did_startsAt"] = {};
    expect(() => validateConfig(fine)).not.toThrow();
  });

  it("is built on an existing database by the next init, without touching its records", async () => {
    const db = createTestDb();
    await initSchema(db, PLAIN);
    await seed(db);
    const before = (await db.prepare("SELECT * FROM records_event ORDER BY uri").all()).results;
    const fingerprint = await getMeta(db, "schema_fingerprint");
    const expected = { from: await walk(db, PLAIN, FROM), until: await walk(db, PLAIN, UNTIL) };
    expect(expected.from.length).toBeGreaterThan(20);
    expect(expected.until.length).toBeGreaterThan(20);

    const recorded = recording(db);
    await initSchema(recorded.db, INDEXED);
    const ddl = recorded.calls.map((call) => call.sql).join("\n");
    expect(ddl).toContain("CREATE INDEX IF NOT EXISTS idx_event_did_startsAt");
    expect(ddl).not.toMatch(/UPDATE records_|INSERT INTO records_|DELETE FROM records_|ALTER TABLE/i);
    expect(await getMeta(db, "schema_fingerprint")).not.toBe(fingerprint);
    expect((await db.prepare("SELECT * FROM records_event ORDER BY uri").all()).results).toEqual(before);

    const names = await db.prepare(TEST_POSTGRES
      ? "SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public'"
      : "SELECT name FROM sqlite_master WHERE type = 'index'").all<{ name: string }>();
    // PostgreSQL folds unquoted names to lower case.
    expect(names.results.map((row) => row.name.toLowerCase())).toContain("idx_event_did_startsat");

    // Same pages, in the same order, through every cursor.
    expect(await walk(db, INDEXED, FROM)).toEqual(expected.from);
    expect(await walk(db, INDEXED, UNTIL)).toEqual(expected.until);

    // A warm init does nothing more.
    const warm = recording(db);
    await initSchema(warm.db, INDEXED);
    expect(warm.calls).toHaveLength(1);
  });

  it.skipIf(TEST_POSTGRES)("lets SQLite read one actor's page in order instead of sorting all their records", async () => {
    const db = createTestDb();
    await initSchema(db, PLAIN);
    await seed(db);
    for (const options of [FROM, UNTIL]) {
      expect(await plans(db, PLAIN, options)).toContain("USE TEMP B-TREE FOR ORDER BY");
    }
    await initSchema(db, INDEXED);

    const from = await plans(db, INDEXED, FROM);
    expect(from.some((detail) => /SEARCH r USING INDEX idx_event_did_startsAt \(did=\? AND <expr>>\?\)/.test(detail))).toBe(true);
    expect(from.some((detail) => /TEMP B-TREE/.test(detail))).toBe(false);

    // Walked backwards, records that tie on the field come out in the wrong
    // order among themselves; only those are sorted, never the whole actor.
    const until = await plans(db, INDEXED, UNTIL);
    expect(until.some((detail) => /SEARCH r USING INDEX idx_event_did_startsAt \(did=\? AND <expr><\?\)/.test(detail))).toBe(true);
    expect(until).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    expect(until.filter((detail) => /TEMP B-TREE/.test(detail)))
      .toEqual([expect.stringMatching(/^USE TEMP B-TREE FOR (RIGHT PART|LAST 2 TERMS) OF ORDER BY$/)]);
  });
});
