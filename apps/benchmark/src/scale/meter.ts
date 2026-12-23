/** Backend-neutral statement meter for the scale suite.
 *
 * Counter provenance is explicit and never mixed:
 *  - rowsRead / rowsWritten: only present when the backend reports them in result
 *    metadata (the local workerd D1 emulator). These are local emulator counters,
 *    NOT billed Cloudflare D1 usage.
 *  - rowsReturned: rows handed back to the framework (a lower bound on work).
 *  - changes: driver-reported changed rows for writes. On native SQLite and
 *    Postgres this excludes index, FTS and trigger maintenance. It is a proxy.
 */
import type { Database, Statement } from "@atmo-dev/contrail";

export interface Counters {
  statements: number; batches: number; rowsReturned: number; changes: number;
  rowsRead: number | null; rowsWritten: number | null; dbMs: number;
}
export interface SqlSample { sql: string; binds: unknown[]; statements: number }

export function emptyCounters(metadata: boolean): Counters {
  return { statements: 0, batches: 0, rowsReturned: 0, changes: 0, rowsRead: metadata ? 0 : null, rowsWritten: metadata ? 0 : null, dbMs: 0 };
}

export function createMeter(raw: Database, options: { metadata: boolean }) {
  let active: Counters | undefined;
  let samples: Map<string, SqlSample> | undefined;
  const prepared = new WeakMap<Statement, { raw: Statement; sql: string; binds: unknown[] }>();

  function record(sql: string, binds: unknown[], result: any) {
    if (!active) return;
    active.statements++;
    if (Array.isArray(result?.results)) active.rowsReturned += result.results.length;
    const changes = result?.meta?.changes ?? result?.changes;
    if (typeof changes === "number" || typeof changes === "bigint") active.changes += Number(changes);
    if (options.metadata) {
      const read = result?.meta?.rows_read, written = result?.meta?.rows_written;
      if (!Number.isSafeInteger(read) || !Number.isSafeInteger(written)) throw new Error(`Missing D1 row metadata for: ${sql.slice(0, 120)}`);
      active.rowsRead! += read;
      active.rowsWritten! += written;
    }
    if (samples) {
      const key = sql.replace(/\s+/g, " ").trim();
      const sample = samples.get(key);
      if (sample) sample.statements++;
      else samples.set(key, { sql: key, binds, statements: 1 });
    }
  }
  async function timed<T>(fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try { return await fn(); } finally { if (active) active.dbMs += performance.now() - start; }
  }
  function wrap(statement: Statement, sql: string, binds: unknown[]): Statement {
    const wrapped: Statement = {
      bind: (...values) => wrap(statement.bind(...values), sql, values),
      async run() { const result = await timed(() => statement.run()); record(sql, binds, result); return result; },
      async all<T>() { const result = await timed(() => statement.all<T>()); record(sql, binds, result); return result; },
      async first<T>() {
        // D1's first() discards metadata; route through all() there (as the cost suite does).
        if (options.metadata) return (await wrapped.all<T>()).results[0] ?? null;
        const row = await timed(() => statement.first<T>());
        record(sql, binds, { results: row == null ? [] : [row] });
        return row;
      },
    };
    prepared.set(wrapped, { raw: statement, sql, binds });
    return wrapped;
  }
  const db: Database = {
    ...(raw.dialect ? { dialect: raw.dialect } : {}),
    prepare: (sql) => wrap(raw.prepare(sql), sql, []),
    async batch(statements) {
      const entries = statements.map((statement) => {
        const entry = prepared.get(statement);
        if (!entry) throw new Error("Uninstrumented statement passed to a measured batch");
        return entry;
      });
      const results = await timed(() => raw.batch(entries.map((entry) => entry.raw)));
      if (active) active.batches++;
      results.forEach((result, i) => record(entries[i]!.sql, entries[i]!.binds, result));
      return results;
    },
  };
  return {
    db,
    /** Run fn with a fresh counter set (and optional SQL sampling). Not reentrant. */
    async measure<T>(fn: () => Promise<T>, collect?: Map<string, SqlSample>): Promise<{ value: T; counters: Counters; ms: number }> {
      if (active) throw new Error("Nested measurement");
      const counters = active = emptyCounters(options.metadata);
      samples = collect;
      const start = performance.now();
      try {
        const value = await fn();
        return { value, counters, ms: performance.now() - start };
      } finally { active = undefined; samples = undefined; }
    },
  };
}
