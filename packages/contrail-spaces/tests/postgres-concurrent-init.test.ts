import { resolveConfig } from "@atmo-dev/contrail";
import { createPostgresDatabase } from "@atmo-dev/contrail/postgres";
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  ensureSpaceWatch,
  getRepoState,
  initSpacesStorage,
  saveRepoStateStatement,
} from "../src/storage";

/**
 * Several processes starting on one fresh PostgreSQL schema, as replicas of one
 * service do. PGlite runs one statement at a time, so only a server shows the
 * race: two `CREATE ... IF NOT EXISTS` for one object both pass the check, and
 * the later one fails with 23505 on `pg_type_typname_nsp_index`.
 *
 * Each test works in a schema of its own, created here under a random name and
 * dropped afterwards, so nothing else in the database is read or changed.
 */

const config = resolveConfig({
  namespace: "garden.example.circle",
  collections: {
    note: {
      collection: "garden.example.note",
      queryable: { text: {} },
      searchable: ["text"],
      relations: { replies: { collection: "reply", field: "parent" } },
    },
    reply: { collection: "garden.example.reply" },
  },
});
const space = "at:space/did:plc:alice/garden.example.circle/self";

const PG_URL = process.env.TEST_DATABASE_URL;

async function inFreshSchema(
  run: (db: ReturnType<typeof createPostgresDatabase>, pool: pg.Pool) => Promise<void>,
): Promise<void> {
  const schema = `spaces_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const control = new pg.Pool({ connectionString: PG_URL, max: 1 });
  // Fails if the name is taken: this never adopts a schema it did not create.
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({
    connectionString: PG_URL,
    max: 8,
    options: `-c search_path=${schema}`,
  });
  try {
    await run(createPostgresDatabase(pool), pool);
  } finally {
    await pool.end();
    await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await control.end();
  }
}

if (!PG_URL) {
  describe.skip("PostgreSQL Spaces init (TEST_DATABASE_URL not set)", () => {
    it("skipped", () => {});
  });
} else {
  describe("PostgreSQL Spaces storage", () => {
    it("initializes four times at once on a fresh schema", async () => {
      for (let round = 0; round < 3; round++) {
        await inFreshSchema(async (db) => {
          await Promise.all(
            Array.from({ length: 4 }, () => initSpacesStorage(db, config)),
          );
          await initSpacesStorage(db, config);
        });
      }
    });

    it("fails on a name another kind of object holds", async () => {
      await inFreshSchema(async (db, pool) => {
        // Not a race: the table can never be created, so setup must not pass.
        await pool.query("CREATE DOMAIN spaces_sync_leases AS integer");
        await expect(initSpacesStorage(db, config)).rejects.toThrow(
          /spaces_sync_leases/,
        );
      });
    });

    it("stores checkpoint hashes as bytes", async () => {
      await inFreshSchema(async (db, pool) => {
        await initSpacesStorage(db, config);
        const { rows } = await pool.query<{ data_type: string }>(
          `SELECT data_type FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'spaces_repo_state'
             AND column_name IN ('lt_hash', 'commit_hash')`,
        );
        expect(rows.map((row) => row.data_type)).toEqual(["bytea", "bytea"]);
        const watch = await ensureSpaceWatch(db, {
          spaceUri: space,
          policy: "com.atproto.memberspace.policy",
        });
        const state = {
          spaceUri: space,
          spaceGeneration: watch.generation,
          repoDid: "did:plc:alice",
          pdsUrl: "https://writer.test",
          rev: "1",
          ltHash: Uint8Array.from({ length: 2048 }, (_, i) => i % 251),
          commitHash: Uint8Array.from({ length: 32 }, (_, i) => 255 - i),
        };
        await saveRepoStateStatement(db, state).run();
        const stored = await getRepoState(db, watch, state.repoDid);
        expect(stored && Array.from(stored.ltHash)).toEqual(Array.from(state.ltHash));
        expect(stored && Array.from(stored.commitHash)).toEqual(
          Array.from(state.commitHash),
        );
      });
    });
  });
}
