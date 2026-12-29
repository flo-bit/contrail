import { describe, it, expect, vi } from "vitest";
import { createSqliteDatabase } from "../src/adapters/sqlite";
import {
  backfillPending,
  initSchema,
  ingestRecords,
  retryPendingBackfills,
  queryRecords,
  saveCursor,
  getLastCursor,
} from "../src/index";
import { getMeta, setMeta } from "../src/core/db/meta";
import { FTS_FINGERPRINTS_KEY, LEGACY_MIGRATIONS_KEY } from "../src/core/db/schema";
import { resolveConfig } from "../src/index";
import type { Database, Statement } from "../src/index";
import { createTestDb, makeEvent } from "./helpers";

// initSchema replays ~40 DDL statements serially on every call; on recycled
// Workers isolates that's hundreds of ms of cold-start round-trips. The
// fingerprint gate must skip all of it after a single read when the schema is
// unchanged, and re-apply when it changes.

function recordingDb(real: Database, metaRead?: () => Promise<unknown>) {
  const prepares: string[] = [];
  const db: Database = {
    prepare(sql: string): Statement {
      prepares.push(sql);
      const stmt = real.prepare(sql);
      if (metaRead && sql.startsWith("SELECT (SELECT value FROM _contrail_meta")) {
        return {
          ...stmt,
          bind(...args) {
            const bound = stmt.bind(...args);
            vi.spyOn(bound, "first").mockImplementationOnce(metaRead);
            return bound;
          },
        };
      }
      return stmt;
    },
    batch(stmts: Statement[]): Promise<any[]> {
      return real.batch(stmts);
    },
    dialect: real.dialect,
  };
  return { db, prepares };
}

const CONFIG = resolveConfig({
  namespace: "com.example",
  collections: {
    event: {
      collection: "community.lexicon.calendar.event",
      queryable: { name: {} },
    },
  },
});

const SEARCH_CONFIG = resolveConfig({
  namespace: "com.example",
  profiles: [],
  collections: {
    event: { collection: "community.lexicon.calendar.event", searchable: ["name"] },
  },
});

