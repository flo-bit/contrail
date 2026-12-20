/** A stored handle must not outlive a handle change. Jetstream `#identity`
 *  events normally carry no handle, so contrail cannot learn the new one from
 *  the stream; profile hydration re-resolves identities older than a day
 *  instead (flo-bit/atmo-events#152: an edit link built from a handle that no
 *  longer resolved). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "./helpers";
import { Contrail } from "../src/contrail";
import {
  getPDS,
  ingestRecords,
  initSchema,
  resolveIdentity,
  resolveConfig,
  resolveProfiles,
  type Database,
  type IngestEvent,
} from "../src/index";
import { __resetPdsCachesForTests, primeResolvedIdentity } from "../src/core/client";
import type { Did } from "@atcute/lexicons";
import {
  HYDRATION_REFRESH_PAUSE_MS,
  __resetIdentityRefreshForTests,
  hydrationRefreshPaused,
  resolveActor,
  applyIdentityEvent,
} from "../src/core/identity";
import { MAX_HYDRATION_IDENTITY_REFRESHES } from "../src/core/router/profiles";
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
  const row = await db
    .prepare("SELECT handle FROM identities WHERE did = ?")
    .bind(did)
    .first<{ handle: string | null }>();
  return row?.handle ?? null;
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

/** A fetch that never answers; the refresh timeout aborts it. */
function hangingFetch(lookups: string[], answers: Record<string, string> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const identifier = new URL(String(input)).searchParams.get("identifier") ?? "";
      lookups.push(identifier);
      if (answers[identifier]) {
        return Promise.resolve(
          new Response(JSON.stringify({ did: identifier, handle: answers[identifier], pds: PDS }), {
            status: 200,
          }),
        );
      }
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }),
  );
}

