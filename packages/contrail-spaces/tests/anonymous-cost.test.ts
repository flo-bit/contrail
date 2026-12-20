// What an anonymous `authorizeSpace` and the first read of a small public
// Space ask the database, counted as binding calls (one per batch) and
// individual SQL statements. The real runtime and storage
// run; only the authority's host is simulated. Once on SQLite and once on the
// local workerd D1 binding (Miniflare). NO_WORKERD=1 leaves D1 out.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { bindRecordValidationLexicons, resolveConfig } from "@atmo-dev/contrail";
import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import type { Database } from "@atmo-dev/contrail";
import { createSpacesWorker } from "../src/worker";
import { metered } from "./fixtures/metered-db";
import { writerChanged } from "../src/anonymous";
import { getAuthoritySyncedAt, listRepoFailures, recordRepoFailure } from "../src/storage";
import { publicHost } from "./fixtures/public-host";

const group = "did:plc:gggggggggggggggggggggggg";
const type = "org.example.meta";
const collection = "org.example.about";
const GROUP_HOST = "https://groups.example";
const space = `at:space/${group}/${type}/self`;
const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const MINUTE = 60_000;

const lexicons = [
  {
    lexicon: 1,
    id: collection,
    defs: {
      main: {
        type: "record",
        key: "any",
        record: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
      },
    },
  },
];
const publicPolicy = { $type: "org.atgrp.policy", publicRead: true, grants: [{ role: "member", read: true }] };

