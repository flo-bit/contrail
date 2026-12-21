/** Supported local backends. All are disposable and local; none can reach production. */
import { mkdir, readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Database } from "@atmo-dev/contrail";

export type BackendName = "sqlite" | "d1" | "pglite";
export const BACKENDS: BackendName[] = ["sqlite", "d1", "pglite"];
export interface Backend {
  name: BackendName;
  label: string;
  db: Database;
  /** True when result metadata carries rows_read/rows_written (local D1 emulator). */
  metadata: boolean;
  counterSource: string;
  versions: Record<string, string | null>;
  explainPrefix: string;
  storage(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

const APP_DIR = resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);
function packageVersion(name: string, from = require): string | null {
  try { return JSON.parse(require("node:fs").readFileSync(from.resolve(`${name}/package.json`), "utf8")).version; } catch { return null; }
}
async function directoryBytes(path: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) total += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return total;
}
async function rows<T>(db: Database, sql: string): Promise<T[]> {
  return (await db.prepare(sql).all<T>()).results;
}

export async function openBackend(name: BackendName, workDir: string): Promise<Backend> {
  await mkdir(workDir, { recursive: true });
  if (name === "sqlite") {
    const { createSqliteDatabase } = await import("@atmo-dev/contrail/sqlite");
    const path = join(workDir, "scale.sqlite");
    const db = createSqliteDatabase(path);
    return {
      name, label: "native-sqlite (node:sqlite, file-backed, WAL)", db, metadata: false,
      counterSource: "proxy: rowsReturned + driver changes (excludes index/FTS maintenance). No rows-read counter exists on this backend.",
      versions: { sqlite: process.versions.sqlite ?? null }, explainPrefix: "EXPLAIN QUERY PLAN ",
      async storage() {
        await rows(db, "PRAGMA wal_checkpoint(TRUNCATE)");
        const [{ page_count }] = await rows<{ page_count: number }>(db, "PRAGMA page_count") as [{ page_count: number }];
        const [{ page_size }] = await rows<{ page_size: number }>(db, "PRAGMA page_size") as [{ page_size: number }];
        let objects: unknown = "dbstat unavailable in this SQLite build";
        try {
          objects = await rows(db, "SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 15");
        } catch { /* optional virtual table */ }
        return { fileBytes: (await stat(path)).size, directoryBytes: await directoryBytes(workDir), pageCount: page_count, pageSize: page_size, largestObjects: objects };
      },
      async close() { /* file handle is released with the process; the work dir is removed by the caller */ },
    };
  }
  if (name === "d1") {
    const { getPlatformProxy } = await import("wrangler");
    const proxy = await getPlatformProxy({ configPath: join(APP_DIR, "wrangler.jsonc"), persist: { path: workDir }, remoteBindings: false, envFiles: [] } as any);
    const db = (proxy.env as Record<string, unknown>).DB as Database;
    const wranglerRequire = createRequire(require.resolve("wrangler"));
    let sizeAfter: number | null = null;
    return {
      name, label: "wrangler-local-d1 (workerd emulator via getPlatformProxy)", db, metadata: true,
      counterSource: "local-d1-metadata: rows_read/rows_written from the local workerd D1 emulator. Not billed Cloudflare D1 usage; remote equivalence is uncalibrated.",
      versions: { wrangler: packageVersion("wrangler"), miniflare: packageVersion("miniflare", wranglerRequire) },
      explainPrefix: "EXPLAIN QUERY PLAN ",
      async storage() {
        const result: any = await db.prepare("SELECT 1").all();
        if (typeof result?.meta?.size_after === "number") sizeAfter = result.meta.size_after;
        return { d1SizeAfterBytes: sizeAfter, directoryBytes: await directoryBytes(workDir), note: "size_after is emulator metadata, not a storage-billing estimate" };
      },
      close: () => proxy.dispose(),
    };
  }
  if (name === "pglite") {
    // PGlite is a dev dependency of the contrail package; resolve it from there.
    const contrailRequire = createRequire(join(APP_DIR, "../../packages/contrail/package.json"));
    const { PGlite } = await import(pathToFileURL(contrailRequire.resolve("@electric-sql/pglite")).href);
    const { createPgliteDatabase } = await import("@atmo-dev/contrail/pglite");
    const pglite = new PGlite(join(workDir, "pgdata"));
    await pglite.waitReady;
    const db = createPgliteDatabase(pglite);
    return {
      name, label: "pglite (in-process PostgreSQL, WASM, file-backed)", db, metadata: false,
      counterSource: "proxy: rowsReturned + driver rowCount. PGlite timings include WASM overhead and are not representative of a Postgres server.",
      versions: { pglite: packageVersion("@electric-sql/pglite", contrailRequire) }, explainPrefix: "EXPLAIN ",
      async storage() {
        const [size] = await rows<{ bytes: number }>(db, "SELECT pg_database_size(current_database())::float8 AS bytes");
        const objects = await rows(db, "SELECT relname AS name, pg_total_relation_size(oid)::float8 AS bytes FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace ORDER BY bytes DESC LIMIT 15");
        return { databaseBytes: size?.bytes, directoryBytes: await directoryBytes(workDir), largestObjects: objects };
      },
      close: () => pglite.close(),
    };
  }
  throw new Error(`Unknown backend: ${name}`);
}
