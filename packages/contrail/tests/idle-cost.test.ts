import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Steady-state cost of the recurring background entry points, measured as
// executed SQL statements (reads, writes) and database round trips. Counts are
// deterministic, so the idle budgets below are regression guards; the summary
// printed at the end is the matched before/after measurement.

const source = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown> & { seq: number }>,
}));

vi.mock("../src/core/jetstream-live", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/jetstream-live")>();
  class MockJetstreamSubscription {
    cursor: number | null;
    private readonly start: number | null;
    constructor(options: { cursor?: number }) {
      this.start = options.cursor ?? 0;
      this.cursor = this.start;
    }
    async *[Symbol.asyncIterator]() {
      for (const event of source.events) {
        if (this.start !== null && event.seq <= this.start) continue;
        this.cursor = event.seq;
        yield event;
      }
    }
  }
  return { ...actual, JetstreamLiveSubscription: MockJetstreamSubscription };
});

vi.mock("../src/core/identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/identity")>();
  return { ...actual, refreshStaleIdentities: vi.fn().mockResolvedValue(undefined) };
});

import {
  getBackfillStatus,
  getLastCursor,
  initSchema,
  resolveConfig,
  retryPendingBackfills,
  runPersistent,
  type Database,
  type Statement,
} from "../src/index";
import { runIngestCycle } from "./scheduled-cycle";
import { finishBackfillRun, tryStartBackfillRun } from "../src/core/status";
import { __resetPdsCachesForTests } from "../src/core/client";
import { TEST_POSTGRES, createTestDb } from "./helpers";

const EVENT = "com.example.event";
const quiet = { log() {}, warn() {}, error() {} };
const CONFIG = resolveConfig({
  namespace: "com.example",
  profiles: [],
  orderedSource: { source: "jetstream", epoch: "idle-cost" },
  collections: { event: { collection: EVENT } },
  logger: quiet,
});

interface Cost {
  reads: number;
  writes: number;
  roundTrips: number;
}

const isRead = (sql: string) => /^\s*(SELECT|EXPLAIN|PRAGMA|WITH fresh AS)\b/i.test(sql) && !/pg_advisory/.test(sql);

/** Count every executed statement on `db` until the returned stop() is called. */
function meter(db: Database): { cost: Cost; writes: string[]; stop(): void } {
  const cost: Cost = { reads: 0, writes: 0, roundTrips: 0 };
  const writes: string[] = [];
  const sqlOf = new WeakMap<object, string>();
  const tally = (sql: string) => {
    if (isRead(sql)) cost.reads++;
    else {
      cost.writes++;
      writes.push(sql.replace(/\s+/g, " ").slice(0, 60));
    }
  };
  const track = (stmt: Statement, sql: string): Statement => {
    sqlOf.set(stmt, sql);
    const bind = stmt.bind.bind(stmt);
    stmt.bind = (...values: unknown[]) => track(bind(...values), sql);
    for (const method of ["run", "all", "first"] as const) {
      const original = (stmt[method] as (...args: unknown[]) => unknown).bind(stmt);
      (stmt as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        cost.roundTrips++;
        tally(sql);
        return original(...args);
      };
    }
    return stmt;
  };
  const prepare = db.prepare.bind(db);
  const batch = db.batch.bind(db);
  const prepareSpy = vi.spyOn(db, "prepare").mockImplementation((sql) => track(prepare(sql), sql));
  const batchSpy = vi.spyOn(db, "batch").mockImplementation((stmts) => {
    cost.roundTrips++;
    for (const stmt of stmts) tally(sqlOf.get(stmt) ?? "UNKNOWN");
    return batch(stmts);
  });
  return {
    cost,
    writes,
    stop() {
      prepareSpy.mockRestore();
      batchSpy.mockRestore();
    },
  };
}

async function measure(db: Database, run: () => Promise<unknown>) {
  const m = meter(db);
  try {
    await run();
  } finally {
    m.stop();
  }
  return m;
}