let miniflare: { getD1Database(name: string): Promise<unknown>; dispose(): Promise<void> } | undefined;
let d1Count = 0;
const D1_SLOTS = 8;
async function d1(): Promise<Database> {
  if (!miniflare) {
    const require = createRequire(import.meta.url);
    const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve("wrangler"))("miniflare");
    miniflare = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        modules: true,
        script: "export default {fetch(){return new Response()}}",
        compatibilityDate: "2026-04-01",
        d1Databases: Array.from({ length: D1_SLOTS }, (_, index) => `DB${index}`),
        outboundService: () => {
          throw Error("network");
        },
      }),
    );
  }
  if (d1Count >= D1_SLOTS) throw new Error("add D1 slots");
  return (await miniflare!.getD1Database(`DB${d1Count++}`)) as unknown as Database;
}
afterAll(async () => {
  await miniflare?.dispose();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

/** One group's public meta Space, opened the way an application does it
 * without a person: ask, authorize, read. `isolate` makes a new worker (and so
 * a new schema check and DID cache) on the same database, as a new invocation
 * on a cold isolate has. */
async function world(raw: Database) {
  const projection = resolveConfig({
    namespace: "org.example.private",
    profiles: [],
    collections: { about: { collection, validate: true } },
    validation: { verifyCid: false },
  });
  bindRecordValidationLexicons(projection, lexicons);
  const authority = await publicHost({
    group,
    space,
    origin: GROUP_HOST,
    collection,
    policy: publicPolicy,
    records: {
      self: { $type: collection, name: "Riders" },
      one: { $type: collection, name: "One" },
      two: { $type: collection, name: "Two" },
    },
  });
  const meter = metered(raw);
  const isolate = () => {
    const worker = createSpacesWorker({
      projection,
      lexicons,
      spaceTypes: {
        [type]: {
          collections: [collection],
          authority: ({ host: origin, published }: { host: string; published?: { $type?: string } }) =>
            origin === GROUP_HOST && published?.$type === "org.atgrp.policy",
        },
      },
      protocol: { fetch: authority.fetch },
    } as never);
    return worker.integrated(
      { DB: meter.db, SPACES_CREDENTIAL_ENCRYPTION_KEY: key },
      { waitUntil() {} } as unknown as ExecutionContext,
    );
  };
  const read = (runtime: ReturnType<typeof isolate>) =>
    runtime.readSpace({ space }, async (reader) => (await reader.listRecords({ collection, limit: 20 })).records.length);
  return { meter, isolate, read, authority };
}

describe.each(process.env.NO_WORKERD ? ["SQLite"] : ["SQLite", "workerd D1"])("anonymous open on %s", (store) => {
  const open = async () => world(store === "SQLite" ? createSqliteDatabase(":memory:") : await d1());

  it("counts a cold open, a renewal and a warm read", async () => {
    const w = await open();
    const init = await w.meter.measure(async () => {
      const runtime = w.isolate();
      await runtime.ready!();
      return runtime;
    });
    const runtime = init.result;
    const cold = await w.meter.measure(async () => {
      const authorized = await runtime.authorizeSpace({ space, wait: true });
      return { authorized, count: await w.read(runtime) };
    });
    expect(cold.result.count).toBe(3);

    // The same isolate and nothing changed: only the read.
    const warm = await w.meter.measure(() => w.read(runtime));
    expect(warm.result).toBe(3);

    // The grant ran out (credentials last ten minutes): authorize again.
    vi.setSystemTime(Date.now() + 11 * MINUTE);
    w.authority.requests.length = 0;
    const renewal = await w.meter.measure(async () => {
      const authorized = await runtime.authorizeSpace({ space, wait: true });
      return { authorized, count: await w.read(runtime) };
    });
    expect(renewal.result.count).toBe(3);
    const renewalRequests = [...w.authority.requests];

    // A new isolate on a database that already holds the Space.
    vi.setSystemTime(Date.now() + 11 * MINUTE);
    w.authority.requests.length = 0;
    const isolated = await w.meter.measure(async () => {
      const next = w.isolate();
      await next.authorizeSpace({ space, wait: true });
      return w.read(next);
    });

    expect(isolated.result).toBe(3);
    // Expiry still requires a full listing and a fresh policy check.
    expect(renewalRequests).toContain("listWriters");
    const d1 = store === "workerd D1";
    expect({
      init: init.cost,
      cold: cold.cost,
      warm: warm.cost,
      renewal: renewal.cost,
      isolate: isolated.cost,
      renewalRequests: renewalRequests.length,
    }).toEqual({
      init: { queries: 4, statements: 26 },
      cold: d1 ? { queries: 28, statements: 49 } : { queries: 36, statements: 51 },
      warm: { queries: 5, statements: 5 },
      renewal: d1 ? { queries: 16, statements: 29 } : { queries: 23, statements: 31 },
      isolate: d1 ? { queries: 17, statements: 30 } : { queries: 24, statements: 32 },
      renewalRequests: 6,
    });
  }, 120_000);

  it("clears a failure recorded during the writer listing before granting access", async () => {
    const w = await open();
    const fetch = w.authority.fetch;
    const watch = { spaceUri: space, generation: 1 };
    let failed = false;
    w.authority.fetch = async (...args) => {
      const response = await fetch(...args);
      if (w.authority.requests.at(-1) === "listWriters") {
        // Another sync fails after this pass read the retry queue but before
        // it takes the writer lease and commits a verified recovery.
        await recordRepoFailure(w.meter.db, watch, group, { error: "transient" });
        failed = true;
      }
      return response;
    };
    const runtime = w.isolate();
    await runtime.authorizeSpace({ space, wait: true });
    expect(failed).toBe(true);
    expect(await listRepoFailures(w.meter.db, watch)).toEqual([]);
    expect(await getAuthoritySyncedAt(w.meter.db, watch)).not.toBeNull();
    expect(await w.read(runtime)).toBe(3);
  }, 120_000);

  it("withholds approval when another writer commits during the final policy check", async () => {
    const w = await open();
    const fetch = w.authority.fetch;
    let changed = false;
    w.authority.fetch = async (...args) => {
      const response = await fetch(...args);
      if (w.authority.requests.at(-1) === "getRecord" && w.authority.requests.includes("getRepo")) {
        await writerChanged(w.meter.db, space, 1).run();
        changed = true;
      }
      return response;
    };
    const runtime = w.isolate();
    await runtime.authorizeSpace({ space, wait: true });
    expect(changed).toBe(true);
    expect(await runtime.getAccess({ space })).toEqual({ read: false });
  }, 120_000);
});
