/** A stored handle must not outlive a handle change. Jetstream `#identity`
 *  events normally carry no handle, so contrail cannot learn the new one from
 *  the stream: such an event marks the stored identity stale, and profile
 *  hydration re-resolves stale identities, and any older than a day
 *  (flo-bit/atmo-events#152: an edit link built from a handle that no longer
 *  resolved). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "./helpers";
import { Contrail } from "../src/contrail";
import {
  ingestRecords,
  initSchema,
  resolveConfig,
  resolveProfiles,
  type Database,
  type IngestEvent,
} from "../src/index";
import { __resetPdsCachesForTests, getPDS } from "../src/core/client";
import {
  __resetExclusionStateForTests,
  findExcludedRepositories,
} from "../src/core/exclusion";
import {
  HYDRATION_REFRESH_PAUSE_MS,
  IDENTITY_EVENT_SETTLE_MS,
  IDENTITY_RETRY_MS,
  MAX_HYDRATION_IDENTITY_REFRESHES,
  __resetIdentityRefreshForTests,
  refreshStaleIdentities,
} from "../src/core/identity";
import { flushIdentityUpdates } from "../src/core/live-ingest";
import type { DidDocumentResolver } from "@atcute/identity-resolver";

const PROFILE = "com.example.profile";
// The default DID resolver keeps the fetch it was built with, so a stubbed
// global fetch would not stop the PDS fallback from reaching plc.directory.
const networkOverrides = {
  resolver: {
    resolve: async () => {
      throw new Error("no DID documents in this test");
    },
  } as unknown as DidDocumentResolver,
};
const BASE = {
  namespace: "com.example",
  collections: {},
  profiles: [{ collection: PROFILE, shortName: "profile" }],
  networkOverrides,
};
const config = resolveConfig(BASE);
const DAY_MS = 24 * 60 * 60 * 1000;
const PDS = "https://pds.example";

function didFor(index: number): string {
  return `did:plc:${String(index).padStart(24, "a")}`;
}

async function seedIdentity(
  db: Database,
  did: string,
  handle: string,
  resolvedAt: number,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)",
    )
    .bind(did, handle, PDS, resolvedAt)
    .run();
}

async function seedProfile(db: Database, did: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO records_profile (uri, did, rkey, cid, record, time_us, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      `at://${did}/${PROFILE}/self`,
      did,
      "self",
      `cid-${did}`,
      JSON.stringify({ displayName: "Someone" }),
      1,
      1,
    )
    .run();
}

async function storedHandle(db: Database, did: string): Promise<string | null> {
  return (await storedIdentity(db, did))?.handle ?? null;
}

interface StoredIdentity {
  handle: string | null;
  resolved_at: number;
  refresh_at: number | null;
}

async function storedIdentity(db: Database, did: string): Promise<StoredIdentity | null> {
  return db
    .prepare("SELECT handle, resolved_at, refresh_at FROM identities WHERE did = ?")
    .bind(did)
    .first<StoredIdentity>();
}

/** Slingshot answers with `handles[did]`; every other request fails. */
function stubSlingshot(handles: Record<string, string>) {
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const identifier = url.searchParams.get("identifier");
    if (url.pathname.endsWith("resolveMiniDoc") && identifier && handles[identifier]) {
      return new Response(
        JSON.stringify({ did: identifier, handle: handles[identifier], pds: PDS }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

/** Like `stubSlingshot`, but every answer waits until `open()`, so a test can
 * act while lookups are in flight. */
function gatedSlingshot(handles: Record<string, string>) {
  const lookups: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const identifier = url.searchParams.get("identifier") ?? "";
      if (!url.pathname.endsWith("resolveMiniDoc")) return new Response("not found", { status: 404 });
      lookups.push(identifier);
      await gate;
      return handles[identifier]
        ? new Response(JSON.stringify({ did: identifier, handle: handles[identifier], pds: PDS }), {
            status: 200,
          })
        : new Response("not found", { status: 404 });
    }),
  );
  return { lookups, open: () => open() };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Count hydration's indexed reads on `db` as they complete. Patches `db` in
 * place, since refreshes are shared per `Database` object. */
function countIndexedReads(db: Database): { count: number } {
  const counter = { count: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes("identity_refresh_at")) return statement;
    const bind = statement.bind.bind(statement);
    statement.bind = (...values: unknown[]) => {
      const bound = bind(...values);
      const all = bound.all.bind(bound);
      bound.all = (async () => {
        const result = await all();
        counter.count++;
        return result;
      }) as typeof bound.all;
      return bound;
    };
    return statement;
  };
  return counter;
}
const failOnError = (_chunk: unknown, error: unknown) => {
  throw error;
};

function slingshotLookups(fetcher: ReturnType<typeof stubSlingshot>): string[] {
  return fetcher.mock.calls
    .map(([input]) => new URL(String(input)))
    .filter((url) => url.pathname.endsWith("resolveMiniDoc"))
    .map((url) => url.searchParams.get("identifier") ?? "");
}

let db: Database;

beforeEach(async () => {
  __resetPdsCachesForTests();
  __resetIdentityRefreshForTests();
  db = createTestDb();
  await initSchema(db, config);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __resetPdsCachesForTests();
  __resetIdentityRefreshForTests();
});

describe("profile hydration refreshes stale handles", () => {
  it("re-resolves a handle stored more than a day ago and returns the new one", async () => {
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    const fetcher = stubSlingshot({ [did]: "new.example.com" });

    const profiles = await resolveProfiles(db, config, [did]);

    expect(profiles[did]?.[0]?.handle).toBe("new.example.com");
    expect(await storedHandle(db, did)).toBe("new.example.com");
    expect(slingshotLookups(fetcher)).toEqual([did]);
  });

  it("keeps a fresh stored handle without a network request", async () => {
    const did = didFor(0);
    await seedIdentity(db, did, "fresh.test", Date.now() - DAY_MS / 2);
    await seedProfile(db, did);
    const fetcher = stubSlingshot({ [did]: "other.test" });

    const profiles = await resolveProfiles(db, config, [did]);

    expect(profiles[did]?.[0]?.handle).toBe("fresh.test");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("answers indexedOnly reads from the stored handle, with no network request", async () => {
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    const fetcher = stubSlingshot({ [did]: "new.example.com" });

    const profiles = await resolveProfiles(db, config, [did], { indexedOnly: true });

    expect(profiles[did]?.[0]?.handle).toBe("old.bsky.social");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps the stored handle when the lookup fails, and retries within the hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    const fetcher = stubSlingshot({});

    const profiles = await resolveProfiles(db, config, [did]);

    expect(profiles[did]?.[0]?.handle).toBe("old.bsky.social");
    expect(await storedHandle(db, did)).toBe("old.bsky.social");
    expect(slingshotLookups(fetcher)).toEqual([did]);

    fetcher.mockClear();
    vi.setSystemTime(Date.now() + IDENTITY_RETRY_MS - 60_000);
    await resolveProfiles(db, config, [did]);
    expect(slingshotLookups(fetcher)).toEqual([]);

    vi.setSystemTime(Date.now() + 2 * 60_000);
    await resolveProfiles(db, config, [did]);
    expect(slingshotLookups(fetcher)).toEqual([did]);
  });

  it("settles handle.invalid for a day, like any handle the resolver returns", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    stubSlingshot({ [did]: "handle.invalid" });

    const profiles = await resolveProfiles(db, config, [did]);

    // Apps link by DID for handle.invalid; the old handle no longer resolves.
    expect(profiles[did]?.[0]?.handle).toBe("handle.invalid");
    expect(await storedIdentity(db, did)).toEqual({
      handle: "handle.invalid",
      resolved_at: Date.now(),
      refresh_at: null,
    });
  });

  it("retries a failed ingest refresh within the hour too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    const resolvedAt = Date.now() - 2 * DAY_MS;
    await seedIdentity(db, did, "old.bsky.social", resolvedAt);
    stubSlingshot({});

    await refreshStaleIdentities(db, [did], config);

    // A failed lookup says nothing about the PDS, so the time it was last
    // resolved (which excludeRepos.pds reads) stays.
    expect(await storedIdentity(db, did)).toEqual({
      handle: "old.bsky.social",
      resolved_at: resolvedAt,
      refresh_at: Date.now() + IDENTITY_RETRY_MS,
    });
  });

  it("keeps lookups for two databases apart", async () => {
    const did = didFor(0);
    const other = createTestDb();
    await initSchema(other, config);
    for (const each of [db, other]) {
      await seedIdentity(each, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
      await seedProfile(each, did);
    }
    stubSlingshot({ [did]: "new.example.com" });

    await Promise.all([
      resolveProfiles(db, config, [did]),
      resolveProfiles(other, config, [did]),
    ]);

    expect(await storedHandle(db, did)).toBe("new.example.com");
    expect(await storedHandle(other, did)).toBe("new.example.com");
  });

  it("shares one lookup between concurrent reads of the same identity", async () => {
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    const slingshot = gatedSlingshot({ [did]: "new.example.com" });
    const reads = countIndexedReads(db);

    const first = resolveProfiles(db, config, [did]);
    await vi.waitFor(() => expect(slingshot.lookups).toEqual([did]));
    // The second read finds the same stale row while the first one's lookup
    // is in flight.
    const second = resolveProfiles(db, config, [did]);
    await vi.waitFor(() => expect(reads.count).toBe(2));
    await pause(50);
    expect(slingshot.lookups).toEqual([did]);
    slingshot.open();

    expect((await first)[did]?.[0]?.handle).toBe("new.example.com");
    expect((await second)[did]?.[0]?.handle).toBe("new.example.com");
    expect(slingshot.lookups).toEqual([did]);
  });

  it("does not overwrite a handle update that arrives during the lookup", async () => {
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    const slingshot = gatedSlingshot({ [did]: "lookup.test" });

    const read = resolveProfiles(db, config, [did]);
    await vi.waitFor(() => expect(slingshot.lookups).toEqual([did]));
    await flushIdentityUpdates(db, [[did, "event.test"]], 50, failOnError);
    slingshot.open();

    expect((await read)[did]?.[0]?.handle).toBe("event.test");
    expect(await storedHandle(db, did)).toBe("event.test");
  });

  it("does not undo an identity event that arrives during the lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    const resolvedAt = Date.now() - 2 * DAY_MS;
    await seedIdentity(db, did, "old.bsky.social", resolvedAt);
    await seedProfile(db, did);
    // The lookup started before the event, so it may still have the old answer.
    const slingshot = gatedSlingshot({ [did]: "old.bsky.social" });

    const read = resolveProfiles(db, config, [did]);
    await vi.waitFor(() => expect(slingshot.lookups).toEqual([did]));
    await flushIdentityUpdates(db, [[did, null]], 50, failOnError);
    slingshot.open();
    await read;

    expect(await storedIdentity(db, did)).toEqual({
      handle: "old.bsky.social",
      resolved_at: resolvedAt,
      refresh_at: Date.now() + IDENTITY_EVENT_SETTLE_MS,
    });
  });

  it("does not overwrite an identity another request stores and marks during a first lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    await seedProfile(db, did);
    const slingshot = gatedSlingshot({ [did]: "lookup.test" });

    const read = resolveProfiles(db, config, [did]);
    await vi.waitFor(() => expect(slingshot.lookups).toEqual([did]));
    await seedIdentity(db, did, "other.test", Date.now());
    await flushIdentityUpdates(db, [[did, null]], 50, failOnError);
    slingshot.open();
    await read;

    expect(await storedIdentity(db, did)).toEqual({
      handle: "other.test",
      resolved_at: Date.now(),
      refresh_at: Date.now() + IDENTITY_EVENT_SETTLE_MS,
    });
  });

  it("answers without waiting on a DID resolver that ignores the timeout", async () => {
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    // Slingshot fails, so the lookup falls back to the configured resolver.
    stubSlingshot({});
    const hanging = resolveConfig({
      ...BASE,
      networkOverrides: {
        resolver: { resolve: () => new Promise(() => {}) } as unknown as DidDocumentResolver,
      },
    });

    const started = Date.now();
    const profiles = await resolveProfiles(db, hanging, [did]);

    expect(profiles[did]?.[0]?.handle).toBe("old.bsky.social");
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("answers from stored handles for a minute after a lookup times out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [slow, other] = [didFor(0), didFor(1)];
    for (const did of [slow, other]) {
      await seedIdentity(db, did, `old-${did.slice(-1)}.test`, Date.now() - 2 * DAY_MS);
      await seedProfile(db, did);
    }
    const lookups: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        lookups.push(new URL(String(input)).searchParams.get("identifier") ?? "");
        // Never answers; the refresh timeout aborts it.
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }),
    );

    const first = await resolveProfiles(db, config, [slow]);
    expect(first[slow]?.[0]?.handle).toBe("old-0.test");
    expect(lookups).toEqual([slow]);
    expect(await storedIdentity(db, slow)).toEqual({
      handle: "old-0.test",
      resolved_at: Date.now() - 2 * DAY_MS,
      refresh_at: Date.now() + IDENTITY_RETRY_MS,
    });

    const second = await resolveProfiles(db, config, [other]);
    expect(second[other]?.[0]?.handle).toBe("old-1.test");
    expect(lookups).toEqual([slow]);

    vi.setSystemTime(Date.now() + HYDRATION_REFRESH_PAUSE_MS + 1);
    await resolveProfiles(db, config, [other]);
    expect(lookups).toEqual([slow, other]);
  });

  it("does not pause for a did:web host that times out", async () => {
    const [web, plc] = ["did:web:slow.example", didFor(1)];
    for (const did of [web, plc]) {
      await seedIdentity(db, did, "old.test", Date.now() - 2 * DAY_MS);
      await seedProfile(db, did);
    }
    const lookups: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const identifier = new URL(String(input)).searchParams.get("identifier") ?? "";
        lookups.push(identifier);
        if (identifier === plc) {
          return Promise.resolve(
            new Response(JSON.stringify({ did: plc, handle: "new.test", pds: PDS }), { status: 200 }),
          );
        }
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }),
    );

    await resolveProfiles(db, config, [web]);
    const profiles = await resolveProfiles(db, config, [plc]);

    expect(lookups).toEqual([web, plc]);
    expect(profiles[plc]?.[0]?.handle).toBe("new.test");
  });

  it(`re-resolves at most ${MAX_HYDRATION_IDENTITY_REFRESHES} stale identities per read, in parallel and in request order`, async () => {
    const count = MAX_HYDRATION_IDENTITY_REFRESHES + 5;
    const seeded = Array.from({ length: count }, (_, index) => didFor(index));
    const handles: Record<string, string> = {};
    for (const [index, did] of seeded.entries()) {
      await seedIdentity(db, did, `old-${index}.test`, Date.now() - 2 * DAY_MS);
      await seedProfile(db, did);
      handles[did] = `new-${index}.test`;
    }
    // Requested in the reverse of the order they were stored.
    const requested = [...seeded].reverse();
    const slingshot = gatedSlingshot(handles);

    const read = resolveProfiles(db, config, requested);
    // All of them are in flight before any answers.
    await vi.waitFor(() =>
      expect(slingshot.lookups).toHaveLength(MAX_HYDRATION_IDENTITY_REFRESHES),
    );
    slingshot.open();
    const first = await read;

    const refreshed = new Set(requested.slice(0, MAX_HYDRATION_IDENTITY_REFRESHES));
    expect(new Set(slingshot.lookups)).toEqual(refreshed);
    for (const [index, did] of seeded.entries()) {
      expect(first[did]?.[0]?.handle).toBe(
        refreshed.has(did) ? `new-${index}.test` : `old-${index}.test`,
      );
    }

    slingshot.lookups.length = 0;
    const second = await resolveProfiles(db, config, requested);

    expect(new Set(slingshot.lookups)).toEqual(
      new Set(requested.slice(MAX_HYDRATION_IDENTITY_REFRESHES)),
    );
    for (const [index, did] of seeded.entries()) {
      expect(second[did]?.[0]?.handle).toBe(`new-${index}.test`);
    }
  });
});

