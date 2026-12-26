import { afterEach, describe, expect, it, vi } from "vitest";

// The handoff of the follower backfill, on its own and on both databases: the
// markers a batch saves, and the drain that runs after a cycle has saved.

import { initSchema, resolveConfig, type Database } from "../src/index";
import {
  drainPendingFollowerBackfills,
  followerBackfillEnabled,
  pendingFollowerBackfillStatements,
} from "../src/core/constellation";
import { createTestDb } from "./helpers";

const config = resolveConfig({
  namespace: "com.example",
  profiles: [],
  constellation: { enabled: true },
  collections: {
    event: { collection: "com.example.event" },
    follow: { collection: "app.bsky.graph.follow", discover: false },
  },
  feeds: { home: { targets: ["event"] } },
  logger: { log() {}, warn() {}, error() {} },
});
const actor = (n: number) => `did:plc:${String(n).padStart(24, "a")}`;
const FOLLOWER = "did:plc:followerfollowerfollower";
const markers = async (db: Database) =>
  (await db.prepare("SELECT key, value FROM _contrail_meta WHERE key LIKE 'follower-backfill:%' ORDER BY key").all<{ key: string; value: string }>()).results;
const follows = async (db: Database) =>
  Number((await db.prepare("SELECT COUNT(*) AS n FROM records_follow").first<{ n: number }>())!.n);

async function start(actors: number) {
  const db = createTestDb();
  await initSchema(db, config);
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
});
