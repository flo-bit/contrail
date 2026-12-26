import { defineConfig } from "vitest/config";

const sharedRealPostgres = Boolean(process.env.TEST_DATABASE_URL);
const pgliteDialect = process.env.CONTRAIL_TEST_DIALECT === "postgres";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Only shared external PostgreSQL tests contend on one `public` schema.
    fileParallelism: !sharedRealPostgres,
    // The network guard comes first: it has to load before any other module.
    setupFiles: ["./tests/network-guard.ts", ...(pgliteDialect ? ["./tests/setup.ts"] : [])],
    ...(pgliteDialect ? { maxWorkers: 3 } : {}),
  },
});
