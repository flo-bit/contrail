import { afterEach, describe, expect, it, vi } from "vitest";

// The handoff of the follower backfill, on its own and on both databases: the
// markers a batch saves, and the drain that runs after a cycle has saved.

import { initSchema, resolveConfig, type Database, type Statement } from "../src/index";
import {
  drainPendingFollowerBackfills,
  followerBackfillEnabled,
  pendingFollowerBackfillStatements,
} from "../src/core/constellation";
import { createTestDb } from "./helpers";

const RAW = {
  namespace: "com.example",
  profiles: [],
  constellation: { enabled: true },
  collections: {
    event: { collection: "com.example.event" },
    follow: { collection: "app.bsky.graph.follow", discover: false },
  },
  feeds: { home: { targets: ["event"] } },
  logger: { log() {}, warn() {}, error() {} },
};
const config = resolveConfig(RAW);
const actor = (n: number) => `did:plc:${String(n).padStart(24, "a")}`;
const FOLLOWER = "did:plc:followerfollowerfollower";
const markers = async (db: Database) =>
  (await db.prepare("SELECT key, value FROM _contrail_meta WHERE key LIKE 'follower-backfill:%' ORDER BY key").all<{ key: string; value: string }>()).results;
const follows = async (db: Database) =>
  Number((await db.prepare("SELECT COUNT(*) AS n FROM records_follow").first<{ n: number }>())!.n);

/** `actors` that ingestion made known and marked, and one known follower. */
async function start(actors: number, configured: typeof config = config) {
  const db = createTestDb();
  await initSchema(db, configured);
  // A marker is no proof of eligibility: the actor has to be known here.
  for (let n = 0; n < actors; n += 50) {
    const chunk = Array.from({ length: Math.min(50, actors - n) }, (_, k) => actor(n + k));
    await db
      .prepare(`INSERT INTO identities (did, resolved_at) VALUES ${chunk.map(() => "(?, 0)").join(", ")}`)
      .bind(...chunk)
      .run();
  }
  await db
    .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, 'f.test', 'https://pds.test', ?)")
    .bind(FOLLOWER, Date.now())
    .run();
  // Other keys of the table on both sides of the markers.
  await db.batch([
    db.prepare("INSERT INTO _contrail_meta (key, value) VALUES ('follower-backfil', 'before')"),
    db.prepare("INSERT INTO _contrail_meta (key, value) VALUES ('follower-backfill;x', 'after')"),
    db.prepare("INSERT INTO _contrail_meta (key, value) VALUES ('profile-miss:at://x', '1')"),
    ...pendingFollowerBackfillStatements(db, Array.from({ length: actors }, (_, n) => actor(n))),
  ]);
  return db;
}

/** Two pages an actor, one follow by the known follower on each. */
function constellation(fail: () => boolean) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: unknown) => {
    const params = new URL(String(input)).searchParams;
    const subject = params.get("subject")!;
    const page = Number(params.get("cursor") ?? 0);
    asked.push(`${subject.slice(-3)}/${page}`);
    if (fail()) return new Response("down", { status: 503 });
    const n = Number(subject.replace(/\D/g, "")) || 0;
    return Response.json({
      links: [{ did: FOLLOWER, rkey: `3lmb45${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + Math.floor(n / 26))}${page === 0 ? "a" : "b"}2222` }],
      ...(page === 0 ? { cursor: "1" } : {}),
    });
  });
  return asked;
}