describe("schema fingerprint gate", () => {
  it.each([
    ["overload", new Error("D1_ERROR: database is overloaded")],
    ["other table", new Error("D1_ERROR: no such table: _contrail_meta_old: SQLITE_ERROR")],
    ["other relation", Object.assign(new Error('relation "other" does not exist'), { code: "42P01" })],
    ["missing row", null],
    ["partial row", { v0: null }],
    ["invalid field", { v0: 42, v1: null, v2: null, v3: null, v4: null, v5: null, v6: null }],
  ] as const)("stops before any writes on a schema read failure: %s", async (_, fault) => {
    const real = createTestDb();
    await initSchema(real, SEARCH_CONFIG);
    await ingestRecords(real, [makeEvent({ record: { name: "Meetup" } })], SEARCH_CONFIG);

    const failed = recordingDb(real, async () => {
      if (fault instanceof Error) throw fault;
      return fault;
    });
    const batch = vi.spyOn(failed.db, "batch");
    const init = initSchema(failed.db, SEARCH_CONFIG);
    if (fault instanceof Error) await expect(init).rejects.toBe(fault);
    else await expect(init).rejects.toThrow(/invalid.*metadata/i);
    expect(failed.prepares).toEqual([expect.stringMatching(/^SELECT .*_contrail_meta/)]);
    expect(batch).not.toHaveBeenCalled();

    const retry = recordingDb(real);
    await initSchema(retry.db, SEARCH_CONFIG);
    expect(retry.prepares).toEqual(failed.prepares);
    const result = await queryRecords(real, SEARCH_CONFIG, { collection: "event", search: "Meetup" });
    expect(result.records).toHaveLength(1);
  });

  it("bootstraps on D1's missing metadata table error", async () => {
    const real = createSqliteDatabase(":memory:");
    const read = vi.fn(async () => {
      throw new Error("D1_ERROR: no such table: _contrail_meta: SQLITE_ERROR");
    });
    const { db } = recordingDb(real, read);
    delete db.dialect; // D1 uses the default dialect.
    await initSchema(db, CONFIG);
    expect(read).toHaveBeenCalledOnce();
    expect(await getMeta(real, "schema_fingerprint")).toBeTruthy();
  });

  it("bootstraps with all keys absent and repairs a missing FTS map on schema upgrade", async () => {
    const real = createSqliteDatabase(":memory:");
    await real.prepare("CREATE TABLE _contrail_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
    await initSchema(real, SEARCH_CONFIG);
    await ingestRecords(real, [makeEvent()], SEARCH_CONFIG);
    await real.prepare("DROP TABLE fts_event_rows").run();
    await setMeta(real, "schema_fingerprint", "old");

    const repair = recordingDb(real);
    await initSchema(repair.db, SEARCH_CONFIG);
    expect(repair.prepares.filter((sql) => sql === "DELETE FROM fts_event")).toHaveLength(1);
    const result = await queryRecords(real, SEARCH_CONFIG, { collection: "event", search: "Test" });
    expect(result.records).toHaveLength(1);
  });

  it("leaves interrupted bulk FTS repair to the next dirty retry", async () => {
    const real = createSqliteDatabase(":memory:");
    await initSchema(real, SEARCH_CONFIG);
    await ingestRecords(real, [makeEvent()], SEARCH_CONFIG);
    const dirty = "backfill_derived_projections_dirty";
    await real.prepare(`CREATE TRIGGER interrupt BEFORE UPDATE ON _contrail_meta
      WHEN NEW.key = '${dirty}' AND NEW.value = '0'
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`).run();
    await expect(backfillPending(real, SEARCH_CONFIG)).rejects.toThrow(/interrupted/);
    await real.prepare("DROP TRIGGER interrupt").run();
    expect(await getMeta(real, dirty)).toBe("1");

    const warm = recordingDb(real);
    await initSchema(warm.db, SEARCH_CONFIG);
    expect(warm.prepares).toHaveLength(1);
    const retry = recordingDb(real);
    await retryPendingBackfills(retry.db, SEARCH_CONFIG);
    expect(retry.prepares).toContain("DELETE FROM fts_event");
    expect(await getMeta(real, dirty)).toBe("0");
    const clean = recordingDb(real);
    await retryPendingBackfills(clean.db, SEARCH_CONFIG);
    expect(clean.prepares).not.toContain("DELETE FROM fts_event");
  });

  it("applies the full DDL on first init, then skips a matching second init", async () => {
    const real = createSqliteDatabase(":memory:");

    const first = recordingDb(real);
    await initSchema(first.db, CONFIG);
    expect(first.prepares.length).toBeGreaterThan(10); // full apply

    const fp = await getMeta(real, "schema_fingerprint");
    expect(fp).toBeTruthy();

    const second = recordingDb(real);
    await initSchema(second.db, CONFIG);
    // Steady state: a single read, zero DDL.
    expect(second.prepares).toHaveLength(1);
    expect(second.prepares[0]).toMatch(/_contrail_meta/);
    expect(await getMeta(real, "schema_fingerprint")).toBe(fp); // unchanged
  });

  it("adds the pending-backfill index to a current database without rebuilding it", async () => {
    const real = createSqliteDatabase(":memory:");
    await initSchema(real, CONFIG);
    const current = (await getMeta(real, "schema_fingerprint"))!;
    const previous = current.replace(/:backfills-pending-v1:actor-work-v2$/, "");
    expect(previous).not.toBe(current);
    await real.prepare("DROP INDEX idx_backfills_pending").run();
    await setMeta(real, "schema_fingerprint", previous);

    const upgraded = recordingDb(real);
    await initSchema(upgraded.db, CONFIG);

    expect(
      await real
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_backfills_pending'")
        .first(),
    ).toBeTruthy();
    expect(upgraded.prepares.some((sql) => /fts_event|records_event/.test(sql))).toBe(false);
    expect(await getMeta(real, "schema_fingerprint")).toBe(current);
  });

  it("re-applies when the generated schema changes (fingerprint busts)", async () => {
    const real = createSqliteDatabase(":memory:");
    await initSchema(real, CONFIG);
    const fp1 = await getMeta(real, "schema_fingerprint");

    // Add a collection → different generated DDL → different fingerprint.
    const CONFIG2 = resolveConfig({
      namespace: "com.example",
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          queryable: { name: {} },
        },
        note: { collection: "com.example.note" },
      },
    });

    const second = recordingDb(real);
    await initSchema(second.db, CONFIG2);
    expect(second.prepares.length).toBeGreaterThan(1); // DDL ran again
    expect(await getMeta(real, "schema_fingerprint")).not.toBe(fp1);

    // The new collection's table now exists.
    const row = await real
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='records_note'"
      )
      .first();
    expect(row).toBeTruthy();
  });

  it("does not skip on a fresh database (no fingerprint row yet)", async () => {
    const real = createSqliteDatabase(":memory:");
    const rec = recordingDb(real);
    // First-ever init: the gate read hits a missing _contrail_meta, resolves
    // null, and the full apply runs.
    await initSchema(rec.db, CONFIG);
    expect(rec.prepares.length).toBeGreaterThan(10);
    expect(await getMeta(real, "schema_fingerprint")).toBeTruthy();
    expect(await getMeta(real, LEGACY_MIGRATIONS_KEY)).toBeTruthy();
    expect(await getMeta(real, FTS_FINGERPRINTS_KEY)).toBe("{}");
  });

  it("enables compact graph storage without rebuilding existing projections", async () => {
    const db = createSqliteDatabase(":memory:");
    await initSchema(db, SEARCH_CONFIG);
    await ingestRecords(db, [makeEvent({ record: { name: "Meetup" } })], SEARCH_CONFIG);
    const fingerprint = await getMeta(db, "schema_fingerprint");
    const recording = recordingDb(db);
    delete recording.db.dialect; // D1 uses the default SQLite dialect.
    await initSchema(recording.db, resolveConfig({ ...SEARCH_CONFIG, graphs: true }));

    expect(await getMeta(db, "schema_fingerprint")).toBe(fingerprint);
    expect(await getMeta(db, "graph_tables")).toBe("v1");
    expect(recording.prepares.join("\n")).not.toMatch(/records_event|record_versions|fts_event/i);
    const ddl = (name: string) =>
      db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>();
    expect((await ddl("graph_edges"))?.sql).toMatch(/WITHOUT ROWID/i);
    expect((await ddl("graph_sync"))?.sql).not.toMatch(/WITHOUT ROWID/i);
    const result = await queryRecords(db, SEARCH_CONFIG, { collection: "event", search: "Meetup" });
    expect(result.records).toHaveLength(1);
  });

  it("rejects retired settings and leaves legacy caches and pending work inert", async () => {
    const base = { namespace: "com.example", profiles: [], collections: { event: { collection: "com.example.event" } } };
    for (const old of [{ feeds: {} }, { constellation: false }, { serviceAuth: { methods: ["getFeed"] } }]) {
      expect(() => resolveConfig({ ...base, ...old } as any)).toThrow(/syncGraph/);
    }
    const db = createSqliteDatabase(":memory:");
    const config = resolveConfig(base);
    await initSchema(db, config);
    expect(await db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'feed_%' OR name = 'records_follow'").first()).toBeNull();
    await db.prepare("CREATE TABLE feed_items (actor TEXT)").run();
    await db.prepare("INSERT INTO feed_items VALUES ('legacy')").run();
    await db.prepare("INSERT INTO _contrail_meta (key, value) VALUES ('follower-backfill:old', 'pending')").run();
    const recording = recordingDb(db);
    await initSchema(recording.db, resolveConfig({ ...base, graphs: true }));
    expect(await db.prepare("SELECT name FROM sqlite_master WHERE name = 'graph_edges'").first()).toBeTruthy();
    expect(recording.prepares.join("\n")).not.toMatch(/feed_items|follower-backfill/);
    expect(await db.prepare("SELECT actor FROM feed_items").first()).toEqual({ actor: "legacy" });
    expect(await db.prepare("SELECT value FROM _contrail_meta WHERE key = 'follower-backfill:old'").first()).toEqual({ value: "pending" });
  });

  it("does not rebuild FTS or re-run legacy migrations when dropping a follow collection on a populated DB", async () => {
    const real = createSqliteDatabase(":memory:");
    const withFollow = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          queryable: { mode: {} },
          searchable: ["name"],
        },
        rsvp: {
          collection: "community.lexicon.calendar.rsvp",
          queryable: { status: {} },
        },
        follow: { collection: "app.bsky.graph.follow", discover: false, subjectField: "subject", methods: [] },
      },
    });
    await initSchema(real, withFollow);

    await ingestRecords(
      real,
      [
        makeEvent({
          uri: "at://did:plc:alice/community.lexicon.calendar.event/e1",
          did: "did:plc:alice",
          collection: "community.lexicon.calendar.event",
          rkey: "e1",
          record: { name: "Berlin Meetup", mode: "in-person" },
          time_us: 10_000,
        }),
        makeEvent({
          uri: "at://did:plc:bob/community.lexicon.calendar.rsvp/r1",
          did: "did:plc:bob",
          collection: "community.lexicon.calendar.rsvp",
          rkey: "r1",
          record: { status: "going" },
          time_us: 11_000,
        }),
      ],
      withFollow,
    );
    await saveCursor(real, 42_000);

    // Drop `follow` completely without touching `event.searchable`.
    const withoutFollow = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          queryable: { mode: {} },
          searchable: ["name"],
        },
        rsvp: {
          collection: "community.lexicon.calendar.rsvp",
          queryable: { status: {} },
        },
      },
    });

    const upgraded = recordingDb(real);
    await initSchema(upgraded.db, withoutFollow);

    const sqlLog = upgraded.prepares.join("\n");
    expect(sqlLog).not.toMatch(/DELETE FROM fts_|INSERT INTO fts_/i);
    expect(sqlLog).not.toMatch(/UPDATE record_versions|INSERT INTO record_versions/i);
    expect(sqlLog).not.toMatch(/UPDATE labels SET cts/i);

    // Records, search, and cursor remain intact.
    expect(await getLastCursor(real)).toBe(42_000);
    const found = await queryRecords(real, withoutFollow, {
      collection: "event",
      search: "Berlin",
    });
    expect(found.records).toHaveLength(1);
    expect(found.records[0]!.uri).toBe(
      "at://did:plc:alice/community.lexicon.calendar.event/e1",
    );

    // Next cold start returns to the 1-query steady state.
    const steady = recordingDb(real);
    await initSchema(steady.db, withoutFollow);
    expect(steady.prepares).toHaveLength(1);
  });

  it("rebuilds FTS only for the collection whose searchable fields changed", async () => {
    const real = createSqliteDatabase(":memory:");
    const initial = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          searchable: ["name"],
        },
        note: {
          collection: "com.example.note",
          searchable: ["title"],
        },
      },
    });
    await initSchema(real, initial);
    await ingestRecords(
      real,
      [
        makeEvent({
          uri: "at://did:plc:alice/community.lexicon.calendar.event/e1",
          did: "did:plc:alice",
          collection: "community.lexicon.calendar.event",
          rkey: "e1",
          record: { name: "Conf", description: "GraphQL deep dive" },
          time_us: 1000,
        }),
        makeEvent({
          uri: "at://did:plc:alice/com.example.note/n1",
          did: "did:plc:alice",
          collection: "com.example.note",
          rkey: "n1",
          record: { title: "UnchangedNote" },
          time_us: 1100,
        }),
      ],
      initial,
    );

    const updated = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          searchable: ["name", "description"],
        },
        note: {
          collection: "com.example.note",
          searchable: ["title"],
        },
      },
    });

    const recorded = recordingDb(real);
    await initSchema(recorded.db, updated);

    const sqlLog = recorded.prepares.join("\n");
    expect(sqlLog).toMatch(/DELETE FROM fts_event/i);
    expect(sqlLog).not.toMatch(/DELETE FROM fts_note|INSERT INTO fts_note/i);
    expect(sqlLog).not.toMatch(/UPDATE record_versions|INSERT INTO record_versions/i);

    expect(
      (await queryRecords(real, updated, { collection: "event", search: "GraphQL" })).records,
    ).toHaveLength(1);
    expect(
      (await queryRecords(real, updated, { collection: "note", search: "UnchangedNote" })).records,
    ).toHaveLength(1);
  });

  it("propagates real database errors during virtual FTS table creation instead of swallowing them", async () => {
    const real = createSqliteDatabase(":memory:");
    const searchConfig = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          searchable: ["name"],
        },
      },
    });
    const failingDb: Database = {
      dialect: real.dialect,
      batch: (stmts) => real.batch(stmts),
      prepare(sql) {
        if (/CREATE VIRTUAL TABLE.*USING fts5/i.test(sql)) {
          return {
            bind() {
              return this;
            },
            async all() {
              throw new Error("D1_ERROR: exceeded CPU time limit");
            },
            async first() {
              throw new Error("D1_ERROR: exceeded CPU time limit");
            },
            async run() {
              throw new Error("D1_ERROR: exceeded CPU time limit");
            },
          };
        }
        return real.prepare(sql);
      },
    };

    await expect(initSchema(failingDb, searchConfig)).rejects.toThrow(
      /D1_ERROR: exceeded CPU time limit/,
    );
  });

  it("stamps FTS and legacy markers during fast upgrade paths so a follow-up collection removal skips rebuilds", async () => {
    const real = createSqliteDatabase(":memory:");
    const withFollow = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          searchable: ["name"],
        },
        follow: { collection: "app.bsky.graph.follow", discover: false, subjectField: "subject", methods: [] },
      },
    });
    await initSchema(real, withFollow);
    await ingestRecords(
      real,
      [
        makeEvent({
          uri: "at://did:plc:alice/community.lexicon.calendar.event/e1",
          did: "did:plc:alice",
          collection: "community.lexicon.calendar.event",
          rkey: "e1",
          record: { name: "FastPathEvent" },
          time_us: 1000,
        }),
      ],
      withFollow,
    );

    // Simulate a pre-marker DB on the prior fast-path fingerprint (e.g. 0.31/0.32).
    const current = (await getMeta(real, "schema_fingerprint"))!;
    const previous = current.replace(/:backfills-pending-v1:actor-work-v2$/, "");
    await setMeta(real, "schema_fingerprint", previous);
    await real
      .prepare("DELETE FROM _contrail_meta WHERE key IN (?, ?)")
      .bind(FTS_FINGERPRINTS_KEY, LEGACY_MIGRATIONS_KEY)
      .run();

    // Step 1: upgrade via fast path — must stamp FTS and legacy markers without rebuild.
    const fastUpgrade = recordingDb(real);
    await initSchema(fastUpgrade.db, withFollow);
    expect(fastUpgrade.prepares.join("\n")).not.toMatch(/DELETE FROM fts_|INSERT INTO fts_/i);
    expect(await getMeta(real, FTS_FINGERPRINTS_KEY)).toBeTruthy();
    expect(await getMeta(real, LEGACY_MIGRATIONS_KEY)).toBeTruthy();

    // Step 2: drop follow: must still skip FTS rebuild and legacy version seeding.
    const withoutFollow = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          searchable: ["name"],
        },
      },
    });
    const dropFollow = recordingDb(real);
    await initSchema(dropFollow.db, withoutFollow);
    const dropSql = dropFollow.prepares.join("\n");
    expect(dropSql).not.toMatch(/DELETE FROM fts_|INSERT INTO fts_/i);
    expect(dropSql).not.toMatch(/UPDATE record_versions|INSERT INTO record_versions/i);
    expect(
      (await queryRecords(real, withoutFollow, { collection: "event", search: "FastPathEvent" }))
        .records,
    ).toHaveLength(1);
  });

  it("stamps decoupled markers on the steady path for pre-existing marker-less databases", async () => {
    const real = createSqliteDatabase(":memory:");
    const withFollow = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          searchable: ["name"],
        },
        follow: { collection: "app.bsky.graph.follow", discover: false, subjectField: "subject", methods: [] },
      },
    });
    await initSchema(real, withFollow);
    await ingestRecords(
      real,
      [
        makeEvent({
          uri: "at://did:plc:alice/community.lexicon.calendar.event/e1",
          did: "did:plc:alice",
          collection: "community.lexicon.calendar.event",
          rkey: "e1",
          record: { name: "PreExistingEvent" },
          time_us: 1000,
        }),
      ],
      withFollow,
    );

    // Simulate a database created by 0.32.1 (current schema_fingerprint, no markers yet).
    await real
      .prepare("DELETE FROM _contrail_meta WHERE key IN (?, ?)")
      .bind(FTS_FINGERPRINTS_KEY, LEGACY_MIGRATIONS_KEY)
      .run();

    // First init on the steady path stamps both markers once without rebuilding.
    const firstSteady = recordingDb(real);
    await initSchema(firstSteady.db, withFollow);
    expect(firstSteady.prepares.join("\n")).not.toMatch(/DELETE FROM fts_|INSERT INTO fts_|UPDATE record_versions/i);
    expect(await getMeta(real, FTS_FINGERPRINTS_KEY)).toBeTruthy();
    expect(await getMeta(real, LEGACY_MIGRATIONS_KEY)).toBeTruthy();

    // Subsequent steady-state init is back to a single read.
    const secondSteady = recordingDb(real);
    await initSchema(secondSteady.db, withFollow);
    expect(secondSteady.prepares).toHaveLength(1);

    // Dropping follow now skips both FTS rebuild and legacy record_versions seeding.
    const withoutFollow = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          searchable: ["name"],
        },
      },
    });
    const dropped = recordingDb(real);
    await initSchema(dropped.db, withoutFollow);
    const dropSql = dropped.prepares.join("\n");
    expect(dropSql).not.toMatch(/DELETE FROM fts_|INSERT INTO fts_/i);
    expect(dropSql).not.toMatch(/UPDATE record_versions|INSERT INTO record_versions/i);
    expect(
      (await queryRecords(real, withoutFollow, { collection: "event", search: "PreExistingEvent" }))
        .records,
    ).toHaveLength(1);
  });

  it("upgrades a pre-marker v17 database (0.28–0.32) without rebuilding FTS or reseeding record_versions", async () => {
    const real = createSqliteDatabase(":memory:");
    const searchConfig = resolveConfig({
      namespace: "com.example",
      profiles: [],
      collections: {
        event: {
          collection: "community.lexicon.calendar.event",
          queryable: { mode: {} },
          searchable: ["name"],
        },
      },
    });
    await initSchema(real, searchConfig);
    await ingestRecords(
      real,
      [
        makeEvent({
          uri: "at://did:plc:alice/community.lexicon.calendar.event/e1",
          did: "did:plc:alice",
          collection: "community.lexicon.calendar.event",
          rkey: "e1",
          record: { name: "LegacyUpgradeEvent", mode: "in-person" },
          time_us: 1000,
        }),
      ],
      searchConfig,
    );
    await saveCursor(real, 77_000);

    // Simulate a database created by 0.28–0.31: prior schema_fingerprint,
    // moderation_cts_unit='milliseconds', no decoupled FTS/legacy markers,
    // no idx_backfills_pending, and legacy moderation_effective_labels view
    // referencing moderation_overrides.
    await setMeta(real, "schema_fingerprint", "legacy-0.29.1-fp:cursor-observations-v1");
    await real
      .prepare("DELETE FROM _contrail_meta WHERE key IN (?, ?)")
      .bind(FTS_FINGERPRINTS_KEY, LEGACY_MIGRATIONS_KEY)
      .run();
    await real.prepare("DROP INDEX idx_backfills_pending").run();
    await real
      .prepare(
        "CREATE TABLE moderation_overrides (uri TEXT PRIMARY KEY, moderator TEXT NOT NULL, subject TEXT NOT NULL, val TEXT NOT NULL, cts INTEGER NOT NULL)",
      )
      .run();
    await real.prepare("DROP VIEW moderation_effective_labels").run();
    await real
      .prepare(
        `CREATE VIEW moderation_effective_labels AS
         SELECT l.* FROM labels l
         WHERE NOT EXISTS (SELECT 1 FROM moderation_overrides o WHERE o.subject = l.uri)`,
      )
      .run();

    const upgraded = recordingDb(real);
    await initSchema(upgraded.db, searchConfig);

    const sqlLog = upgraded.prepares.join("\n");
    expect(sqlLog).not.toMatch(/DELETE FROM fts_|INSERT INTO fts_/i);
    expect(sqlLog).not.toMatch(/UPDATE record_versions|INSERT INTO record_versions/i);
    expect(sqlLog).not.toMatch(/UPDATE labels SET cts/i);

    // Additive index and refreshed moderation view are installed.
    expect(
      await real
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_backfills_pending'")
        .first(),
    ).toBeTruthy();
    await real.prepare("DROP TABLE moderation_overrides").run();
    expect(
      (await real.prepare("SELECT * FROM moderation_effective_labels").all()).results,
    ).toEqual([]);

    // Decoupled markers are stamped and existing data/search/cursor survive.
    expect(await getMeta(real, FTS_FINGERPRINTS_KEY)).toBeTruthy();
    expect(await getMeta(real, LEGACY_MIGRATIONS_KEY)).toBeTruthy();
    expect(await getLastCursor(real)).toBe(77_000);
    expect(
      (await queryRecords(real, searchConfig, { collection: "event", search: "LegacyUpgradeEvent" }))
        .records,
    ).toHaveLength(1);

    // Subsequent init returns to the 1-query steady state.
    const steady = recordingDb(real);
    await initSchema(steady.db, searchConfig);
    expect(steady.prepares).toHaveLength(1);
  });
});
