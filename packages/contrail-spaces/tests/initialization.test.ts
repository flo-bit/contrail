import { describe, expect, it } from "vitest";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { postgresDialect, resolveConfig } from "@atmo-dev/contrail";
import {
  acquireSyncLease,
  ensureSpaceWatch,
  getSpaceWatch,
  hasAccessLease,
  initSpacesStorage,
  releaseSyncLease,
  saveAccessLease,
  saveCredential,
  loadCredential,
  saveRepoStateStatement,
  getRepoState,
  syncLeaseFenceStatements,
} from "../src/storage";

const space = "at:space/did:plc:alice/garden.example.circle/self";
const config = resolveConfig({
  namespace: "garden.example.circle",
  collections: { note: { collection: "garden.example.note" } },
});

describe("Spaces storage initialization and fencing", () => {
  it("repairs missing objects across configurations and concurrent initializers", async () => {
    const db = createSqliteDatabase(":memory:");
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
    await Promise.all([
      initSpacesStorage(db, config),
      initSpacesStorage(db, expanded),
      initSpacesStorage(db, expanded),
    ]);
    await db.prepare("SELECT edition FROM spaces_direct_grants").all();
    for (const index of [
      "idx_exact_isolated_records_note",
      "idx_isolated_records_note_text",
    ]) {
      await db
        .prepare(
          `SELECT count_reply FROM isolated_records_note INDEXED BY ${index}`,
        )
        .all();
    }
    await db
      .prepare(
        "SELECT uri FROM isolated_records_reply INDEXED BY idx_isolated_records_reply_parent",
      )
      .all();
  });

  it("retries interrupted creation and only skips known definitions", async () => {
    const db = createSqliteDatabase(":memory:");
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
    ).rejects.toThrow("invalid isolated query field");
  });

  it("keeps canonical tables and retries missing optional FTS on restart", async () => {
    const db = createSqliteDatabase(":memory:");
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
    const db = createSqliteDatabase(":memory:");
    const statements: string[] = [];
    // A dialect-routing check only, not a live PostgreSQL test.
    await initSpacesStorage(
      {
        ...db,
        dialect: postgresDialect,
        prepare(sql) {
          statements.push(sql);
          return db.prepare(sql);
        },
      },
      config,
    );
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.every((sql) => sql.startsWith("CREATE"))).toBe(true);
  });

  it("initializes idempotently without resetting active connections or verified checkpoints", async () => {
    const db = createSqliteDatabase(":memory:");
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
      visibleWriterGeneration: 1,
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
    expect(await getRepoState(db, watch, input.userDid)).toEqual(state);
  });

  it("rolls back stale-worker writes in the projection transaction", async () => {
    const db = createSqliteDatabase(":memory:");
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
