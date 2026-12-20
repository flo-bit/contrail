import type { Database, Statement } from "@atmo-dev/contrail";

/** Count binding calls separately from the SQL statements inside each batch. */
export function metered(raw: Database) {
  const inner = new WeakMap<Statement, Statement>();
  let queries = 0;
  let statements = 0;
  function single() {
    queries++;
    statements++;
  }
  function wrap(statement: Statement): Statement {
    const wrapped: Statement = {
      bind: (...values) => wrap(statement.bind(...values)),
      first() { single(); return statement.first(); },
      all() { single(); return statement.all(); },
      run() { single(); return statement.run(); },
    };
    inner.set(wrapped, statement);
    return wrapped;
  }
  function group(batch: Statement[]) {
    queries++;
    statements += batch.length;
    return batch.map(statement => inner.get(statement)!);
  }
  const db: Database = {
    ...raw,
    prepare: sql => wrap(raw.prepare(sql)),
    batch: batch => raw.batch(group(batch)),
    ...(raw.readBatch && { readBatch: (batch: Statement[]) => raw.readBatch!(group(batch)) }),
  };
  return {
    db,
    async measure<T>(work: () => Promise<T>) {
      queries = statements = 0;
      const result = await work();
      return { result, cost: { queries, statements } };
    },
  };
}