describe("identity events without a handle", () => {
  it("make a read re-resolve a handle stored minutes ago, once the change has settled", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 60_000);
    await seedProfile(db, did);
    const fetcher = stubSlingshot({ [did]: "new.example.com" });

    await flushIdentityUpdates(db, [[did, null]], 50, failOnError);
    // Straight after the event the resolver may not have the change yet.
    expect((await resolveProfiles(db, config, [did]))[did]?.[0]?.handle).toBe(
      "old.bsky.social",
    );
    expect(fetcher).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + IDENTITY_EVENT_SETTLE_MS);
    const profiles = await resolveProfiles(db, config, [did]);

    expect(profiles[did]?.[0]?.handle).toBe("new.example.com");
    expect(slingshotLookups(fetcher)).toEqual([did]);
  });

  it("give an identity that is already due the same settle time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    await seedIdentity(db, did, "old.test", 5);

    await flushIdentityUpdates(db, [[did, null]], 50, failOnError);

    expect(await storedIdentity(db, did)).toEqual({
      handle: "old.test",
      resolved_at: 5,
      refresh_at: Date.now() + IDENTITY_EVENT_SETTLE_MS,
    });
  });

  it("leave the excludeRepos.pds decision to the newest resolved PDS", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const BRIDGY = "https://atproto.brid.gy";
    const excluding = resolveConfig({ ...BASE, excludeRepos: { pds: [BRIDGY] } });
    const local = createTestDb();
    await initSchema(local, excluding);
    const did = didFor(0);
    // repo_hosts saw the account move off the excluded host two days ago; the
    // identity from three days ago still names the old host.
    await local
      .prepare("INSERT INTO repo_hosts (did, pds, resolved_at) VALUES (?, ?, ?)")
      .bind(did, PDS, Date.now() - 2 * DAY_MS)
      .run();
    await local
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind(did, "someone.brid.gy", `${BRIDGY}/`, Date.now() - 3 * DAY_MS)
      .run();
    stubSlingshot({});
    const excluded = async () => {
      // A new process: nothing decided in memory.
      __resetExclusionStateForTests(excluding);
      return (await findExcludedRepositories(local, excluding, [did])).excluded.has(did);
    };
    expect(await excluded()).toBe(false);

    await flushIdentityUpdates(local, [[did, null]], 50, failOnError);
    expect(await excluded()).toBe(false);

    // Once the mark is due, a lookup that fails changes nothing either.
    vi.setSystemTime(Date.now() + IDENTITY_EVENT_SETTLE_MS);
    await refreshStaleIdentities(local, [did], excluding);
    expect((await storedIdentity(local, did))?.refresh_at).toBe(Date.now() + IDENTITY_RETRY_MS);
    expect(await excluded()).toBe(false);
  });

  it("create no identity for an account that has none stored", async () => {
    const did = didFor(0);

    await flushIdentityUpdates(db, [[did, null]], 50, failOnError);

    expect(
      await db.prepare("SELECT did FROM identities WHERE did = ?").bind(did).first(),
    ).toBeNull();
  });

  it("win over a handle update for the same account in one flush", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    await seedIdentity(db, did, "old.test", Date.now());

    await flushIdentityUpdates(db, [[did, null], [did, "named.test"]], 50, failOnError);

    expect(await storedIdentity(db, did)).toEqual({
      handle: "named.test",
      resolved_at: Date.now(),
      refresh_at: Date.now() + IDENTITY_EVENT_SETTLE_MS,
    });
  });

  it("go 50 accounts to a statement", async () => {
    const real = db;
    const batches: number[] = [];
    const counting: Database = {
      ...real,
      batch(statements) {
        batches.push(statements.length);
        return real.batch(statements);
      },
    };
    const marks = Array.from({ length: 120 }, (_, index) => [didFor(index), null] as const);

    const committed = await flushIdentityUpdates(
      counting,
      [[didFor(500), "named.test"], ...marks],
      50,
      failOnError,
    );

    expect(committed).toBe(1);
    expect(batches).toEqual([1 + 3]);
  });
});

