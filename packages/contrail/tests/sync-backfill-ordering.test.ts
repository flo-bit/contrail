/**
 * Open finding: PDS backfill pages are stamped with the time the response
 * ARRIVED and are applied without comparing against durable versions. A commit
 * made after the PDS read the listing therefore loses to the page, whether
 * live ingestion applied it before the page committed (A, C, D) or delivers
 * it afterwards, strictly in order, with no overlapping writers (B).
 *
 * Every case runs unmodified production code through real entry points
 * (`runPersistent` for live, a `fetch`-level PDS for backfill) on a fixed
 * simulated clock. Each case has two tests:
 *  - "scenario ran" is an ordinary test. It fails on any setup error and
 *    checks the facts that hold with or without the bug.
 *  - the `it.fails` test contains one assertion of the CORRECT outcome and
 *    nothing else. It is red today and turns the suite red once fixed, at
 *    which point `.fails` is removed.
 *
 * Cases adapted from the independent review of the simulator.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/identity")>()),
  refreshStaleIdentities: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/core/scheduling", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/scheduling")>()),
  sleepAbortable: vi.fn().mockResolvedValue(undefined),
}));

import {
  backfillPending,
  backfillUser,
  createApp,
  getLastCursor,
  initSchema,
  retryPendingBackfills,
  runPersistent,
} from "../src/index";
import type { Database } from "../src/index";
import { __resetPdsCachesForTests } from "../src/core/client";
import { createTestDb } from "./helpers";
import { EVENT_NSID, SIM_CONFIG } from "./sync-sim/sim";

const quiet = { log() {}, warn() {}, error() {} };
const DID = "did:plc:orderingactor";
const URI = `at://${DID}/${EVENT_NSID}/ev0`;
const V1 = { $type: EVENT_NSID, name: "alpha bravo", mode: "online", startsAt: "2026-01-01T00:00:00.000Z" };
const V2 = { ...V1, name: "cedar delta", mode: "hybrid" };
const REV_CREATE = "3ksim00000002";
const REV_NEWER = "3ksim00000003";

// Simulated timeline, in milliseconds.
const T_CREATE = 1_800_000_000_000;
const T_PDS_READ = T_CREATE + 10_000; // the PDS reads the listing
const T_NEWER = T_CREATE + 20_000; // the user deletes or updates the record
const T_ARRIVAL = T_CREATE + 50_000; // the listRecords response arrives
const T_LATER = T_CREATE + 90_000;

type Kind = "delete" | "update";

const commit = (seq: number, ms: number, operation: "create" | Kind, rev: string, record?: unknown, cid?: string) => ({
  kind: "commit",
  did: DID,
  time_us: ms * 1000,
  seq,
  commit: { rev, operation, collection: EVENT_NSID, rkey: "ev0", ...(operation === "delete" ? {} : { record, cid }) },
});
const created = () => commit(10, T_CREATE, "create", REV_CREATE, V1, "cid-v1");
const newer = (kind: Kind) =>
  kind === "delete"
    ? commit(20, T_NEWER, "delete", REV_NEWER)
    : commit(20, T_NEWER, "update", REV_NEWER, V2, "cid-v2");

/** One live connection that delivers `events` and shuts down cleanly. */
async function live(db: Database, events: unknown[]): Promise<void> {
  const stop = new AbortController();
  let made = false;
  await runPersistent(db, SIM_CONFIG, {
    signal: stop.signal,
    logger: quiet,
    batchSize: 50,
    flushIntervalMs: 1_000_000_000,
    createSubscription: (cursor) => {
      const queue = made ? [] : events;
      made = true;
      let index = 0;
      return {
        cursor: cursor ?? 0,
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              if (index < queue.length) return { value: queue[index++], done: false };
              stop.abort();
              return { value: undefined, done: true };
            },
            return: async () => ({ value: undefined, done: true as const }),
          };
        },
      } as any;
    },
  });
}

interface State {
  visible: boolean;
  name: string | null;
  cid: string | null;
  version: { operation: string; source_id: string; source_revision: string | null } | null;
  backfillCompleted: number | null;
  cursor: number | null;
}

