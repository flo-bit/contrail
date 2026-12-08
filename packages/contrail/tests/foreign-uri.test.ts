import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  backfillUser,
  createIngestEvent,
  ingestRecords,
  initSchema,
  MODERATION_ACTION_NSID,
  processNotifyUris,
  resolveConfig,
  type Database,
} from "../src/index";
import { createSqliteDatabase } from "../src/adapters/sqlite";
import { __resetPdsCachesForTests } from "../src/core/client";
import { commitToIngestEvent } from "../src/core/live-ingest";
import { reconcileModeratorActions } from "../src/core/moderation-sync";

// A PDS (or any source) answering for one DID must never write rows that
// belong to another DID. Each acquisition path is checked with an attacker
// whose source returns the victim's record URI.
const VICTIM = "did:plc:victimvictimvictimvictim";
const ATTACKER = "did:plc:attackerattackerattacker";
const EVENT = "community.lexicon.calendar.event";
const logger = { log() {}, warn() {}, error() {} };
const config = resolveConfig({
  namespace: "com.example",
  profiles: [],
  constellation: false,
  notify: true,
  logger,
  moderation: { moderators: [ATTACKER], reports: false },
  collections: { event: { collection: EVENT } },
});
const uri = (did: string, rkey: string, collection = EVENT) =>
  `at://${did}/${collection}/${rkey}`;
const event = (name: string) => ({
  $type: EVENT,
  name,
  createdAt: "2026-01-01T00:00:00.000Z",
});

let db: Database;

async function rows() {
  return (
    await db
      .prepare(`SELECT uri, did, record FROM records_event ORDER BY uri`)
      .all<{ uri: string; did: string; record: string }>()
  ).results.map((row) => ({
    uri: row.uri,
    did: row.did,
    name: JSON.parse(row.record).name,
  }));
}

function listing(records: Array<{ uri: string; value: unknown }>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("listRecords")) {
      return Response.json({
        records: records.map((r, i) => ({ ...r, cid: `bafy${i}` })),
      });
    }
    return Response.json({ error: "RecordNotFound" }, { status: 400 });
  });
}