describe("follower backfill handoff", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("is on with feeds, a follow collection and Constellation", () => {
    expect(followerBackfillEnabled(config)).toBe(true);
    expect(followerBackfillEnabled({ ...config, constellation: false })).toBe(false);
    expect(followerBackfillEnabled({ ...config, feeds: undefined })).toBe(false);
  });

  it("marks an actor once, and keeps the page a marker has reached", async () => {
    const db = await start(1);
    await db.prepare("UPDATE _contrail_meta SET value = ? WHERE key = ?").bind('{"cursor":"1"}', `follower-backfill:${actor(0)}`).run();
    await db.batch(pendingFollowerBackfillStatements(db, [actor(0), "not-a-did"]));
    expect(await markers(db)).toEqual([{ key: `follower-backfill:${actor(0)}`, value: '{"cursor":"1"}' }]);
  });

  it("drains more markers than one slice holds, and only its own keys", async () => {
    const db = await start(230);
    const asked = constellation(() => false);
    const result = await drainPendingFollowerBackfills(db, config, Date.now() + 60_000);
    expect(result).toMatchObject({ completed: 230, deferred: 0, failures: 0, inserted: 460 });
    expect(asked).toHaveLength(460);
    expect(await markers(db)).toEqual([]);
    expect(await follows(db)).toBe(460);
    expect(
      (await db.prepare("SELECT key FROM _contrail_meta WHERE key IN ('follower-backfil', 'follower-backfill;x', 'profile-miss:at://x') ORDER BY key").all()).results,
    ).toHaveLength(3);
  });

  it("does nothing after the deadline", async () => {
    const db = await start(5);
    const asked = constellation(() => false);
    expect(await drainPendingFollowerBackfills(db, config, Date.now() - 1)).toMatchObject({ completed: 0, deferred: 0 });
    expect(asked).toEqual([]);
    expect(await markers(db)).toHaveLength(5);
  });

  it("an outage: stops after three failures in a row, waits longer each time, keeps every marker, and recovers", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-25T00:00:00Z") });
    const T0 = Date.now();
    const db = await start(12);
    let down = true;
    const asked = constellation(() => down);

    // Four at a time: the ones that were open when the third failure came in.
    const first = await drainPendingFollowerBackfills(db, config, T0 + 60_000);
    expect(first.completed).toBe(0);
    expect(first.failures).toBeGreaterThanOrEqual(3);
    expect(first.failures).toBeLessThanOrEqual(6);
    expect(await markers(db)).toHaveLength(12);
    const waits = (await markers(db)).map((row) => JSON.parse(row.value)).filter((value) => value.retryAt);
    expect(waits).toHaveLength(first.failures);
    for (const value of waits) expect(value).toEqual({ attempts: 1, retryAt: T0 + 60_000 });

    // Right away again: those that failed are not asked, the ones behind them are.
    const before = asked.length;
    await drainPendingFollowerBackfills(db, config, T0 + 60_000);
    expect(asked.length).toBeGreaterThan(before);
    expect(new Set(asked.slice(before)).size).toBe(asked.length - before);
    expect(asked.slice(0, before).some((entry) => asked.slice(before).includes(entry))).toBe(false);

    // A day of it, one run a minute. No marker goes, and the wait is half an
    // hour at most, so an actor is asked some 50 times a day, not 1,440.
    for (let minute = 1; minute <= 24 * 60; minute++) {
      vi.setSystemTime(T0 + minute * 60_000);
      await drainPendingFollowerBackfills(db, config, Date.now() + 50_000);
    }
    expect(await markers(db)).toHaveLength(12);
    expect(await follows(db)).toBe(0);
    const perActor = asked.filter((entry) => entry.startsWith(actor(0).slice(-3))).length;
    expect(perActor).toBeGreaterThan(40);
    expect(perActor).toBeLessThan(70);
    for (const row of await markers(db)) {
      expect(JSON.parse(row.value).retryAt - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    }

    // The service is back: within half an hour every actor has its followers.
    down = false;
    for (let minute = 1; minute <= 31; minute++) {
      vi.setSystemTime(T0 + (24 * 60 + minute) * 60_000);
      await drainPendingFollowerBackfills(db, config, Date.now() + 50_000);
    }
    expect(await markers(db)).toEqual([]);
    expect(await follows(db)).toBe(24);
  });

  it("a failure on a later page keeps that page, and the count of failures starts over after progress", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-25T00:00:00Z") });
    const db = await start(1);
    let calls = 0;
    const asked = constellation(() => ++calls === 2);
    expect(await drainPendingFollowerBackfills(db, config, Date.now() + 50_000)).toMatchObject({
      completed: 0, deferred: 1, failures: 1, inserted: 1,
    });
    expect(JSON.parse((await markers(db))[0]!.value)).toEqual({ cursor: "1", attempts: 1, retryAt: Date.now() + 60_000 });
    vi.setSystemTime(Date.now() + 61_000);
    expect(await drainPendingFollowerBackfills(db, config, Date.now() + 50_000)).toMatchObject({ completed: 1, inserted: 1 });
    expect(asked.map((entry) => entry.split("/")[1])).toEqual(["0", "1", "1"]);
    expect(await follows(db)).toBe(2);
  });

  // Found in review of 04f510d. Each of these failed there.
  describe("review of 04f510d", () => {
    const T0 = Date.parse("2026-12-25T00:00:00Z");
    const key = (n: number) => `follower-backfill:${actor(n)}`;
    const value = async (db: Database, n: number) => {
      const row = await db.prepare("SELECT value FROM _contrail_meta WHERE key = ?").bind(key(n)).first<{ value: string }>();
      return row ? JSON.parse(row.value) : null;
    };
    const rkey = (n: number) => `3lmb45${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + Math.floor(n / 26))}a2222`;
    const page = (n: number, cursor?: string) =>
      Response.json({ links: [{ did: FOLLOWER, rkey: rkey(n) }], ...(cursor ? { cursor } : {}) });
    /** Every call of `db` goes through `gate` first. */
    function gated(inner: Database, gate: (sql: string, kind: "read" | "write") => void): Database {
      const raw = new WeakMap<object, Statement>();
      const wrap = (statement: Statement, sql: string): Statement => {
        const wrapped: Statement = {
          bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
          run: async () => (gate(sql, "write"), statement.run()),
          all: async <T,>() => (gate(sql, "read"), statement.all<T>()),
          first: async <T,>() => (gate(sql, "read"), statement.first<T>()),
        };
        raw.set(wrapped, statement);
        return wrapped;
      };
      return {
        dialect: inner.dialect,
        prepare: (sql) => wrap(inner.prepare(sql), sql),
        batch: async (statements) => (gate("batch", "write"), inner.batch(statements.map((s) => raw.get(s)!))),
      };
    }

    it("2: a database that fails on the second page every run still moves on, and no page is asked for again once stored", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const inner = await start(1);
      let refuse = false;
      const db = gated(inner, () => {
        if (refuse) throw new Error("database refused");
      });
      const asked: string[] = [];
      vi.stubGlobal("fetch", async (input: unknown) => {
        const cursor = new URL(String(input)).searchParams.get("cursor") ?? "0";
        asked.push(cursor);
        // From the answer for page 1 on, every database call fails.
        if (cursor === "1") refuse = true;
        return page(Number(cursor), cursor === "0" ? "1" : cursor === "1" ? "2" : undefined);
      });
      for (let run = 0; run < 3; run++) {
        refuse = false;
        vi.setSystemTime(T0 + run * 40 * 60_000);
        const result = await drainPendingFollowerBackfills(db, config, Date.now() + 50_000);
        expect(result.completed).toBe(0);
        expect(result.errors.join(" ")).toContain("database refused");
      }
      // Page 0 was stored and its progress saved in the first run. It is not
      // asked for again: 04f510d asked 0,1,0,1,0,1.
      expect(asked).toEqual(["0", "1", "1", "1"]);
      expect(await follows(inner)).toBe(1);
      expect(await value(inner, 0)).toMatchObject({ cursor: "1" });

      // The page that failed is never passed over.
      refuse = false;
      vi.setSystemTime(T0 + 200 * 60_000);
      const asked2 = asked.length;
      vi.stubGlobal("fetch", async (input: unknown) => {
        const cursor = new URL(String(input)).searchParams.get("cursor") ?? "0";
        asked.push(cursor);
        return page(Number(cursor), cursor === "1" ? "2" : undefined);
      });
      expect(await drainPendingFollowerBackfills(db, config, Date.now() + 50_000)).toMatchObject({ completed: 1 });
      expect(asked.slice(asked2)).toEqual(["1", "2"]);
      expect(await follows(inner)).toBe(3);
      expect(await markers(inner)).toEqual([]);
    });

    it("2: progress is saved after every page, also when a later page of the same run fails", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const db = await start(1);
      vi.stubGlobal("fetch", async (input: unknown) => {
        const cursor = Number(new URL(String(input)).searchParams.get("cursor") ?? 0);
        return cursor === 3 ? new Response("down", { status: 503 }) : page(cursor, String(cursor + 1));
      });
      await drainPendingFollowerBackfills(db, config, Date.now() + 50_000);
      expect(await value(db, 0)).toEqual({ cursor: "3", attempts: 1, retryAt: Date.now() + 60_000 });
      expect(await follows(db)).toBe(3);
    });

    it("3: markers behind subjects that are cut off at the deadline get their turn", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const db = await start(6);
      const asked: number[] = [];
      let deadline = 0;
      vi.stubGlobal("fetch", async (input: unknown) => {
        const n = Number(new URL(String(input)).searchParams.get("subject")!.replace(/\D/g, "")) || 0;
        asked.push(n);
        if (n >= 4) return Response.json({ links: [] });
        // The first four never answer: cut off when the deadline comes.
        await new Promise((resolve) => setImmediate(resolve));
        vi.setSystemTime(Math.max(Date.now(), deadline));
        throw new Error("aborted");
      });
      for (let tick = 0; tick < 10; tick++) {
        vi.setSystemTime(T0 + tick * 60_000);
        deadline = Date.now() + 10_000;
        const result = await drainPendingFollowerBackfills(db, config, deadline);
        // A request cut off by the deadline is no failure of the service.
        expect(result.failures).toBe(0);
      }
      // 04f510d asked only the first four, ten times.
      expect(new Set(asked)).toEqual(new Set([0, 1, 2, 3, 4, 5]));
      expect((await markers(db)).map((row) => row.key)).toEqual([key(0), key(1), key(2), key(3)]);
      // And the four that hang are still asked, each in its turn.
      for (const n of [0, 1, 2, 3]) expect(asked.filter((entry) => entry === n).length).toBeGreaterThanOrEqual(4);
    });

    it("3: where a run got to is saved before it asks, so a run that is killed does not start over either", async () => {
      const db = await start(9);
      const asked: number[] = [];
      vi.stubGlobal("fetch", async (input: unknown) => {
        asked.push(Number(new URL(String(input)).searchParams.get("subject")!.replace(/\D/g, "")) || 0);
        // Never answers, and the run is never awaited: a killed invocation.
        return new Promise<Response>(() => {});
      });
      void drainPendingFollowerBackfills(db, config, Date.now() + 60_000);
      await vi.waitFor(() => expect(asked).toEqual([0, 1, 2, 3]));
      const second: number[] = [];
      vi.stubGlobal("fetch", async (input: unknown) => {
        second.push(Number(new URL(String(input)).searchParams.get("subject")!.replace(/\D/g, "")) || 0);
        return Response.json({ links: [] });
      });
      await drainPendingFollowerBackfills(db, config, Date.now() + 60_000);
      // After the four the first run started, then around to them.
      expect(second).toEqual([4, 5, 6, 7, 8, 0, 1, 2, 3]);
    });

    it("4a: a run that is late does not write over what a newer one saved", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: T0 });
      const db = await start(1);
      let release!: (response: Response) => void;
      let calls = 0;
      vi.stubGlobal("fetch", async (input: unknown) => {
        const cursor = new URL(String(input)).searchParams.get("cursor");
        calls++;
        // The first run's request for the first page hangs.
        if (calls === 1) return new Promise<Response>((resolve) => (release = resolve));
        return cursor === null ? page(0, "next") : new Response("down", { status: 503 });
      });
      const older = drainPendingFollowerBackfills(db, config, Date.now() + 50_000);
      await vi.waitFor(() => expect(calls).toBe(1));
      // A second run stores the first page, and fails on the next.
      await drainPendingFollowerBackfills(db, config, Date.now() + 50_000);
      const newer = await value(db, 0);
      expect(newer).toMatchObject({ cursor: "next", attempts: 1 });

      release(new Response("down", { status: 503 }));
      await older;
      // 04f510d: the older run wrote its own state, and the cursor was gone.
      expect(await value(db, 0)).toEqual(newer);
      expect(await follows(db)).toBe(1);
    });

    it("4a: nor does it delete a marker another run has moved on", async () => {
      const db = await start(1);
      let release!: (response: Response) => void;
      let calls = 0;
      vi.stubGlobal("fetch", async () => {
        if (++calls === 1) return new Promise<Response>((resolve) => (release = resolve));
        return page(0, "next");
      });
      const older = drainPendingFollowerBackfills(db, config, Date.now() + 50_000);
      await vi.waitFor(() => expect(calls).toBe(1));
      await db.prepare("UPDATE _contrail_meta SET value = ? WHERE key = ?").bind('{"cursor":"later"}', key(0)).run();
      // The older run finds no further page, and would delete the marker.
      release(Response.json({ links: [] }));
      await older;
      expect(await value(db, 0)).toEqual({ cursor: "later" });
    });

    it("4b: a database error ends the run only when every request it started has ended, and it starts no more", async () => {
      const inner = await start(8);
      let failed = false;
      const db = gated(inner, (sql) => {
        if (!failed && /^DELETE FROM _contrail_meta/.test(sql)) {
          failed = true;
          throw new Error("delete refused");
        }
      });
      const started: number[] = [];
      const held: Array<(response: Response) => void> = [];
      vi.stubGlobal("fetch", async (input: unknown) => {
        const n = Number(new URL(String(input)).searchParams.get("subject")!.replace(/\D/g, "")) || 0;
        started.push(n);
        // The first answers at once, and its marker cannot be deleted. Its
        // siblings are waiting for their answers.
        if (n === 0) return Response.json({ links: [] });
        return new Promise<Response>((resolve) => held.push(resolve));
      });
      let settled = false;
      const run = drainPendingFollowerBackfills(db, config, Date.now() + 50_000).finally(() => (settled = true));
      await vi.waitFor(() => expect(failed && held.length === 3).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      // 04f510d had rejected by now, with three requests open.
      expect(settled).toBe(false);
      expect(started).toEqual([0, 1, 2, 3]);

      for (const answer of held) answer(Response.json({ links: [] }));
      const result = await run;
      expect(result.errors.join(" ")).toContain("delete refused");
      // The three finish. Nothing new was started: 04f510d went on to six.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(started).toEqual([0, 1, 2, 3]);
      expect(result.completed).toBe(3);
      expect((await markers(inner)).map((row) => row.key)).toEqual([key(0), key(4), key(5), key(6), key(7)]);
    });

    describe("5: a marker is no proof that its actor is still wanted", () => {
      const RAW_DEPENDENT = {
        ...RAW,
        collections: {
          event: { collection: "com.example.event" },
          follow: { collection: "app.bsky.graph.follow", discover: false, subjectField: "subject" },
        },
      };
      const dependent = resolveConfig(RAW_DEPENDENT);
      const fetches = () => {
        const asked: string[] = [];
        vi.stubGlobal("fetch", async (input: unknown) => {
          asked.push(String(input));
          return page(0);
        });
        return asked;
      };

      it("excluded by DID since: not asked, nothing stored, marker gone", async () => {
        const excluding = resolveConfig({ ...RAW_DEPENDENT, excludeRepos: { dids: [actor(0)] } });
        const db = await start(1, excluding);
        // As the review seeded it: no row for the subject either.
        await db.prepare("DELETE FROM identities WHERE did = ?").bind(actor(0)).run();
        const asked = fetches();
        expect(await drainPendingFollowerBackfills(db, excluding, Date.now() + 50_000)).toMatchObject({
          retired: 1, completed: 0, inserted: 0,
        });
        expect(asked).toEqual([]);
        expect(await follows(db)).toBe(0);
        expect(await markers(db)).toEqual([]);
        expect(await db.prepare("SELECT 1 FROM identities WHERE did = ?").bind(actor(0)).first()).toBeNull();
      });

      it("excluded by DID, with its identity still there: the same", async () => {
        const excluding = resolveConfig({ ...RAW_DEPENDENT, excludeRepos: { dids: [actor(0)] } });
        const db = await start(1, excluding);
        const asked = fetches();
        expect(await drainPendingFollowerBackfills(db, excluding, Date.now() + 50_000)).toMatchObject({ retired: 1 });
        expect(asked).toEqual([]);
        expect(await follows(db)).toBe(0);
      });

      it("on a PDS that is excluded now, from what is saved: the same, without a lookup", async () => {
        const excluding = resolveConfig({ ...RAW_DEPENDENT, excludeRepos: { pds: ["gone.test"] } });
        const db = await start(1, excluding);
        await db.prepare("UPDATE identities SET pds = 'https://gone.test', resolved_at = ? WHERE did = ?").bind(Date.now(), actor(0)).run();
        const asked = fetches();
        expect(await drainPendingFollowerBackfills(db, excluding, Date.now() + 50_000)).toMatchObject({ retired: 1 });
        expect(asked).toEqual([]);
        expect(await follows(db)).toBe(0);
      });

      it("not known here any more: not asked, and not made known", async () => {
        const db = await start(1, dependent);
        await db.prepare("DELETE FROM identities WHERE did = ?").bind(actor(0)).run();
        const asked = fetches();
        expect(await drainPendingFollowerBackfills(db, dependent, Date.now() + 50_000)).toMatchObject({ retired: 1 });
        expect(asked).toEqual([]);
        expect(await follows(db)).toBe(0);
        expect(await markers(db)).toEqual([]);
      });

      it("removed while the request was open: the answer is not stored", async () => {
        const db = await start(1, dependent);
        vi.stubGlobal("fetch", async () => {
          await db.prepare("DELETE FROM identities WHERE did = ?").bind(actor(0)).run();
          return page(0, "1");
        });
        expect(await drainPendingFollowerBackfills(db, dependent, Date.now() + 50_000)).toMatchObject({
          retired: 1, inserted: 0,
        });
        expect(await follows(db)).toBe(0);
        expect(await markers(db)).toEqual([]);
      });

      it("known by a record only, without an identity: still eligible", async () => {
        const db = await start(1, dependent);
        await db.prepare("DELETE FROM identities WHERE did = ?").bind(actor(0)).run();
        await db
          .prepare("INSERT INTO records_event (uri, did, rkey, record, time_us, indexed_at) VALUES (?, ?, 'e1', '{}', 1, 1)")
          .bind(`at://${actor(0)}/com.example.event/e1`, actor(0))
          .run();
        fetches();
        expect(await drainPendingFollowerBackfills(db, dependent, Date.now() + 50_000)).toMatchObject({
          completed: 1, retired: 0, inserted: 1,
        });
      });

      it("an account that is inactive is not one that is gone: its followers are stored", async () => {
        const db = await start(1, dependent);
        await db
          .prepare("INSERT INTO account_state (did, active, status, source, time_us, cursor) VALUES (?, 0, 'deactivated', 'jetstream', 1, 1)")
          .bind(actor(0))
          .run();
        fetches();
        expect(await drainPendingFollowerBackfills(db, dependent, Date.now() + 50_000)).toMatchObject({
          completed: 1, retired: 0, inserted: 1,
        });
        expect(await follows(db)).toBe(1);
      });
    });

    it("a request that is open at the deadline is aborted then, on the real clock", async () => {
      const db = await start(5);
      let aborted = 0;
      vi.stubGlobal("fetch", (_input: unknown, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => {
            aborted++;
            reject(init!.signal!.reason);
          });
        }),
      );
      const started = Date.now();
      const result = await drainPendingFollowerBackfills(db, config, started + 300);
      expect(Date.now() - started).toBeGreaterThanOrEqual(290);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(aborted).toBe(4);
      // Cut off, not failed: no wait is set, and the markers are as they were.
      expect(result).toMatchObject({ completed: 0, failures: 0, deferred: 5 });
      expect((await markers(db)).map((row) => row.value)).toEqual(Array(5).fill("{}"));
    });

    it("with a PDS rule, the lookups for followers of a page end with the deadline and share its allowance", async () => {
      const excluding = resolveConfig({
        ...RAW,
        excludeRepos: { pds: ["other.test"] },
        networkOverrides: { resolver: { resolve: async () => { throw new Error("no network in tests"); } } },
      });
      const db = await start(3, excluding);
      // The follower has no PDS saved, so storing its follow needs a lookup.
      await db.prepare("UPDATE identities SET pds = NULL WHERE did = ?").bind(FOLLOWER).run();
      let lookups = 0;
      vi.stubGlobal("fetch", async (input: unknown) => {
        if (new URL(String(input)).searchParams.get("identifier")) {
          lookups++;
          return new Response("{}", { status: 404 });
        }
        return page(Number(new URL(String(input)).searchParams.get("subject")!.replace(/\D/g, "")) || 0);
      });
      const budget = { remaining: 0 };
      const result = await drainPendingFollowerBackfills(db, excluding, Date.now() + 50_000, { budget, deadline: Date.now() + 50_000 });
      // No allowance left: admitted undecided, as ingestion does, without a request.
      expect(lookups).toBe(0);
      expect(result).toMatchObject({ completed: 3, inserted: 3 });
    });
  });
});
