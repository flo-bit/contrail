/**
 * PDS backfill pages against live ingestion (regression tests).
 *
 * A `listRecords` page says what the repository held when the PDS read it, at
 * some point after the request was sent. A commit made after that is missing
 * from the page and must win over it, whether live ingestion applied it before
 * the page committed (A, C, D) or delivers it afterwards, strictly in order,
 * with no overlapping writers (B). Backfill used to stamp a page with the time
 * its response arrived and apply it over any durable version, so both orders
 * lost the commit for good.
 *
 * Every case runs production code through real entry points (`runPersistent`
 * for live, a `fetch`-level PDS for backfill) on a fixed simulated clock. Each
 * case has a "scenario ran" test for the facts of the setup and a separate
 * test for the outcome. The one `it.fails` case documents a limit that is
 * still open (clock skew), with the correct outcome as its expectation.
 *
 * Cases A to D adapted from the independent review of the simulator.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The scripted PDS serves only the foreground requests under test.
vi.mock("../src/core/profile-backfill", () => ({ drainActorWork: vi.fn() }));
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
  createIngestEvent,
  ingestRecords,
  getLastCursor,
  initSchema,
  resolveConfig,
  retryPendingBackfills,
  runPersistent,
} from "../src/index";
import type { Database, ResolvedContrailConfig } from "../src/index";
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
const T_REQUEST = T_CREATE + 5_000; // backfill sends listRecords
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
async function live(db: Database, events: unknown[], config: ResolvedContrailConfig = SIM_CONFIG): Promise<void> {
  const stop = new AbortController();
  let made = false;
  await runPersistent(db, config, {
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

async function fresh(config: ResolvedContrailConfig = SIM_CONFIG): Promise<Database> {
  __resetPdsCachesForTests();
  const db = createTestDb();
  await initSchema(db, config);
  await db
    .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
    .bind(DID, "ordering.test", "https://pds.test", Date.now())
    .run();
  return db;
}

const listing = (value: unknown = V1, cid = "cid-v1") =>
  new Response(JSON.stringify({ records: [{ uri: URI, cid, value }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** Serve one listRecords page read at T_PDS_READ that arrives at T_ARRIVAL.
 * `inFlight` runs while the response is on its way. Callers set the clock to
 * T_REQUEST before starting the backfill. */
function pds(inFlight: () => Promise<void>, body: () => Response = listing) {
  const calls: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://pds.test/xrpc/com.atproto.repo.listRecords")) {
      throw new Error(`unexpected network request in test: ${url}`);
    }
    calls.push(url);
    vi.setSystemTime(T_PDS_READ);
    const response = body();
    await inFlight();
    vi.setSystemTime(T_ARRIVAL);
    return response;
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