describe("getPDS", () => {
  async function seedPartial(did: string, refreshAt: number | null): Promise<void> {
    await db
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at, refresh_at) VALUES (?, NULL, ?, ?, ?)")
      .bind(did, PDS, 5, refreshAt)
      .run();
  }

  it("clears the due time when it fills in a missing handle", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    await seedPartial(did, Date.now() + IDENTITY_RETRY_MS);
    stubSlingshot({ [did]: "filled.test" });

    expect(await getPDS(did as `did:plc:${string}`, db, config)).toBe(PDS);

    expect(await storedIdentity(db, did)).toEqual({
      handle: "filled.test",
      resolved_at: Date.now(),
      refresh_at: null,
    });
  });

  it("does not undo an identity event that arrives during its lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    await seedPartial(did, null);
    const slingshot = gatedSlingshot({ [did]: "lookup.test" });

    const lookup = getPDS(did as `did:plc:${string}`, db, config);
    await vi.waitFor(() => expect(slingshot.lookups).toEqual([did]));
    await flushIdentityUpdates(db, [[did, null]], 50, failOnError);
    slingshot.open();
    expect(await lookup).toBe(PDS);

    expect(await storedIdentity(db, did)).toEqual({
      handle: null,
      resolved_at: 5,
      refresh_at: Date.now() + IDENTITY_EVENT_SETTLE_MS,
    });
  });
});

