// `readBatch` on the SQLite adapter: several SELECTs as one read transaction.
// The other writer here is a second connection to the same WAL file, which
// is what another process or thread is; nothing in one event loop turn
// keeps it out.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteDatabase } from "../src/adapters/sqlite";
import type { Statement } from "../src/core/types";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open() {
  const dir = mkdtempSync(join(tmpdir(), "contrail-read-batch-"));
  dirs.push(dir);
  const path = join(dir, "test.sqlite");
  const db = createSqliteDatabase(path);
  await db.prepare("CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)").run();
  await db.prepare("INSERT INTO t VALUES (1, 1)").run();
  const other = new DatabaseSync(path);
  const select = () => db.prepare("SELECT v FROM t WHERE id = ?").bind(1);
  /** The same statement, with `then` run right after its rows are read. */
  const followedBy = (statement: Statement, then: () => void): Statement => {
    const own = statement as Statement & { _allSync(): unknown[] };
    return {
      ...own,
      _allSync() {
        const rows = own._allSync();
        then();
        return rows;
      },
    } as Statement;
  };
  return { db, other, select, followedBy };
}

describe("sqlite readBatch", () => {
  it("reads every statement from one committed state while another connection commits", async () => {
    const { db, other, select, followedBy } = await open();
    const commit = () => other.exec("UPDATE t SET v = v + 1 WHERE id = 1");

    // Without a transaction the second SELECT sees the other commit.
    const first = await select().all();
    commit();
    expect([first.results, (await select().all()).results]).toEqual([[{ v: 1 }], [{ v: 2 }]]);

    const together = await db.readBatch!([followedBy(select(), commit), select(), select()]);
    expect(together).toEqual([
      { results: [{ v: 2 }] },
      { results: [{ v: 2 }] },
      { results: [{ v: 2 }] },
    ]);
    // The commit happened, and the next read sees it.
    expect(await db.readBatch!([select()])).toEqual([{ results: [{ v: 3 }] }]);
    other.close();
  });

  it("rolls back on a failing statement and leaves the connection usable", async () => {
    const { db, other, select } = await open();
    await expect(
      db.readBatch!([select(), db.prepare("SELECT v FROM missing_table")]),
    ).rejects.toThrow(/missing_table/);
    // No transaction was left open: a write batch and another read both run.
    await db.batch([db.prepare("UPDATE t SET v = 7 WHERE id = 1")]);
    expect(await db.readBatch!([select()])).toEqual([{ results: [{ v: 7 }] }]);
    expect(await db.readBatch!([])).toEqual([]);
    other.close();
  });

  it("refuses statements it did not prepare", async () => {
    const { db, other } = await open();
    const foreign = { bind: () => foreign, run: async () => ({}), all: async () => ({ results: [] }), first: async () => null };
    await expect(db.readBatch!([foreign])).rejects.toThrow(/prepared by this database/);
    expect((await db.prepare("SELECT v FROM t").all()).results).toEqual([{ v: 1 }]);
    other.close();
  });
});