describe("backfill page ordering against live ingestion", () => {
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
        vi.setSystemTime(T_REQUEST);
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

      it(`the ${kind} survives the stale page`, () => {
        expect(outcome(get().end)).toEqual(correct(kind));
      });
    });

    describe(`B ${kind}: serialized writers, live delivers the ${kind} after the page committed`, () => {
      const get = scenario(async () => {
        const db = await fresh();
        // The record changes on the PDS after the read, before the arrival.
        const server = pds(async () => {});
        vi.setSystemTime(T_REQUEST);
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

      it(`the later live ${kind} is applied`, () => {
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
      vi.setSystemTime(T_REQUEST);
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

    it("the deleted record is not served", () => {
      expect(get().served).toEqual([[], []]);
    });

    it("the deleted record stays deleted", () => {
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
        vi.setSystemTime(T_REQUEST);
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

      it("the delete survives the stale page", () => {
        expect(outcome(get().end)).toEqual(correct("delete"));
      });
    });
  }

  // ---- what the fix must not break, and where its edges are ----

  const backfill = async (db: Database) => {
    vi.setSystemTime(T_REQUEST);
    return backfillUser(db, DID, EVENT_NSID, Infinity, SIM_CONFIG, { maxRetries: 0 });
  };
  const versionRow = (db: Database) =>
    db
      .prepare("SELECT source_id, source_time_us, indexed_at FROM record_versions WHERE uri = ?")
      .bind(URI)
      .first<{ source_id: string; source_time_us: number; indexed_at: number }>();

  describe("E: authoritative repair of state received before the request", () => {
    // A tombstone whose source clock ran a minute ahead. Ordering by source
    // time would keep it forever; the page was requested after it was
    // received, so the page is the newer observation and replaces it.
    const get = scenario(async () => {
      const db = await fresh();
      await live(db, [commit(10, T_ARRIVAL + 60_000, "delete", REV_CREATE)]);
      const before = await state(db);
      const server = pds(async () => {});
      await backfill(db);
      return { before, fetches: server.calls.length, end: await state(db), version: await versionRow(db) };
    });

    it("scenario ran: a future-stamped live tombstone was durable first", () => {
      const { before, fetches } = get();
      expect(outcome(before)).toEqual({ visible: false, name: null, operation: "delete", revision: REV_CREATE });
      expect(fetches).toBe(1);
    });

    it("the page replaces it", () => {
      const { end, version } = get();
      expect(outcome(end)).toEqual({ visible: true, name: V1.name, operation: "create", revision: null });
      expect(version?.source_id).toBe("pds-backfill");
    });

    it("the page is stamped with its request time, in microseconds", () => {
      const { version } = get();
      expect(Number(version?.source_time_us)).toBe(T_REQUEST * 1000);
      expect(Number(version?.indexed_at)).toBe(T_ARRIVAL * 1000);
    });
  });

  describe("F: equal timestamps", () => {
    it("a live commit stamped exactly at the request time wins over the page", async () => {
      const get = async () => {
        const db = await fresh();
        pds(async () => {});
        await backfill(db);
        vi.setSystemTime(T_LATER);
        await live(db, [commit(20, T_REQUEST, "delete", REV_NEWER)]);
        return outcome(await state(db));
      };
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        expect(await get()).toEqual(correct("delete"));
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    });

    it("a live commit received in the same millisecond the request was sent is kept", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(T_CREATE);
        const db = await fresh();
        await live(db, [created()]);
        pds(async () => {
          vi.setSystemTime(T_REQUEST);
          await live(db, [commit(20, T_REQUEST, "update", REV_NEWER, V2, "cid-v2")]);
        });
        await backfill(db);
        expect(outcome(await state(db))).toEqual(correct("update"));
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    });
  });

  describe("G: source clocks", () => {
    const run = async (body: (db: Database) => Promise<void>) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(T_CREATE);
        const db = await fresh();
        await body(db);
        return outcome(await state(db));
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    };

    it("overlap does not depend on the stream clock: a commit received in flight is kept even when stamped an hour early", async () => {
      const end = await run(async (db) => {
        await live(db, [commit(10, T_CREATE - 3_700_000, "create", REV_CREATE, V1, "cid-v1")]);
        pds(async () => {
          vi.setSystemTime(T_NEWER);
          await live(db, [commit(20, T_NEWER - 3_600_000, "delete", REV_NEWER)]);
        });
        await backfill(db);
      });
      expect(end).toEqual(correct("delete"));
    });

    it("stream clock ahead: a commit the page already contains, delivered late, converges", async () => {
      const end = await run(async (db) => {
        pds(async () => {}, () => listing(V2, "cid-v2"));
        await backfill(db);
        vi.setSystemTime(T_LATER);
        await live(db, [commit(20, T_REQUEST + 30_000, "update", REV_NEWER, V2, "cid-v2")]);
      });
      expect(end).toEqual(correct("update"));
    });

    // Still open. Serialized order only: the page commits first and the later
    // commit is compared with it by source time, the page's from this index's
    // clock and the commit's from the stream's. If this index's clock is ahead
    // by more than the time from the request to the commit, the commit looks
    // older than the page and is dropped. The same comparison already orders
    // every other pair of sources; removing it here needs a shared clock, for
    // example the repository revision read before the listing.
    it.fails("known limit: a later commit is lost when this index's clock is ahead of the stream's by more than the request-to-commit gap", async () => {
      const end = await run(async (db) => {
        pds(async () => {});
        await backfill(db);
        vi.setSystemTime(T_LATER);
        // Made 15 s after the request, stamped by a stream clock 30 s behind.
        await live(db, [commit(20, T_NEWER - 30_000, "delete", REV_NEWER)]);
      });
      expect(end).toEqual(correct("delete"));
    });
  });

  describe("H: a non-live observation received in flight", () => {
    // What a notify that saw the record gone would store, while a page read
    // before the delete is in flight. Only commits from the ordered live
    // source are kept over a page; see N1 to N5 for why.
    const get = scenario(async () => {
      const db = await fresh();
      await live(db, [created()]);
      let mid: State | undefined;
      pds(async () => {
        vi.setSystemTime(T_NEWER);
        await ingestRecords(
          db,
          [
            createIngestEvent({
              did: DID,
              collection: EVENT_NSID,
              rkey: "ev0",
              operation: "delete",
              timeUs: T_NEWER * 1000,
              source: { id: "pds-notify", time_us: T_NEWER * 1000, revision: null, cursor: null },
            }),
          ],
          SIM_CONFIG,
        );
        mid = await state(db);
      });
      vi.setSystemTime(T_REQUEST);
      await backfillUser(db, DID, EVENT_NSID, Infinity, SIM_CONFIG, { maxRetries: 0 });
      const afterPage = await state(db);
      vi.setSystemTime(T_LATER);
      await live(db, [newer("delete")]);
      return { mid, afterPage, end: await state(db) };
    });

    it("scenario ran: the tombstone was durable while the page was in flight", () => {
      const { mid, afterPage } = get();
      expect(mid!.version).toMatchObject({ operation: "delete", source_id: "pds-notify" });
      expect(afterPage.backfillCompleted).toBe(1);
      expect(afterPage.version?.source_id).toBe("pds-backfill");
    });

    // Known limit, the same as before the ordering fix: the page replaces it.
    it.fails("known limit: the tombstone outlives the older page", () => {
      expect(get().afterPage.visible).toBe(false);
    });

    it("the live delete that follows removes the record again", () => {
      expect(outcome(get().end)).toEqual(correct("delete"));
    });
  });

  describe("I: which in-flight versions count as live commits", () => {
    const run = async <T>(body: () => Promise<T>): Promise<T> => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(T_CREATE);
        return await body();
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    };

    it("a revision alone is not enough: a synthetic-revision observation from another source is replaced", async () => {
      const end = await run(async () => {
        const db = await fresh();
        pds(async () => {
          vi.setSystemTime(T_NEWER);
          // Shaped like a backlink row: no CID, the record key as revision.
          await ingestRecords(
            db,
            [
              createIngestEvent({
                did: DID,
                collection: EVENT_NSID,
                rkey: "ev0",
                operation: "create",
                cid: null,
                value: { ...V1, name: "synthetic" },
                timeUs: T_NEWER * 1000,
                source: { id: "local", time_us: T_NEWER * 1000, revision: "ev0", cursor: "ev0" },
              }),
            ],
            SIM_CONFIG,
          );
        });
        vi.setSystemTime(T_REQUEST);
        await backfillUser(db, DID, EVENT_NSID, Infinity, SIM_CONFIG, { maxRetries: 0 });
        return state(db);
      });
      expect(end.name).toBe(V1.name);
      expect(end.version?.source_id).toBe("pds-backfill");
    });

    it("a configured ordered source id is recognised as live", async () => {
      const config = resolveConfig({
        ...(SIM_CONFIG as any),
        orderedSource: { source: "custom-stream", epoch: "e1" },
        _resolved: undefined,
      });
      const end = await run(async () => {
        const db = await fresh(config);
        await live(db, [created()], config);
        pds(async () => {
          vi.setSystemTime(T_NEWER);
          await live(db, [newer("delete")], config);
        });
        vi.setSystemTime(T_REQUEST);
        await backfillUser(db, DID, EVENT_NSID, Infinity, config, { maxRetries: 0 });
        return state(db);
      });
      expect(outcome(end)).toEqual(correct("delete"));
      expect(end.version?.source_id).toBe("custom-stream");
    });
  });

  // ---- notifyOfUpdate (a second revisionless PDS read) against a page ----
  //
  // Neither `getRecord` nor `listRecords` returns a repository revision, so
  // two overlapping reads of one record cannot be put in order, and nothing
  // redelivers a notify. A page therefore replaces a notify observation it
  // finds, as it always has, and a notify that lands later replaces the page.
  // Only commits from the ordered live source are kept over a page. Times are
  // offsets from T0.

  const NOTIFY_CONFIG = resolveConfig({ ...(SIM_CONFIG as any), notify: true, _resolved: undefined });
  const T0 = T_CREATE;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const pageOf = (value: unknown, cid: string) => json({ records: [{ uri: URI, cid, value }] });
  const recordOf = (value: unknown, cid: string) => json({ uri: URI, cid, value });
  const notFound = () => json({ error: "RecordNotFound" }, 400);
  /** A PDS whose two endpoints are scripted separately. Each handler runs at
   * the moment the PDS reads and returns when the response arrives. */
  const twoReads = (handlers: { getRecord: () => Promise<Response>; listRecords: () => Promise<Response> }) => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const method = url.pathname.split(".").pop() as "getRecord" | "listRecords";
      if (url.hostname !== "pds.test" || !handlers[method]) throw new Error(`unexpected network request in test: ${url}`);
      calls.push(method);
      return handlers[method]();
    });
    return calls;
  };
  const notify = async (db: Database) => {
    const response = await createApp(db, NOTIFY_CONFIG).request("/xrpc/com.example.notifyOfUpdate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uri: URI }),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  const backfillAt = (db: Database, ms: number) => {
    vi.setSystemTime(T0 + ms);
    return backfillUser(db, DID, EVENT_NSID, Infinity, NOTIFY_CONFIG, { maxRetries: 0 });
  };
  const updateAt = (ms: number) => commit(20, T0 + ms, "update", REV_NEWER, V2, "cid-v2");
  const yieldTwice = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const seen = (s: State) => ({ visible: s.visible, name: s.name, source: s.version?.source_id });

  describe("N1: a stale notify lands while a fresher page is in flight", () => {
    // +1000 notify reads V1. +1100 the record is updated to V2. +1150 backfill
    // requests the page, which reads V2. +1200 the notify response arrives and
    // commits V1. +1300 the page arrives. +3000 live delivers the update.
    const get = scenario(async () => {
      const db = await fresh(NOTIFY_CONFIG);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let pending!: Promise<{ status: number; body: any }>;
      let mid: State | undefined;
      const calls = twoReads({
        getRecord: async () => {
          const response = recordOf(V1, "cid-v1");
          await gate;
          vi.setSystemTime(T0 + 1200);
          return response;
        },
        listRecords: async () => {
          const response = pageOf(V2, "cid-v2");
          release();
          await pending;
          mid = await state(db);
          vi.setSystemTime(T0 + 1300);
          return response;
        },
      });
      vi.setSystemTime(T0 + 1000);
      pending = notify(db);
      await yieldTwice();
      await backfillAt(db, 1150);
      const afterPage = await state(db);
      vi.setSystemTime(T0 + 3000);
      await live(db, [updateAt(1100)], NOTIFY_CONFIG);
      return { calls, notified: await pending, mid, afterPage, end: await state(db) };
    });

    it("scenario ran: the notify committed the older value while the page was in flight", () => {
      const { calls, notified, mid, afterPage, end } = get();
      expect(calls).toEqual(["getRecord", "listRecords"]);
      expect(notified.status).toBe(200);
      expect(seen(mid!)).toEqual({ visible: true, name: V1.name, source: "pds-notify" });
      expect(afterPage.backfillCompleted).toBe(1);
      expect(end.cursor).toBe(20);
    });

    it("the page replaces it", () => {
      expect(seen(get().afterPage)).toEqual({ visible: true, name: V2.name, source: "pds-backfill" });
    });

    // The page was read after the commit and is stamped after it, so the
    // commit is a replay of what the page already holds.
    it("the live commit that follows leaves the newer value in place", () => {
      const { end } = get();
      expect(seen(end)).toEqual({ visible: true, name: V2.name, source: "pds-backfill" });
      expect(end.cursor).toBe(20);
    });
  });

  describe("N2: a newer notify after the page committed", () => {
    // +1000 page requested, reads V1, arrives +1100. +1200 update to V2.
    // +1300 notify reads V2, arrives +1400. +3000 live delivers the update.
    const get = scenario(async () => {
      const db = await fresh(NOTIFY_CONFIG);
      twoReads({
        listRecords: async () => {
          const response = pageOf(V1, "cid-v1");
          vi.setSystemTime(T0 + 1100);
          return response;
        },
        getRecord: async () => {
          const response = recordOf(V2, "cid-v2");
          vi.setSystemTime(T0 + 1400);
          return response;
        },
      });
      await backfillAt(db, 1000);
      const afterPage = await state(db);
      vi.setSystemTime(T0 + 1300);
      const notified = await notify(db);
      const afterNotify = await state(db);
      vi.setSystemTime(T0 + 3000);
      await live(db, [updateAt(1200)], NOTIFY_CONFIG);
      return { afterPage, notified, afterNotify, end: await state(db) };
    });

    it("scenario ran: the page committed the older value first", () => {
      const { afterPage, notified } = get();
      expect(seen(afterPage)).toEqual({ visible: true, name: V1.name, source: "pds-backfill" });
      expect(notified.status).toBe(200);
    });

    it("the notify replaces the page, and the same commit from live changes nothing", () => {
      const { afterNotify, end } = get();
      expect(seen(afterNotify)).toEqual({ visible: true, name: V2.name, source: "pds-notify" });
      expect(end.name).toBe(V2.name);
      expect(end.cursor).toBe(20);
    });
  });

  describe("N3: a newer notify lands while an older page is in flight", () => {
    // +1000 page requested, reads V1. +1100 update to V2. +1150 notify reads
    // V2, arrives +1200. +1300 the page arrives. +3000 live delivers the update.
    const get = scenario(async () => {
      const db = await fresh(NOTIFY_CONFIG);
      let mid: State | undefined;
      twoReads({
        getRecord: async () => {
          const response = recordOf(V2, "cid-v2");
          vi.setSystemTime(T0 + 1200);
          return response;
        },
        listRecords: async () => {
          const response = pageOf(V1, "cid-v1");
          vi.setSystemTime(T0 + 1150);
          await notify(db);
          mid = await state(db);
          vi.setSystemTime(T0 + 1300);
          return response;
        },
      });
      await backfillAt(db, 1000);
      const afterPage = await state(db);
      vi.setSystemTime(T0 + 3000);
      await live(db, [updateAt(1100)], NOTIFY_CONFIG);
      return { mid, afterPage, end: await state(db) };
    });

    it("scenario ran: the notify committed the newer value while the page was in flight", () => {
      const { mid, afterPage } = get();
      expect(seen(mid!)).toEqual({ visible: true, name: V2.name, source: "pds-notify" });
      expect(afterPage.backfillCompleted).toBe(1);
    });

    // Known limit, unchanged from before the ordering fix. The page cannot
    // tell this notify from the stale one in N1, and replaces both.
    it.fails("known limit: the newer value stays until live delivers the commit", () => {
      expect(get().afterPage.name).toBe(V2.name);
    });

    it("the live commit that follows restores the newer value", () => {
      expect(outcome(get().end)).toEqual(correct("update"));
    });
  });

  describe("N4: a stale notify arrives after a fresher page committed", () => {
    // +1000 notify reads V1. +1100 update to V2. +1150 page requested, reads
    // V2, arrives +1300. +1400 the notify response arrives. +3000 live
    // delivers the update.
    const get = scenario(async () => {
      const db = await fresh(NOTIFY_CONFIG);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      twoReads({
        getRecord: async () => {
          const response = recordOf(V1, "cid-v1");
          await gate;
          vi.setSystemTime(T0 + 1400);
          return response;
        },
        listRecords: async () => {
          const response = pageOf(V2, "cid-v2");
          vi.setSystemTime(T0 + 1300);
          return response;
        },
      });
      vi.setSystemTime(T0 + 1000);
      const pending = notify(db);
      await yieldTwice();
      await backfillAt(db, 1150);
      const afterPage = await state(db);
      release();
      const notified = await pending;
      const afterNotify = await state(db);
      vi.setSystemTime(T0 + 3000);
      await live(db, [updateAt(1100)], NOTIFY_CONFIG);
      return { afterPage, notified, afterNotify, end: await state(db) };
    });

    it("scenario ran: the page committed the newer value before the notify response arrived", () => {
      const { afterPage, notified, end } = get();
      expect(seen(afterPage)).toEqual({ visible: true, name: V2.name, source: "pds-backfill" });
      expect(notified.status).toBe(200);
      expect(end.cursor).toBe(20);
    });

    // Known limit of the notify route, unchanged from before the ordering
    // fix and not caused by backfill: a notify is stamped with the time its
    // response arrived, so a slow one outranks the page and the live commit.
    it.fails("known limit (notify route): the stale notify does not replace the page", () => {
      expect(get().afterNotify.name).toBe(V2.name);
    });

    it.fails("known limit (notify route): the live commit that follows is applied", () => {
      expect(outcome(get().end)).toEqual(correct("update"));
    });
  });

  describe("N5: notify tombstones and a page", () => {
    it("a page requested after a notify tombstone was stored replaces it (repair)", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(T0);
        const db = await fresh(NOTIFY_CONFIG);
        await live(db, [created()], NOTIFY_CONFIG);
        twoReads({
          getRecord: async () => {
            vi.setSystemTime(T0 + 1100);
            return notFound();
          },
          // The record was created again before this read.
          listRecords: async () => {
            const response = pageOf(V2, "cid-v2");
            vi.setSystemTime(T0 + 2100);
            return response;
          },
        });
        vi.setSystemTime(T0 + 1000);
        expect((await notify(db)).body.deleted).toBe(1);
        expect((await state(db)).version).toMatchObject({ operation: "delete", source_id: "pds-notify" });
        await backfillAt(db, 2000);
        expect(seen(await state(db))).toEqual({ visible: true, name: V2.name, source: "pds-backfill" });
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    });

    it("a notify that finds the record gone after the page committed removes it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(T0);
        const db = await fresh(NOTIFY_CONFIG);
        twoReads({
          listRecords: async () => {
            const response = pageOf(V1, "cid-v1");
            vi.setSystemTime(T0 + 1100);
            return response;
          },
          getRecord: async () => {
            vi.setSystemTime(T0 + 1400);
            return notFound();
          },
        });
        await backfillAt(db, 1000);
        expect((await state(db)).visible).toBe(true);
        vi.setSystemTime(T0 + 1300);
        expect((await notify(db)).body.deleted).toBe(1);
        const end = await state(db);
        expect(end.visible).toBe(false);
        expect(end.version).toMatchObject({ operation: "delete", source_id: "pds-notify" });
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    });
  });
});
