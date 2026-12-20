import { describe, expect, it } from "vitest";
import { createTestDb, TEST_POSTGRES } from "./helpers";
import { postgresDialect, resolveConfig } from "@atmo-dev/contrail";
import { initIsolatedProjection } from "../src/isolated-projection";
import {
  acquireSyncLease,
  ensureSpaceWatch,
  getSpaceWatch,
  hasAccessLease,
  initSpacesStorage,
  markAuthoritySynced,
  releaseSyncLease,
  saveAccessLease,
  saveCredential,
  loadCredential,
  saveRepoStateStatement,
  getRepoState,
  syncLeaseFenceStatements,
  SpacesStorageLayoutError,
} from "../src/storage";

const space = "at:space/did:plc:alice/garden.example.circle/self";
const config = resolveConfig({
  namespace: "garden.example.circle",
  collections: { note: { collection: "garden.example.note" } },
});

describe("Spaces storage initialization and fencing", () => {
  it("repairs missing indexes concurrently but refuses different projection formats before DDL", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, config);
    await db.prepare("DROP INDEX idx_exact_isolated_records_note").run();
    await db.prepare("DROP TABLE spaces_direct_grants").run();
    const expanded = resolveConfig({
      namespace: config.namespace,
      collections: {
        note: {
          collection: "garden.example.note",
          queryable: { text: {} },
          relations: { replies: { collection: "reply", field: "parent" } },
        },
        reply: { collection: "garden.example.reply" },
      },
    });
    await expect(initSpacesStorage(db, expanded)).rejects.toThrow("incompatible");
    await expect(initSpacesStorage(db, config, { "garden.example.note": { version: 1, instant: () => 1 } })).rejects.toThrow("incompatible");
    expect(await db.prepare(TEST_POSTGRES
      ? "SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='spaces_direct_grants'"
      : "SELECT sql FROM sqlite_master WHERE name='spaces_direct_grants'").first()).toBeNull();
    await Promise.all([initSpacesStorage(db, config), initSpacesStorage(db, config)]);
    await db.prepare("SELECT edition FROM spaces_direct_grants").all();
    if (TEST_POSTGRES) {
      expect(await db.prepare("SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname='idx_exact_isolated_records_note'").first()).not.toBeNull();
    } else {
      await db.prepare("SELECT uri FROM isolated_records_note INDEXED BY idx_exact_isolated_records_note").all();
    }
  });

  it.skipIf(TEST_POSTGRES)("rejects a matching 0.8 (v4) projection before any writes", async () => {
    const db = createTestDb();
    // The exact writer index for this configuration in 0.8. The tables match,
    // but v4 rows were stored under a NUL-delimited projection key.
    const projection = resolveConfig({
      namespace: config.namespace,
      profiles: [],
      collections: { note: { collection: "garden.example.note" } },
    });
    const marker = "idx_isolated_writer_v4_4e28e8379b60cdd4319fc3473ba5d07227e08063";
    await initIsolatedProjection(db, projection, undefined, {}, marker);
    const key = [space, 1].join("\u0000");
    await db.prepare(`INSERT INTO isolated_records_note
      (scope_key, uri, did, rkey, record, time_us, indexed_at)
      VALUES (?, 'u', 'did:plc:alice', 'one', '{}', 1, 1)`).bind(key).run();

    const statements: string[] = [];
    const observed = {
      ...db,
      prepare(sql: string) {
        statements.push(sql);
        return db.prepare(sql);
      },
    };
    await expect(initSpacesStorage(observed, projection)).rejects.toBeInstanceOf(SpacesStorageLayoutError);
    expect(statements).toEqual([expect.stringContaining("SELECT name, sql FROM sqlite_master")]);
    expect(
      await db.prepare("SELECT uri FROM isolated_records_note WHERE scope_key = ?").bind(key).first(),
    ).toEqual({ uri: "u" });
  });

  it("leaves a v3 writer projection and unresolved operations untouched before DDL", async () => {
    const db = createTestDb();
    await db.prepare("CREATE TABLE spaces_writer_clock (token TEXT, observed_at INTEGER NOT NULL)").run();
    await db.prepare("CREATE INDEX idx_isolated_writer_v3_prior ON spaces_writer_clock(token)").run();
    await db.prepare("CREATE TABLE garden_group_fences (operation TEXT)").run();
    await db.prepare("INSERT INTO garden_group_fences VALUES ('pending')").run();
    const catalog = () => db.prepare(TEST_POSTGRES
      ? "SELECT tablename, indexname FROM pg_indexes WHERE schemaname = current_schema() ORDER BY indexname"
      : "SELECT name, sql FROM sqlite_master ORDER BY name").all();
    const before = await catalog();
    await expect(initSpacesStorage(db, config)).rejects.toThrow("incompatible");
    expect(await catalog()).toEqual(before);
    expect(await db.prepare("SELECT operation FROM garden_group_fences").first()).toEqual({ operation: "pending" });
  });

  it.skipIf(TEST_POSTGRES)("never creates the first table alone and refuses a groups-only legacy store", async () => {
    const db = createTestDb();
    const broken = { ...db, prepare(sql: string) {
      if (sql.includes("CREATE INDEX IF NOT EXISTS idx_isolated_writer")) throw Error("interrupted");
      return db.prepare(sql);
    } };
    await expect(initSpacesStorage(broken, config)).rejects.toThrow("interrupted");
    expect(await db.prepare("SELECT name FROM sqlite_master WHERE name='isolated_record_versions'").first()).toBeNull();
    await initSpacesStorage(db, config);
    const legacy = createTestDb();
    await legacy.prepare("CREATE TABLE groups_spaces (checked_at INTEGER)").run();
    await expect(initSpacesStorage(legacy, config)).rejects.toThrow("incompatible");
  });

  it("prefers newer revisions over later wall times, including ties", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, config);
    const stamp = (at: number, rev: string) => markAuthoritySynced(db, { spaceUri: space, generation: 1 }, at, rev,
      { rev, commitHash: new Uint8Array(32) });
    await stamp(1000, "3kaaaaaaaaaaa");
    await stamp(1000, "3kbbbbbbbbbbb");
    await stamp(1005, "3kaaaaaaaaaaa");
    expect(await db.prepare("SELECT certified_rev,synced_at FROM spaces_authority_sync").first()).toMatchObject({certified_rev:"3kbbbbbbbbbbb",synced_at:1000});
  });

  it.skipIf(TEST_POSTGRES)("retries interrupted creation and only skips known definitions", async () => {
    const db = createTestDb();
    const sqls: string[] = [];
    let interrupt = true;
    const observed = {
      ...db,
      prepare(sql: string) {
        sqls.push(sql);
        if (
          interrupt &&
          sql.includes("CREATE TABLE IF NOT EXISTS spaces_access_leases")
        ) {
          throw new Error("interrupted");
        }
        return db.prepare(sql);
      },
    };
    await expect(initSpacesStorage(observed, config)).rejects.toThrow(
      "interrupted",
    );
    interrupt = false;
    sqls.length = 0;
    await initSpacesStorage(observed, config);
    expect(sqls[1]).toContain("CREATE TABLE IF NOT EXISTS spaces_access_leases");
    sqls.length = 0;
    await initSpacesStorage(observed, config);
    expect(sqls).toEqual([expect.stringContaining("FROM sqlite_master")]);
    await expect(
      initSpacesStorage(observed, {
        ...config,
        collections: {
          note: {
            collection: "garden.example.note",
            queryable: { "bad-field": {} },
          },
        },
      }),
    ).rejects.toThrow("incompatible");
  });

  it.skipIf(TEST_POSTGRES)("keeps canonical tables and retries missing optional FTS on restart", async () => {
    const db = createTestDb();
    const searchable = resolveConfig({
      namespace: config.namespace,
      collections: {
        note: { collection: "garden.example.note", searchable: ["text"] },
      },
    });
    let attempts = 0;
    const withoutFts = {
      ...db,
      prepare(sql: string) {
        if (sql.startsWith("CREATE VIRTUAL TABLE")) {
          attempts++;
          throw new Error("no such module: fts5");
        }
        return db.prepare(sql);
      },
    };
    await initSpacesStorage(withoutFts, searchable);
    await initSpacesStorage(withoutFts, searchable);
    expect(attempts).toBe(2);
    await db.prepare("SELECT uri FROM isolated_records_note").all();
  });

  it("does not inspect SQLite metadata on the PostgreSQL path", async () => {
    const db = createTestDb();
    const statements: string[] = [];
    // A dialect-routing check only, not a live PostgreSQL test.
    await initSpacesStorage(
      {
        ...db,
        dialect: postgresDialect,
        prepare(sql) {
          statements.push(sql);
          // The one read: is this the older staged layout? SQLite has no
          // information_schema, so answer for PostgreSQL: no such column.
          return db.prepare(
            sql.includes("information_schema") ? "SELECT 1 WHERE FALSE" : sql,
          );
        },
      },
      config,
    );
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter((sql) => !sql.startsWith("CREATE"))).toEqual([
      expect.stringContaining("information_schema.columns"),
    ]);
    expect(statements.some((sql) => sql.includes("sqlite_master"))).toBe(false);
  });

  it("refuses a database in the older staged layout before changing anything", async () => {
    const db = createTestDb();
    const bytes = TEST_POSTGRES ? "BYTEA" : "BLOB";
    const zero = TEST_POSTGRES ? "decode('00', 'hex')" : "x'00'";
    const catalog = TEST_POSTGRES
      ? "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name, column_name"
      : "SELECT type, name, sql FROM sqlite_master ORDER BY name";
    // What the previous version created, with a checkpoint and a record in it.
    await db.batch(
      [
        `CREATE TABLE spaces_repo_state (
          space_uri TEXT NOT NULL, space_generation INTEGER NOT NULL,
          repo_did TEXT NOT NULL, pds_url TEXT NOT NULL,
          visible_writer_generation INTEGER NOT NULL, rev TEXT NOT NULL,
          lt_hash ${bytes} NOT NULL, commit_hash ${bytes} NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (space_uri, space_generation, repo_did))`,
        `CREATE TABLE isolated_projection_partitions (
          scope_key TEXT NOT NULL, partition_key TEXT NOT NULL,
          visible_generation INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (scope_key, partition_key))`,
        `CREATE TABLE isolated_records_note (
          scope_key TEXT NOT NULL, partition_key TEXT NOT NULL,
          partition_generation INTEGER NOT NULL, uri TEXT NOT NULL,
          did TEXT NOT NULL, rkey TEXT NOT NULL, cid TEXT, record TEXT NOT NULL,
          time_us INTEGER NOT NULL, indexed_at INTEGER NOT NULL,
          PRIMARY KEY (scope_key, partition_key, partition_generation, uri))`,
        `INSERT INTO spaces_repo_state VALUES ('s', 1, 'did:plc:a', 'https://a.test', 3, 'r', ${zero}, ${zero}, 1)`,
        `INSERT INTO isolated_records_note VALUES ('k', 'did:plc:a', 3, 'u', 'did:plc:a', 'r', 'c', '{}', 1, 1)`,
      ].map((sql) => db.prepare(sql)),
    );
    const before = await db
      .prepare(catalog)
      .all();
    await expect(initSpacesStorage(db, config)).rejects.toThrow(
      /staged-generation Spaces layout.*new, empty database/s,
    );
    expect(
      await db.prepare(catalog).all(),
    ).toEqual(before);
    expect(
      await db.prepare("SELECT visible_writer_generation AS g FROM spaces_repo_state").first(),
    ).toEqual({ g: 3 });
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM isolated_records_note").first(),
    ).toEqual({ n: 1 });
    // Only the records table left over: still refused.
    const partial = createTestDb();
    await partial
      .prepare(
        `CREATE TABLE isolated_record_versions (scope_key TEXT, partition_key TEXT,
          partition_generation INTEGER, uri TEXT)`,
      )
      .run();
    await expect(initSpacesStorage(partial, config)).rejects.toThrow(
      /staged-generation/,
    );
  });

  it("initializes idempotently without resetting active connections or verified checkpoints", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, config);
    const watch = await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    expect(watch.registrationPdsUrl).toBeNull();
    const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    const input = {
      spaceUri: space,
      generation: watch.generation,
      userDid: "did:plc:bob",
    };
    await saveAccessLease(db, { ...input, expiresAt: Date.now() + 60_000 });
    const credential = {
      format: "http-signature-v1" as const,
      token: "credential",
      privateKey: "private",
      expiresAt: Date.now() + 60_000,
    };
    await saveCredential(db, {
      ...input,
      viewerDid: input.userDid,
      encryptionKey,
      credential,
    });
    const state = {
      spaceUri: space,
      spaceGeneration: watch.generation,
      repoDid: input.userDid,
      pdsUrl: "https://writer.test",
      rev: "1",
      ltHash: new Uint8Array(2048),
      commitHash: new Uint8Array(32),
    };
    await saveRepoStateStatement(db, state).run();
    await initSpacesStorage(db, config);
    await initSpacesStorage(db, config);
    expect(await getSpaceWatch(db, space)).toEqual(watch);
    expect(await hasAccessLease(db, input)).toBe(true);
    expect(
      (await loadCredential(db, { ...input, encryptionKey }))?.credential,
    ).toEqual(credential);
    expect(await getRepoState(db, watch, input.userDid)).toEqual({
      ...state,
      incomplete: false,
    });
  });

  it("rolls back stale-worker writes in the projection transaction", async () => {
    const db = createTestDb();
    await initSpacesStorage(db, config);
    const watch = await ensureSpaceWatch(db, { spaceUri: space, policy: "com.atproto.memberspace.policy" as const });
    const lease = {
      spaceUri: space,
      generation: watch.generation,
      repoDid: "did:plc:alice",
      owner: "current",
    };
    await acquireSyncLease(db, lease);
    const mutation = () =>
      db
        .prepare(
          "UPDATE spaces_watches SET last_error = 'committed' WHERE space_uri = ?",
        )
        .bind(space);
    await expect(
      db.batch([
        mutation(),
        ...syncLeaseFenceStatements(db, { ...lease, owner: "stale" }),
      ]),
    ).rejects.toThrow();
    expect((await getSpaceWatch(db, space))?.lastError).toBeNull();
    await db.batch([mutation(), ...syncLeaseFenceStatements(db, lease)]);
    expect((await getSpaceWatch(db, space))?.lastError).toBe("committed");
    await releaseSyncLease(db, lease);
    await expect(
      db.batch(syncLeaseFenceStatements(db, lease)),
    ).rejects.toThrow();
  });
});