async function storedResolvedAt(db: Database, did: string): Promise<number | undefined> {
  return (
    await db
      .prepare("SELECT resolved_at FROM identities WHERE did = ?")
      .bind(did)
      .first<{ resolved_at: number }>()
  )?.resolved_at;
}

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

  it("keeps the stored handle when the lookup fails, and tries again a day later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    const fetcher = stubSlingshot({});

    const profiles = await resolveProfiles(db, config, [did]);

    expect(profiles[did]?.[0]?.handle).toBe("old.bsky.social");
    expect(await storedHandle(db, did)).toBe("old.bsky.social");
    fetcher.mockClear();
    vi.setSystemTime(Date.now() + DAY_MS - 60_000);
    await resolveProfiles(db, config, [did]);
    expect(slingshotLookups(fetcher)).toEqual([]);

    vi.setSystemTime(Date.now() + 2 * 60_000);
    await resolveProfiles(db, config, [did]);
    expect(slingshotLookups(fetcher)).toEqual([did]);
  });

  it("upgrades existing identities without losing the handle or renewing its freshness", async () => {
    const did = didFor(0);
    const old = Date.now() - 2 * DAY_MS;
    await seedIdentity(db, did, "old.test", old);
    await db.prepare("ALTER TABLE identities DROP COLUMN attempted_at").run();
    await db.prepare("ALTER TABLE identities DROP COLUMN pds_resolved_at").run();
    await db.prepare("UPDATE _contrail_meta SET value = 'previous' WHERE key = 'schema_fingerprint'").run();
    await initSchema(db, config);
    await seedProfile(db, did);
    const fetcher = stubSlingshot({});
    await resolveProfiles(db, config, [did]);
    await resolveProfiles(db, config, [did]);
    expect(slingshotLookups(fetcher)).toEqual([did]);
    expect(await storedHandle(db, did)).toBe("old.test");
    expect(await storedResolvedAt(db, did)).toBe(old);
  });

  it.each(["failed", "PDS only"])("does not reclaim a moved handle after a %s lookup", async (kind) => {
    const [did, owner] = [didFor(0), didFor(1)];
    const handle = "moved.example";
    const old = Date.now() - 2 * DAY_MS;
    await seedIdentity(db, did, handle, old);
    await seedProfile(db, did);
    const fetcher = stubSlingshot({});
    if (kind === "PDS only") fetcher.mockResolvedValueOnce(Response.json({ did, pds: PDS }));
    await resolveProfiles(db, config, [did]);
    fetcher.mockResolvedValueOnce(Response.json({ did: owner, handle, pds: PDS }));
    expect(await resolveActor(db, handle, config)).toBe(owner);
    expect(await resolveActor(db, handle, config)).toBe(owner);
    expect(await storedResolvedAt(db, did)).toBe(old);
    expect(slingshotLookups(fetcher)).toEqual([did, handle]);
  });

  it("keeps a newer PDS exclusion through failed hydration and cold ingest", async () => {
    const did = didFor(0);
    const blocked = "https://blocked.example";
    const collection = "com.example.event";
    const cold = () => resolveConfig({ ...BASE, collections: { event: { collection } }, excludeRepos: { pds: [blocked] } });
    const excluding = cold();
    await initSchema(db, excluding);
    await seedIdentity(db, did, "old.test", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    await db.prepare("INSERT INTO repo_hosts (did, pds, resolved_at) VALUES (?, ?, ?)")
      .bind(did, blocked, Date.now() - DAY_MS).run();
    const fetcher = stubSlingshot({});
    await resolveProfiles(db, excluding, [did]);
    expect(fetcher).not.toHaveBeenCalled();
    // Another reader without the rule actually attempts the failed refresh.
    await resolveProfiles(db, config, [did]);
    expect(slingshotLookups(fetcher)).toEqual([did]);
    // A verified handle without a PDS must not renew the stale host either.
    await applyIdentityEvent(db, did, "changed.test");
    const event: IngestEvent = {
      did, collection, uri: `at://${did}/${collection}/one`, rkey: "one", cid: "cid-one",
      operation: "create", record: "{}", time_us: 1, indexed_at: 1,
    };
    for (const reader of [excluding, cold()]) {
      const result = await ingestRecords(db, [event], reader);
      expect(result.dropped.excludedRepository).toBe(1);
      expect(result.accepted).toHaveLength(0);
    }
  });

  it.each(["resolveIdentity", "getPDS"])("keeps primed evidence older than a later exclusion via %s", async (consumer) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0) as Did;
    const blocked = "https://blocked.example";
    const collection = "com.example.event";
    const cold = () => resolveConfig({ ...BASE, collections: { event: { collection } }, excludeRepos: { pds: [blocked] } });
    const excluding = cold();
    await initSchema(db, excluding);
    const fetcher = stubSlingshot({});
    const at = Date.now();
    primeResolvedIdentity(did, { did, handle: "old.test", pds: PDS });
    await db.prepare("INSERT INTO repo_hosts (did, pds, resolved_at) VALUES (?, ?, ?)")
      .bind(did, blocked, at + 1000).run();
    vi.setSystemTime(at + 2000);
    if (consumer === "resolveIdentity") {
      expect((await resolveIdentity(db, did, excluding)).resolved_at).toBe(at);
    } else {
      await getPDS(did, db, excluding);
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(await storedResolvedAt(db, did)).toBe(at);
    const result = await ingestRecords(db, [{
      did, collection, uri: `at://${did}/${collection}/one`, rkey: "one", cid: "cid-one",
      operation: "create", record: "{}", time_us: 1, indexed_at: 1,
    }], cold());
    expect(result.dropped.excludedRepository).toBe(1);
    expect(result.accepted).toHaveLength(0);
  });

  it("does not replace a newer partial PDS row with an older primed identity", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const did = didFor(0) as Did;
    primeResolvedIdentity(did, { did, handle: "old.test", pds: PDS });
    vi.setSystemTime(Date.now() + 1000);
    await db.prepare("INSERT INTO identities (did, pds, resolved_at) VALUES (?, ?, ?)")
      .bind(did, "https://new.example", Date.now()).run();
    vi.setSystemTime(Date.now() + 1000);
    expect(await getPDS(did, db, config)).toBe("https://new.example");
    expect(await storedHandle(db, did)).toBeNull();
  });

  it.each(["refresh", "event"])("does not let a delayed lookup replace a newer %s", async (winner) => {
    const did = didFor(0);
    await seedIdentity(db, did, "stale.test", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    const slow = gatedSlingshot({ [did]: "old.example" });
    const read = resolveProfiles(db, config, [did]);
    await vi.waitFor(() => expect(slow.lookups).toEqual([did]));
    const fast = stubSlingshot({ [did]: "new.example" });
    if (winner === "event") await applyIdentityEvent(db, did, "new.example");
    else await resolveProfiles(db, config, [did]);
    slow.open();
    expect((await read)[did][0].handle).toBe("new.example");
    expect((await resolveProfiles(db, config, [did]))[did][0].handle).toBe("new.example");
    expect(fast).toHaveBeenCalledTimes(winner === "event" ? 0 : 1);
  });

  it("does not look up an excluded repository", async () => {
    const did = didFor(0);
    await seedIdentity(db, did, "old.bsky.social", Date.now() - 2 * DAY_MS);
    await seedProfile(db, did);
    const fetcher = stubSlingshot({ [did]: "new.example.com" });
    const excluding = resolveConfig({ ...BASE, excludeRepos: { dids: [did] } });

    await resolveProfiles(db, excluding, [did]);

    expect(slingshotLookups(fetcher)).toEqual([]);
    expect(await storedHandle(db, did)).toBe("old.bsky.social");
  });

  it("answers from stored handles for a minute after a lookup times out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [slow, other] = [didFor(0), didFor(1)];
    for (const did of [slow, other]) {
      await seedIdentity(db, did, `old-${did.slice(-1)}.test`, Date.now() - 2 * DAY_MS);
      await seedProfile(db, did);
    }
    const lookups: string[] = [];
    hangingFetch(lookups);

    const first = await resolveProfiles(db, config, [slow]);
    expect(first[slow]?.[0]?.handle).toBe("old-0.test");
    expect(lookups).toEqual([slow]);
    // Back off for a day without renewing trust in the stored handle.
    expect(await storedResolvedAt(db, slow)).toBe(Date.now() - 2 * DAY_MS);

    const second = await resolveProfiles(db, config, [other]);
    expect(second[other]?.[0]?.handle).toBe("old-1.test");
    expect(lookups).toEqual([slow]);

    vi.setSystemTime(Date.now() + HYDRATION_REFRESH_PAUSE_MS + 1);
    await resolveProfiles(db, config, [slow, other]);
    expect(lookups).toEqual([slow, other]);
  });

  it("does not pause for a did:web host that times out", async () => {
    const [web, plc] = ["did:web:slow.example", didFor(1)];
    for (const did of [web, plc]) {
      await seedIdentity(db, did, "old.test", Date.now() - 2 * DAY_MS);
      await seedProfile(db, did);
    }
    const lookups: string[] = [];
    hangingFetch(lookups, { [plc]: "new.test" });

    await resolveProfiles(db, config, [web]);
    const profiles = await resolveProfiles(db, config, [plc]);

    expect(lookups).toEqual([web, plc]);
    expect(profiles[plc]?.[0]?.handle).toBe("new.test");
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
    // Counted as a timeout: saved like a failed lookup, and reads pause.
    expect(await storedResolvedAt(db, did)).toBeLessThan(started);
    expect(hydrationRefreshPaused()).toBe(true);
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