describe("the refresh_at column", () => {
  it("is added to a database created before it", async () => {
    // An older version stored another fingerprint (MIGRATIONS is part of it),
    // so the next start takes the full schema pass; drop it to get there.
    await db.prepare("ALTER TABLE identities DROP COLUMN refresh_at").run();
    await db.prepare("DELETE FROM _contrail_meta WHERE key = 'schema_fingerprint'").run();
    await initSchema(db, config);
    const did = didFor(0);
    await seedIdentity(db, did, "old.test", 5);

    await flushIdentityUpdates(db, [[did, null]], 50, failOnError);

    expect((await storedIdentity(db, did))?.refresh_at).toBeGreaterThan(5);
  });
});

describe("getRecord with profiles=true (atmo-events#152)", () => {
  it("names the host by its current handle once the stored one is stale", async () => {
    const collection = "com.example.event";
    const host = didFor(1);
    const contrail = new Contrail({
      namespace: "ex",
      collections: { event: { collection } },
      profiles: [{ collection: PROFILE, shortName: "profile" }],
      networkOverrides,
      db,
    });
    await contrail.init();
    const now = Date.now() * 1000;
    const event: IngestEvent = {
      uri: `at://${host}/${collection}/rec1`,
      did: host,
      collection,
      rkey: "rec1",
      operation: "create",
      cid: "bafy-1",
      record: JSON.stringify({ name: "Ride" }),
      time_us: now,
      indexed_at: now,
    };
    await ingestRecords(db, [event], contrail.config);
    await seedIdentity(db, host, "old.bsky.social", Date.now() - 13 * DAY_MS);
    await seedProfile(db, host);
    stubSlingshot({ [host]: "new.example.com" });

    const response = await contrail
      .app()
      .fetch(
        new Request(
          `http://localhost/xrpc/ex.event.getRecord?uri=${encodeURIComponent(event.uri)}&profiles=true`,
        ),
      );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      profiles?: Array<{ did: string; handle: string | null }>;
    };
    expect(body.profiles?.find((profile) => profile.did === host)?.handle).toBe(
      "new.example.com",
    );
  });
});