async function state(db: Database): Promise<State> {
  const row = await db.prepare("SELECT cid, record FROM records_event WHERE uri = ?").bind(URI).first<any>();
  const version = await db
    .prepare("SELECT operation, source_id, source_revision FROM record_versions WHERE uri = ?")
    .bind(URI)
    .first<any>();
  const backfill = await db.prepare("SELECT completed FROM backfills WHERE did = ?").bind(DID).first<any>();
  const record = row ? (typeof row.record === "string" ? JSON.parse(row.record) : row.record) : null;
  return {
    visible: Boolean(row),
    name: record?.name ?? null,
    cid: row?.cid ?? null,
    version: version ?? null,
    backfillCompleted: backfill ? Number(backfill.completed) : null,
    cursor: await getLastCursor(db),
  };
}

/** What a correct index holds once the newer operation has been delivered. */
const correct = (kind: Kind) =>
  kind === "delete"
    ? { visible: false, name: null, operation: "delete", revision: REV_NEWER }
    : { visible: true, name: V2.name, operation: "update", revision: REV_NEWER };
const outcome = (s: State) => ({
  visible: s.visible,
  name: s.name,
  operation: s.version?.operation,
  revision: s.version?.source_revision,
});

async function fresh(): Promise<Database> {
  __resetPdsCachesForTests();
  const db = createTestDb();
  await initSchema(db, SIM_CONFIG);
  await db
    .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
    .bind(DID, "ordering.test", "https://pds.test", Date.now())
    .run();
  return db;
}