function commit(seq: number, rkey: string, rev = String(seq)) {
  return {
    kind: "commit" as const,
    seq,
    time_us: seq,
    did: `did:plc:${rkey}`,
    commit: {
      rev,
      collection: EVENT,
      operation: "create" as const,
      rkey,
      cid: `bafy-${rkey}`,
      record: { $type: EVENT, value: rkey },
    },
  };
}

const summary: Record<string, Cost> = {};
const record = (name: string, cost: Cost) => {
  summary[name] = { ...cost };
};

async function seededDb(): Promise<Database> {
  const db = createTestDb();
  await initSchema(db, CONFIG);
  return db;
}

async function seedCompleted(db: Database, count: number) {
  for (let i = 0; i < count; i++) {
    await db
      .prepare("INSERT INTO backfills (did, collection, completed) VALUES (?, ?, 1)")
      .bind(`did:plc:done${i}`, EVENT)
      .run();
  }
}

describe("steady-state cost of recurring background work", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn<typeof globalThis, "fetch">>;

  beforeEach(() => {
    source.events = [];
    __resetPdsCachesForTests();
    fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    __resetPdsCachesForTests();
  });

  describe("scheduled backfill retry", () => {
    it("idle tick: nothing queued", async () => {
      const db = await seededDb();
      await seedCompleted(db, 50);
      const m = await measure(db, async () => {
        expect(await retryPendingBackfills(db, CONFIG)).toEqual({
          attempted: 0, completed: 0, failed: 0, records: 0, skipped: false,
        });
      });
      record("retry.idle", m.cost);
      expect(m.writes).toEqual([]);
      expect(m.cost).toEqual({ reads: 1, writes: 0, roundTrips: 1 });
    });

    it("idle tick: only backed-off work", async () => {
      const db = await seededDb();
      await db
        .prepare(
          "INSERT INTO backfills (did, collection, completed, retries, last_error, next_retry_at) VALUES (?, ?, 0, 1, 'unavailable', ?)",
        )
        .bind("did:plc:later", EVENT, Date.now() + 60_000)
        .run();
      const m = await measure(db, () => retryPendingBackfills(db, CONFIG));
      record("retry.backed_off", m.cost);
      expect(m.writes).toEqual([]);
      expect((await getBackfillStatus(db, CONFIG)).retries).toMatchObject({
        scheduled_accounts: 1,
        due_accounts: 0,
      });
      // Backoff is untouched: no attempt was recorded.
      expect(
        await db.prepare("SELECT retries, last_error FROM backfills WHERE did = 'did:plc:later'").first(),
      ).toEqual({ retries: 1, last_error: "unavailable" });
    });

    it("active tick: a due account still runs under the lease", async () => {
      const db = await seededDb();
      const did = "did:plc:due";
      await db
        .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
        .bind(did, "due.test", "https://pds.test", Date.now())
        .run();
      await db
        .prepare(
          "INSERT INTO backfills (did, collection, completed, retries, last_error, next_retry_at) VALUES (?, ?, 0, 1, 'unavailable', ?)",
        )
        .bind(did, EVENT, Date.now() - 1)
        .run();
      fetchSpy.mockImplementation(async () => Response.json({ records: [] }));
      let leaseHeldDuringFetch: string | null = null;
      fetchSpy.mockImplementationOnce(async () => {
        leaseHeldDuringFetch = (await getBackfillStatus(db, CONFIG)).state;
        return Response.json({ records: [] });
      });
      const m = await measure(db, async () => {
        expect(await retryPendingBackfills(db, CONFIG)).toMatchObject({
          attempted: 1, completed: 1, failed: 0, skipped: false,
        });
      });
      record("retry.active_one_due", m.cost);
      expect(leaseHeldDuringFetch).toBe("running");
      expect(m.writes.some((sql) => sql.startsWith("INSERT INTO backfill_state"))).toBe(true);
      expect(m.writes.filter((sql) => sql.startsWith("UPDATE backfill_state")).length).toBeGreaterThanOrEqual(2);
      // The lease is released, so the next tick is idle again.
      expect((await getBackfillStatus(db, CONFIG)).state).toBe("complete");
      const next = await measure(db, () => retryPendingBackfills(db, CONFIG));
      expect(next.writes).toEqual([]);
    });

    it("still repairs an interrupted derived rebuild with an empty queue", async () => {
      const db = await seededDb();
      await db
        .prepare("INSERT INTO _contrail_meta (key, value) VALUES ('backfill_derived_projections_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'")
        .run();
      const m = await measure(db, async () => {
        expect(await retryPendingBackfills(db, CONFIG)).toMatchObject({ attempted: 0, skipped: false });
      });
      expect(m.writes.some((sql) => sql.startsWith("INSERT INTO backfill_state"))).toBe(true);
      expect(
        await db.prepare("SELECT value FROM _contrail_meta WHERE key = 'backfill_derived_projections_dirty'").first(),
      ).toEqual({ value: "0" });
    });

    it("stays fenced behind a live run, even with due work", async () => {
      const db = await seededDb();
      await db
        .prepare("INSERT INTO backfills (did, collection, completed) VALUES (?, ?, 0)")
        .bind("did:plc:due", EVENT)
        .run();
      const runId = await tryStartBackfillRun(db);
      const m = await measure(db, async () => {
        expect(await retryPendingBackfills(db, CONFIG)).toMatchObject({ attempted: 0, skipped: true });
      });
      record("retry.fenced_by_live_run", m.cost);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(m.writes).toEqual([]);
      // The holder's lease is untouched.
      expect(
        await db.prepare("SELECT run_id, finished_at FROM backfill_state WHERE id = 1").first(),
      ).toEqual({ run_id: runId, finished_at: null });
      await finishBackfillRun(db, runId!);
    });

    it("takes over a stale lease when work is due", async () => {
      const db = await seededDb();
      const did = "did:plc:due";
      await db
        .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
        .bind(did, "due.test", "https://pds.test", Date.now())
        .run();
      await db
        .prepare("INSERT INTO backfills (did, collection, completed) VALUES (?, ?, 0)")
        .bind(did, EVENT)
        .run();
      const crashed = await tryStartBackfillRun(db);
      await db
        .prepare("UPDATE backfill_state SET heartbeat_at = ? WHERE run_id = ?")
        .bind(Date.now() - 10 * 60_000, crashed)
        .run();
      fetchSpy.mockImplementation(async () => Response.json({ records: [] }));
      expect(await retryPendingBackfills(db, CONFIG)).toMatchObject({
        attempted: 1, completed: 1, skipped: false,
      });
      const row = await db
        .prepare("SELECT run_id, finished_at FROM backfill_state WHERE id = 1")
        .first<{ run_id: string; finished_at: number | null }>();
      expect(row?.run_id).not.toBe(crashed);
      expect(row?.finished_at).not.toBeNull();
    });

    it("idle check uses the pending index, not a scan of completed work", async () => {
      if (TEST_POSTGRES) return;
      const db = await seededDb();
      await seedCompleted(db, 50);
      const prepare = db.prepare.bind(db);
      const statements: string[] = [];
      const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
        statements.push(sql);
        return prepare(sql);
      });
      try {
        await retryPendingBackfills(db, CONFIG);
      } finally {
        spy.mockRestore();
      }
      expect(statements).toHaveLength(1);
      const plan = await db
        .prepare(`EXPLAIN QUERY PLAN ${statements[0]}`)
        .bind(Date.now(), "backfill_derived_projections_dirty", Date.now())
        .all<{ detail: string }>();
      const details = plan.results.map((row) => row.detail).join(" | ");
      expect(details).toContain("idx_backfills_pending");
      expect(details).not.toMatch(/SCAN backfills(?! USING)/);
    });
  });

  describe("scheduled ingest cycle", () => {
    const budget = { maxDrainMs: 2_000 };

    it("idle, replayed and active cycles", async () => {
      const db = await seededDb();
      source.events = Array.from({ length: 50 }, (_, i) => commit(100 + i, `r${i}`));
      const active = await measure(db, () => runIngestCycle(db, CONFIG, budget));
      record("ingest.active_50_new", active.cost);
      expect(await getLastCursor(db)).toBe(149);

      // Nothing new at the source.
      const idle = await measure(db, () => runIngestCycle(db, CONFIG, budget));
      record("ingest.idle", idle.cost);
      expect(idle.writes).toEqual([]);
      expect(await getLastCursor(db)).toBe(149);

      // Restore an earlier checkpoint in this fixture to measure replay.
      // Moving only time_us would instead simulate a legacy writer.
      await db.batch([
        db.prepare("UPDATE cursor SET time_us = 99, written_cursor = 99"),
        db.prepare("UPDATE source_position SET cursor = '99'"),
      ]);
      const replay = await measure(db, () => runIngestCycle(db, CONFIG, budget));
      record("ingest.replay_50_superseded", replay.cost);
      expect(await getLastCursor(db)).toBe(149);
      expect(replay.writes.some((sql) => /INSERT INTO records_event/.test(sql))).toBe(false);
      const rows = await db.prepare("SELECT COUNT(*) AS n FROM records_event").first<{ n: number }>();
      expect(Number(rows?.n)).toBe(50);
    });
  });

  describe("persistent ingest", () => {
    it("quiet stream: timer flushes cost no SQL", async () => {
      const db = await seededDb();
      const controller = new AbortController();
      let started!: () => void;
      const streaming = new Promise<void>((resolve) => (started = resolve));
      const run = runPersistent(db, CONFIG, {
        flushIntervalMs: 10,
        signal: controller.signal,
        logger: quiet,
        createSubscription: () => ({
          cursor: 5,
          [Symbol.asyncIterator]() {
            return {
              next: () => {
                started();
                return new Promise<IteratorResult<never>>(() => {});
              },
              return: async () => ({ value: undefined, done: true as const }),
            };
          },
        }),
      });
      await streaming;
      const m = meter(db);
      await new Promise((resolve) => setTimeout(resolve, 150));
      m.stop();
      controller.abort();
      await run;
      record("persistent.quiet_150ms_10ms_timer", m.cost);
      expect(m.cost).toEqual({ reads: 0, writes: 0, roundTrips: 0 });
    });
  });

  // Wall-clock companion to the statement counts, on a file-backed database so
  // each write pays a real commit. Opt in: IDLE_COST_BENCH=1.
  it.runIf(process.env.IDLE_COST_BENCH === "1" && !TEST_POSTGRES)("bench: idle and active retry ticks", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createSqliteDatabase } = await import("../src/adapters/sqlite");
    const dir = mkdtempSync(join(tmpdir(), "contrail-idle-cost-"));
    try {
      const db = createSqliteDatabase(join(dir, "bench.db"));
      await initSchema(db, CONFIG);
      await seedCompleted(db, 2000);
      const time = async (ticks: number, prepare?: (i: number) => Promise<void>) => {
        const samples: number[] = [];
        for (let round = 0; round < 5; round++) {
          let elapsed = 0;
          for (let i = 0; i < ticks; i++) {
            await prepare?.(i);
            const started = performance.now();
            await retryPendingBackfills(db, CONFIG);
            elapsed += performance.now() - started;
          }
          samples.push((elapsed / ticks) * 1000);
        }
        samples.sort((a, b) => a - b);
        return { median_us: Math.round(samples[2]!), min_us: Math.round(samples[0]!), max_us: Math.round(samples[4]!) };
      };
      const idle = await time(2000);
      // Active: one due account whose PDS lists nothing, re-queued each tick.
      await db
        .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
        .bind("did:plc:due", "due.test", "https://pds.test", Date.now())
        .run();
      fetchSpy.mockImplementation(async () => Response.json({ records: [] }));
      const active = await time(300, async () => {
        await db
          .prepare("INSERT INTO backfills (did, collection, completed) VALUES ('did:plc:due', ?, 0) ON CONFLICT(did, collection) DO UPDATE SET completed = 0")
          .bind(EVENT)
          .run();
      });
      process.stdout.write(`[idle-cost-bench] ${JSON.stringify({ idle, active })}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("prints the measurement summary", () => {
    process.stdout.write(`[idle-cost] ${TEST_POSTGRES ? "postgres" : "sqlite"} ${JSON.stringify(summary)}\n`);
  });
});
