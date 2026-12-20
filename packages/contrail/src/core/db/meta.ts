import { getDialect, isPostgresDialect } from "../dialect";
import type { Database } from "../types";

/** Best-effort single-key read. Schema initialization uses getMetaValues instead. */
export async function getMeta(db: Database, key: string): Promise<string | null> {
  try {
    const row = await db
      .prepare("SELECT value FROM _contrail_meta WHERE key = ?")
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  } catch {
    return null;
  }
}

function isMissingMetaTable(db: Database, error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (isPostgresDialect(getDialect(db))) {
    // Match undefined_table and its target, not localized wording or quotes.
    return "code" in error && error.code === "42P01" && /\b_contrail_meta\b/.test(error.message);
  }
  // SQLite and D1 have no distinct missing-table error code.
  return /^(?:D1_ERROR: )?no such table: _contrail_meta(?:: SQLITE_ERROR)?$/.test(error.message);
}

/** Read schema gates in one query. Only a missing table means first setup:
 * treating a failed read as empty can trigger a full FTS rebuild.
 *
 * One primary-key lookup per key, as scalar subqueries of a single row,
 * rather than `key IN (…)`: this runs on every `init`, and the table also
 * holds one row per cached profile miss. With planner statistics from when it
 * was small, SQLite answers a long IN list by scanning the whole table
 * (measured on D1: 600 rows read per init for 8 keys). An equality on the
 * primary key is always a lookup. Not a UNION ALL of lookups: D1 allows five
 * terms in a compound SELECT. */
export async function getMetaValues(
  db: Database,
  keys: string[]
): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  let row: Record<string, unknown> | null;
  try {
    row = await db
      .prepare(
        `SELECT ${keys
          .map((_, i) => `(SELECT value FROM _contrail_meta WHERE key = ?) AS v${i}`)
          .join(", ")}`
      )
      .bind(...keys)
      .first<Record<string, unknown>>();
  } catch (error) {
    if (isMissingMetaTable(db, error)) return new Map();
    throw error;
  }

  // Scalar subqueries always yield one row, with SQL NULL for each absent key.
  const values = new Map<string, string>();
  keys.forEach((key, i) => {
    const column = `v${i}`;
    const value = row && Object.hasOwn(row, column) ? row[column] : undefined;
    if (value === null) return;
    if (typeof value !== "string") throw new Error("Invalid schema metadata row");
    values.set(key, value);
  });
  return values;
}

export async function setMeta(
  db: Database,
  key: string,
  value: string
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO _contrail_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )
    .bind(key, value)
    .run();
}

export async function getMetaNumber(
  db: Database,
  key: string
): Promise<number | null> {
  const v = await getMeta(db, key);
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