const listing = () =>
  new Response(JSON.stringify({ records: [{ uri: URI, cid: "cid-v1", value: V1 }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** Serve one listRecords page read at T_PDS_READ that arrives at T_ARRIVAL.
 * `inFlight` runs while the response is on its way. */
function pds(inFlight: () => Promise<void>) {
  const calls: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://pds.test/xrpc/com.atproto.repo.listRecords")) {
      throw new Error(`unexpected network request in test: ${url}`);
    }
    calls.push(url);
    vi.setSystemTime(T_PDS_READ);
    const body = listing();
    await inFlight();
    vi.setSystemTime(T_ARRIVAL);
    return body;
  });
  return { calls, restore: () => spy.mockRestore() };
}

/** Run a scenario once per describe block. A throw here fails the block's
 * ordinary test instead of being absorbed by `it.fails`. */
function scenario<T>(run: () => Promise<T>): () => T {
  let result: { value: T } | undefined;
  let failure: unknown;
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T_CREATE);
    try {
      result = { value: await run() };
    } catch (error) {
      failure = error;
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
  afterAll(() => {
    result = undefined;
  });
  return () => {
    if (failure) throw failure;
    if (!result) throw new Error("scenario did not run");
    return result.value;
  };
}

describe("backfill page ordering against live ingestion (open finding)", () => {
  for (const kind of ["delete", "update"] as const) {
    describe(`A ${kind}: live ${kind} commits while the listRecords response is in flight`, () => {
      const get = scenario(async () => {
        const db = await fresh();
        await live(db, [created()]);
        let mid: State | undefined;
        const server = pds(async () => {
          vi.setSystemTime(T_NEWER);
          await live(db, [newer(kind)]);
          mid = await state(db);
        });
        const records = await backfillUser(db, DID, EVENT_NSID, Infinity, SIM_CONFIG, { maxRetries: 0 });
        return { mid, records, fetches: server.calls.length, end: await state(db) };
      });

      it("scenario ran: live applied the newer operation before the page committed", () => {
        const { mid, fetches, end } = get();
        expect(outcome(mid!)).toEqual(correct(kind));
        expect(mid!.backfillCompleted).toBe(0);
        expect(fetches).toBe(1);
        expect(end.backfillCompleted).toBe(1);
        expect(end.cursor).toBe(20);
      });

      it.fails(`the ${kind} survives the stale page`, () => {
        expect(outcome(get().end)).toEqual(correct(kind));
      });
    });

    describe(`B ${kind}: serialized writers, live delivers the ${kind} after the page committed`, () => {
      const get = scenario(async () => {
        const db = await fresh();
        // The record changes on the PDS after the read, before the arrival.
        const server = pds(async () => {});
        await backfillUser(db, DID, EVENT_NSID, Infinity, SIM_CONFIG, { maxRetries: 0 });
        const afterPage = await state(db);
        vi.setSystemTime(T_LATER);
        await live(db, [newer(kind)]);
        return { afterPage, fetches: server.calls.length, end: await state(db) };
      });

      it("scenario ran: the page committed first, then live delivered in order", () => {
        const { afterPage, fetches, end } = get();
        // Correct at that moment: the listing is all the index has seen.
        expect(outcome(afterPage)).toEqual({ visible: true, name: V1.name, operation: "create", revision: null });
        expect(afterPage.version?.source_id).toBe("pds-backfill");
        expect(afterPage.backfillCompleted).toBe(1);
        expect(afterPage.cursor).toBeNull();
        expect(fetches).toBe(1);
        expect(end.cursor).toBe(20);
      });

      it.fails(`the later live ${kind} is applied`, () => {
        expect(outcome(get().end)).toEqual(correct(kind));
      });
    });
  }

  describe("C: public listRecords read-through overtaken by a live delete", () => {
    const get = scenario(async () => {
      const db = await fresh();
      await live(db, [created()]);
      const server = pds(async () => {
        vi.setSystemTime(T_NEWER);
        await live(db, [newer("delete")]);
      });
      const app = createApp(db, SIM_CONFIG);
      const path = `/xrpc/com.example.event.listRecords?actor=${DID}`;
      const first = await app.request(path);
      const firstBody: any = await first.json();
      const second = await app.request(path);
      const secondBody: any = await second.json();
      return {
        status: [first.status, second.status],
        served: [firstBody.records, secondBody.records].map((records) => records?.map((r: any) => r.uri)),
        fetches: server.calls.length,
        end: await state(db),
      };
    });

    it("scenario ran: both requests answered, one PDS fetch, live delete delivered", () => {
      const { status, served, fetches, end } = get();
      expect(status).toEqual([200, 200]);
      expect(served.every(Array.isArray)).toBe(true);
      expect(fetches).toBe(1);
      expect(end.cursor).toBe(20);
    });

    it.fails("the deleted record is not served", () => {
      expect(get().served).toEqual([[], []]);
    });

    it.fails("the deleted record stays deleted", () => {
      expect(outcome(get().end)).toEqual(correct("delete"));
    });
  });

  for (const entry of ["backfillPending", "retryPendingBackfills"] as const) {
    describe(`D ${entry}: leased bulk backfill overtaken by a live delete`, () => {
      const get = scenario(async () => {
        const db = await fresh();
        await db.prepare("INSERT INTO backfills (did, collection, completed) VALUES (?, ?, 0)").bind(DID, EVENT_NSID).run();
        await live(db, [created()]);
        let lease: { run_id: string | null; finished_at: number | null } | null = null;
        const server = pds(async () => {
          lease = await db.prepare("SELECT run_id, finished_at FROM backfill_state WHERE id = 1").first();
          vi.setSystemTime(T_NEWER);
          await live(db, [newer("delete")]);
        });
        if (entry === "backfillPending") await backfillPending(db, SIM_CONFIG, { maxAttempts: 1 });
        else await retryPendingBackfills(db, SIM_CONFIG, {});
        return { lease: lease as any, fetches: server.calls.length, end: await state(db) };
      });

      it("scenario ran: the backfill lease was held while live wrote", () => {
        const { lease, fetches, end } = get();
        expect(lease?.run_id).toBeTruthy();
        expect(lease?.finished_at).toBeNull();
        expect(fetches).toBe(1);
        expect(end.backfillCompleted).toBe(1);
        expect(end.cursor).toBe(20);
      });

      it.fails("the delete survives the stale page", () => {
        expect(outcome(get().end)).toEqual(correct("delete"));
      });
    });
  }
});
