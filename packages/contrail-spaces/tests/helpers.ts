import type { Database, Statement } from "@atmo-dev/contrail";
import { createPgliteDatabase } from "@atmo-dev/contrail/pglite";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { PGlite } from "@electric-sql/pglite";

/** `CONTRAIL_TEST_DIALECT=postgres` runs the suites on in-process PostgreSQL. */
export const TEST_POSTGRES = process.env.CONTRAIL_TEST_DIALECT === "postgres";

export function createTestDb(): Database {
  if (TEST_POSTGRES) return createPgliteDatabase(new PGlite());
  return createSqliteDatabase(":memory:");
}

/** Interleave a write before a read even when the adapter queues work asynchronously. */
export function beforeRead(statement: Statement, write: () => Promise<unknown>): Statement {
  return {
    bind: (...values) => beforeRead(statement.bind(...values), write),
    run: () => statement.run(),
    async first<T>() {
      await write();
      return statement.first<T>();
    },
    async all<T>() {
      await write();
      return statement.all<T>();
    },
  };
}
