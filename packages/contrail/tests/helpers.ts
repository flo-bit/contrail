import { createSqliteDatabase } from "../src/adapters/sqlite";
import { createPgliteDatabase } from "./pglite";
import type { Database, IngestEvent, ResolvedContrailConfig } from "../src/index";
import { resolveConfig } from "../src/index";
import { initSchema } from "../src/index";
import { ingestRecords as coreIngestRecords } from "../src/index";
import { type ExistingRecordInfo } from "../src/core/db/records";

/** `CONTRAIL_TEST_DIALECT=postgres` runs suites on in-process PostgreSQL. */
export const TEST_POSTGRES = process.env.CONTRAIL_TEST_DIALECT === "postgres";

export function createTestDb(): Database {
  if (TEST_POSTGRES) return createPgliteDatabase();
  return createSqliteDatabase(":memory:");
}

export const TEST_CONFIG: ResolvedContrailConfig = resolveConfig({
  namespace: "com.example",
  collections: {
    event: {
      collection: "community.lexicon.calendar.event",
      queryable: {
        mode: {},
        name: {},
        startsAt: { type: "range" },
      },
      relations: {
        rsvps: {
          collection: "rsvp",
          groupBy: "status",
          groups: {
            interested: "community.lexicon.calendar.rsvp#interested",
            going: "community.lexicon.calendar.rsvp#going",
            notgoing: "community.lexicon.calendar.rsvp#notgoing",
          },
        },
      },
    },
    rsvp: {
      collection: "community.lexicon.calendar.rsvp",
      references: {
        event: {
          collection: "event",
          field: "subject.uri",
        },
      },
    },
  },
});

export async function createTestDbWithSchema(): Promise<Database> {
  const db = createTestDb();
  await initSchema(db, TEST_CONFIG);
  return db;
}

/** Ingest records with TEST_CONFIG baked in. */
export function ingestRecords(
  db: Database,
  events: IngestEvent[],
  options?: {
    skipReplayDetection?: boolean;
    skipDerivedProjections?: boolean;
    existing?: Map<string, ExistingRecordInfo>;
  }
): Promise<void> {
  return coreIngestRecords(db, events, TEST_CONFIG, options).then(() => undefined);
}

export function makeEvent(overrides: Partial<{
  uri: string;
  did: string;
  collection: string;
  rkey: string;
  cid: string | null;
  record: any;
  time_us: number;
  indexed_at: number;
  operation: "create" | "update" | "delete";
}> = {}) {
  // A given URI implies its own repo and record key, as ingest requires.
  const [uriDid, , uriRkey] = overrides.uri?.slice("at://".length).split("/") ?? [];
  return {
    uri: overrides.uri ?? "at://did:plc:test/community.lexicon.calendar.event/abc",
    did: overrides.did ?? uriDid ?? "did:plc:test",
    collection: overrides.collection ?? "community.lexicon.calendar.event",
    rkey: overrides.rkey ?? uriRkey ?? "abc",
    cid: overrides.cid ?? "bafyabc",
    record: overrides.record !== undefined
      ? (typeof overrides.record === "string" ? overrides.record : JSON.stringify(overrides.record))
      : JSON.stringify({ name: "Test Event", startsAt: "2026-04-01T10:00:00Z", mode: "online" }),
    time_us: overrides.time_us ?? 1000000,
    indexed_at: overrides.indexed_at ?? Date.now(),
    operation: overrides.operation ?? ("create" as const),
  };
}