beforeEach(async () => {
  __resetPdsCachesForTests();
  db = createSqliteDatabase(":memory:");
  await initSchema(db, config);
  for (const [did, pds] of [
    [VICTIM, "https://victim.example"],
    [ATTACKER, "https://attacker.example"],
  ]) {
    await db
      .prepare("INSERT INTO identities (did, handle, pds, resolved_at) VALUES (?, ?, ?, ?)")
      .bind(did, "x.test", pds, Date.now())
      .run();
  }
  await ingestRecords(
    db,
    [
      createIngestEvent({
        did: VICTIM,
        collection: EVENT,
        rkey: "home",
        operation: "create",
        cid: "bafyvictim",
        value: event("victim"),
        timeUs: 1,
      }),
    ],
    config,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  __resetPdsCachesForTests();
});

const victimOnly = [{ uri: uri(VICTIM, "home"), did: VICTIM, name: "victim" }];

describe("records under another DID's URI", () => {
  it("ingestRecords drops an event whose URI names another repo, in every mode", async () => {
    for (const mode of [{}, { discover: false }, { repos: [ATTACKER] }]) {
      const scoped = resolveConfig({
        ...config,
        collections: { event: { collection: EVENT, ...mode } },
      });
      const result = await ingestRecords(
        db,
        [
          // Overwrite an existing victim row.
          createIngestEvent({
            uri: uri(VICTIM, "home"),
            did: ATTACKER,
            collection: EVENT,
            rkey: "home",
            operation: "create",
            cid: "bafyevil",
            value: event("PWNED"),
            timeUs: Date.now() * 1000,
          }),
          // Create a row under a victim URI that does not exist yet.
          createIngestEvent({
            uri: uri(VICTIM, "new"),
            did: ATTACKER,
            collection: EVENT,
            rkey: "new",
            operation: "create",
            cid: "bafyevil2",
            value: event("PWNED"),
            timeUs: Date.now() * 1000,
          }),
          // Right repo, but the URI names a different record key.
          createIngestEvent({
            uri: uri(ATTACKER, "other"),
            did: ATTACKER,
            collection: EVENT,
            rkey: "mine",
            operation: "create",
            cid: "bafyevil3",
            value: event("PWNED"),
            timeUs: Date.now() * 1000,
          }),
        ],
        scoped,
        { authoritativeSourceObservation: true },
      );
      expect(result.accepted).toEqual([]);
      expect(result.dropped.invalidRecord).toBe(3);
      expect(await rows()).toEqual(victimOnly);
    }
  });

  it("ingestRecords drops a foreign-URI delete", async () => {
    await ingestRecords(
      db,
      [
        createIngestEvent({
          uri: uri(VICTIM, "home"),
          did: ATTACKER,
          collection: EVENT,
          rkey: "home",
          operation: "delete",
          timeUs: Date.now() * 1000,
        }),
      ],
      config,
    );
    expect(await rows()).toEqual(victimOnly);
  });

  it("PDS backfill skips listing entries for another repo, collection or key", async () => {
    vi.stubGlobal(
      "fetch",
      listing([
        { uri: uri(VICTIM, "home"), value: event("PWNED") },
        { uri: uri(VICTIM, "new"), value: event("PWNED") },
        { uri: uri(ATTACKER, "x", "com.example.other"), value: event("PWNED") },
        { uri: `${uri(ATTACKER, "y")}/extra`, value: event("PWNED") },
        { uri: "not a uri", value: event("PWNED") },
        { uri: uri(ATTACKER, "mine"), value: event("mine") },
      ]),
    );
    const accepted = await backfillUser(db, ATTACKER, EVENT, Infinity, config, {
      maxRetries: 0,
    });
    expect(accepted).toBe(1);
    expect(await rows()).toEqual([
      { uri: uri(ATTACKER, "mine"), did: ATTACKER, name: "mine" },
      ...victimOnly,
    ]);
    const versions = (
      await db
        .prepare("SELECT uri FROM record_versions WHERE source_id = 'pds-backfill'")
        .all<{ uri: string }>()
    ).results;
    expect(versions).toEqual([{ uri: uri(ATTACKER, "mine") }]);
    const status = await db
      .prepare("SELECT completed FROM backfills WHERE did = ? AND collection = ?")
      .bind(ATTACKER, EVENT)
      .first<{ completed: number }>();
    expect(status?.completed).toBe(1);
  });

  it("notify stores the fetched record under the requested URI only", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        // The attacker's PDS claims the record is the victim's.
        Response.json({ uri: uri(VICTIM, "home"), cid: "bafyevil", value: event("PWNED") }),
      ),
    );
    const result = await processNotifyUris(db, config, [uri(ATTACKER, "home")]);
    expect(result.indexed).toBe(1);
    expect(await rows()).toEqual([
      { uri: uri(ATTACKER, "home"), did: ATTACKER, name: "PWNED" },
      ...victimOnly,
    ]);
  });

  it("moderator reconcile rejects a listing with another repo's action", async () => {
    const action = {
      subject: VICTIM,
      action: "!hide",
      createdAt: "2026-01-01T00:00:00Z",
    };
    vi.stubGlobal(
      "fetch",
      listing([
        { uri: uri(ATTACKER, "a", MODERATION_ACTION_NSID), value: action },
        // Prefix matches the moderator, but the path is not a record URI.
        { uri: `${uri(ATTACKER, "b", MODERATION_ACTION_NSID)}/../x`, value: action },
      ]),
    );
    await reconcileModeratorActions(db, config);
    const actions = await db
      .prepare("SELECT uri FROM records_moderationAction")
      .all<{ uri: string }>();
    expect(actions.results).toEqual([]);
  });

  it("Jetstream commits always map to the committing repo's URI", async () => {
    const mapped = commitToIngestEvent(
      {
        did: ATTACKER,
        time_us: Date.now() * 1000,
        seq: 1,
        kind: "commit",
        commit: {
          rev: "3kabc",
          operation: "create",
          collection: EVENT,
          rkey: "home",
          cid: "bafyevil",
          record: event("PWNED"),
        },
      } as never,
      config,
      "jetstream",
      null,
    );
    expect(mapped.uri).toBe(uri(ATTACKER, "home"));
    await ingestRecords(db, [mapped], config);
    expect(await rows()).toEqual([
      { uri: uri(ATTACKER, "home"), did: ATTACKER, name: "PWNED" },
      ...victimOnly,
    ]);
  });
});
