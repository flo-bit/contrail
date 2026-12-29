import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "./helpers";
import { Contrail } from "../src/contrail";
import { getPDS, ingestRecords, initSchema, resolveActor, resolveConfig, resolveIdentity, resolveProfiles, type Database } from "../src/index";
import { __resetPdsCachesForTests, primeResolvedIdentity } from "../src/core/client";
import { applyIdentityEvent } from "../src/core/identity";
import { committedIdentities, identityStatements } from "../src/core/actor-work";
import { drainActorWork } from "../src/core/profile-backfill";
import { saveIdentity } from "../src/core/identity-store";
import type { DidDocumentResolver } from "@atcute/identity-resolver";

const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const owner = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const pds = "https://pds.example";
const profile = "com.example.profile";
const collection = "com.example.event";
const settings = {
  namespace: "ex",
  collections: { event: { collection } },
  profiles: [{ collection: profile, shortName: "profile" }],
  networkOverrides: { resolver: { resolve: async () => { throw new Error("offline"); } } as unknown as DidDocumentResolver },
};
const config = resolveConfig(settings);
const event = {
  uri: `at://${did}/${collection}/event`, did, collection, rkey: "event", operation: "create" as const,
  cid: "event", time_us: 1, indexed_at: 1, record: "{}",
};
const old = Date.now() - 13 * 86_400_000;
let db: Database;
async function seed(at = old) {
  await db.prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
    .bind(did, "old.test", pds, at).run();
  await db.prepare("INSERT INTO records_profile (uri, did, rkey, cid, record, time_us, indexed_at) VALUES (?, ?, 'self', 'cid', '{}', 1, 1)")
    .bind(`at://${did}/${profile}/self`, did).run();
}
const identity = () => db.prepare("SELECT * FROM identities WHERE did = ?").bind(did).first();
beforeEach(async () => {
  db = createTestDb();
  await initSchema(db, config);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __resetPdsCachesForTests();
});

describe("indexed profile reads", () => {
  it("serves a day-old handle without touching the network or renewing trust", async () => {
    await seed();
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    for (const indexedOnly of [false, true]) {
      expect((await resolveProfiles(db, config, [did], { indexedOnly }))[did][0].handle).toBe("old.test");
    }
    const app = new Contrail({ ...settings, db });
    await app.init();
    expect((await app.app().request(`/xrpc/ex.getProfile?actor=${did}`)).status).toBe(200);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await identity()).toMatchObject({ resolved_at: old });
  });

  it("RSVP #152: a handle-less event fixes the host's edit link even without a new event record", async () => {
    const app = new Contrail({ ...settings, db });
    await app.init();
    await ingestRecords(db, [event], config);
    await seed();
    const read = async () => {
      const response = await app.app().request(`/xrpc/ex.event.getRecord?uri=${encodeURIComponent(event.uri)}&profiles=true`);
      expect(response.status).toBe(200);
      return (await response.json() as { profiles: { handle: string | null }[] }).profiles[0].handle;
    };
    const fetcher = vi.fn(async () => Response.json({ did, handle: "new.test", pds }));
    vi.stubGlobal("fetch", fetcher);
    expect(await read()).toBe("old.test");
    await db.batch(await identityStatements(db, config, [[did, null]], new Set([did])));
    expect(await read()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    await drainActorWork(db, config, Date.now() + 5000);
    expect(await read()).toBe("new.test");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not route a reassigned or ambiguous handle to a stale DID", async () => {
    await seed();
    const fetcher = vi.fn(async () => Response.json({ did: owner, handle: "old.test", pds }));
    vi.stubGlobal("fetch", fetcher);
    expect(await resolveActor(db, "old.test", config)).toBe(owner);
    expect(await resolveActor(db, "old.test", config)).toBe(owner);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await applyIdentityEvent(db, did, "old.test");
    expect(await resolveActor(db, "old.test", config)).toBe(owner);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("upgrades old identity rows without renewing the handle", async () => {
    await seed();
    for (const column of ["attempted_at", "pds_resolved_at"]) await db.prepare(`ALTER TABLE identities DROP COLUMN ${column}`).run();
    await db.prepare("UPDATE _contrail_meta SET value = 'previous' WHERE key = 'schema_fingerprint'").run();
    await initSchema(db, config);
    expect(await identity()).toMatchObject({ handle: "old.test", resolved_at: old });
  });
});

describe("identity ordering and migration", () => {
  it("does not apply an old migration after a concurrent checkpoint", async () => {
    await seed();
    const delayed = await identityStatements(db, config, [[did, null]], new Set([did]), 15, null);
    await db.prepare("INSERT INTO cursor (id, time_us) VALUES (1, 20)").run();
    await db.batch(delayed);
    expect(await identity()).toMatchObject({ handle: "old.test", pds });
    expect(await db.prepare("SELECT * FROM actor_work").first()).toBeNull();
  });

  it("invalidates a warm PDS and rejects a delayed answer even within one millisecond", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await seed(Date.now());
    expect(await getPDS(did, db, config)).toBe(pds);
    primeResolvedIdentity(did, { did, handle: "old.test", pds });
    await db.batch(await identityStatements(db, config, [[did, "new.test"]], new Set([did])));
    committedIdentities(config, [[did, "new.test"]]);
    await saveIdentity(db, did, { did, handle: "old.test", pds }, Date.now(), Date.now(), config);
    expect(await identity()).toMatchObject({ handle: "new.test", pds: null });
    vi.setSystemTime(Date.now() + 2);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ did, handle: "new.test", pds: "https://new.test" })));
    expect(await getPDS(did, db, config)).toBe("https://new.test");
  });

  it.each(["resolveIdentity", "getPDS"])("keeps primed evidence older than a later exclusion via %s", async consumer => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const blocked = "https://blocked.test";
    const cold = () => resolveConfig({ ...settings, excludeRepos: { pds: [blocked] } });
    const excluding = cold();
    await initSchema(db, excluding);
    const at = Date.now();
    primeResolvedIdentity(did, { did, handle: "old.test", pds });
    await db.prepare("INSERT INTO repo_hosts (did, pds, resolved_at) VALUES (?, ?, ?)").bind(did, blocked, at + 1000).run();
    vi.setSystemTime(at + 2000);
    if (consumer === "resolveIdentity") await resolveIdentity(db, did, excluding);
    else await getPDS(did, db, excluding);
    expect(await identity()).toMatchObject({ resolved_at: at });
    await db.batch(await identityStatements(db, excluding, [[did, "changed.test"]], new Set([did])));
    for (const reader of [excluding, cold()]) {
      expect((await ingestRecords(db, [event], reader)).dropped.excludedRepository).toBe(1);
    }
  });

  it("does not replace a newer partial PDS row with an older primed identity", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    primeResolvedIdentity(did, { did, handle: "old.test", pds });
    vi.setSystemTime(Date.now() + 1000);
    await db.prepare("INSERT INTO identities (did, pds, resolved_at) VALUES (?, ?, ?)").bind(did, "https://new.test", Date.now()).run();
    expect(await getPDS(did, db, config)).toBe("https://new.test");
    expect(await identity()).toMatchObject({ handle: null });
  });
});
