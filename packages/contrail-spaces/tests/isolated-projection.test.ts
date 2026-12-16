import { describe, expect, it } from "vitest";
import {
  createIngestEvent,
  getIngestDiagnostics,
  ingestRecords,
  initSchema,
  queryRecords,
  resolveConfig,
} from "@atmo-dev/contrail";
import { createTestDb } from "./helpers";
import {
  createIsolatedProjection,
  deleteIsolatedWriterStatements,
  initIsolatedProjection,
  listIsolatedWriterRecords,
  queryIsolatedRecords,
  rebuildIsolatedCountsStatements,
} from "../src/isolated-projection";

let hasFts5 = false;
try {
  const testDb = createTestDb();
  await testDb
    .prepare("CREATE VIRTUAL TABLE __isolated_fts_test USING fts5(content)")
    .run();
  hasFts5 = true;
} catch {}

const config = resolveConfig({
  namespace: "garden.atmo.circle",
  profiles: [],
  collections: {
    note: {
      collection: "garden.atmo.circle.note",
      searchable: hasFts5 ? ["text"] : false,
      queryable: { createdAt: { type: "range" } },
      relations: {
        reactions: { collection: "reaction", field: "subject.uri" },
      },
    },
    reaction: {
      collection: "garden.atmo.circle.reaction",
      references: {
        note: { collection: "note", field: "subject.uri" },
      },
    },
  },
});

const scope = (space: string, generation = 1) => ({
  kind: "isolated" as const,
  key: `${space}#${generation}`,
});

function event(input: {
  space: string;
  did?: string;
  collection?: "note" | "reaction";
  rkey?: string;
  value?: Record<string, unknown>;
  operation?: "create" | "update" | "delete";
  revision?: string;
}) {
  const did = input.did ?? "did:plc:alice";
  const short = input.collection ?? "note";
  const collection = `garden.atmo.circle.${short}`;
  const rkey = input.rkey ?? "one";
  return createIngestEvent({
    uri: `${input.space}/${did}/${collection}/${rkey}`,
    did,
    collection,
    rkey,
    operation: input.operation ?? "create",
    cid: input.operation === "delete" ? null : `bafy-${input.revision ?? "1"}`,
    value: input.value ?? {
      text: "private hello",
      createdAt: "2026-08-21T00:00:00Z",
    },
    timeUs: 1_000_000,
    source: {
      id: `space:${input.space}`,
      revision: input.revision ?? "1",
      time_us: 1_000_000,
    },
  });
}

async function project(
  db: ReturnType<typeof createTestDb>,
  target: Parameters<typeof createIsolatedProjection>[0],
  events: ReturnType<typeof event>[],
  authoritativeSourceObservation = false,
) {
  return ingestRecords(db, events, config, {
    projection: createIsolatedProjection(target),
    authoritativeSourceObservation,
  });
}

describe("isolated projection", () => {
  it("keeps public and colliding Space rows physically isolated", async () => {
    const db = createTestDb();
    await initSchema(db, config);
    await initIsolatedProjection(db, config);
    const alice = "at:space/did:plc:alice/garden.atmo.circle/self";
    const carol = "at:space/did:plc:carol/garden.atmo.circle/self";

    await project(
      db,
      scope(alice),
      [event({ space: alice })],
    );
    await project(
      db,
      scope(carol),
      [event({ space: carol, value: { text: "other secret" } })],
    );

    const aliceRows = await queryIsolatedRecords(db, config, {
      scope: scope(alice),
      collection: "note",
    });
    const carolRows = await queryIsolatedRecords(db, config, {
      scope: scope(carol),
      collection: "note",
    });
    expect(aliceRows.records).toHaveLength(1);
    expect(JSON.parse(aliceRows.records[0].record!)).toMatchObject({
      text: "private hello",
    });
    expect(JSON.parse(carolRows.records[0].record!)).toMatchObject({
      text: "other secret",
    });
    expect(
      (await queryRecords(db, config, { collection: "note" })).records,
    ).toEqual([]);
    // A duplicate produces a private superseded decision, never public diagnostics.
    await project(
      db,
      scope(alice),
      [event({ space: alice })],
    );
    expect(
      (await getIngestDiagnostics(db)).every((entry) => entry.total === 0),
    ).toBe(true);
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM record_versions").first(),
    ).toEqual({ n: 0 });
  });

  it("searches when available, resolves references, and counts across writers", async () => {
    const db = createTestDb();
    await initIsolatedProjection(db, config);
    const space = "at:space/did:plc:alice/garden.atmo.circle/self";
    const note = event({ space });
    await project(
      db,
      scope(space),
      [note],
    );
    await project(
      db,
      scope(space),
      [
        event({
          space,
          did: "did:plc:bob",
          collection: "reaction",
          value: {
            subject: { uri: note.uri, cid: note.cid },
            createdAt: "2026-08-21T00:00:01Z",
          },
        }),
      ],
    );

    const notes = await queryIsolatedRecords(db, config, {
      scope: scope(space),
      collection: "note",
      ...(hasFts5 ? { search: "hello" } : {}),
    });
    expect(notes.records[0].counts).toEqual({ reaction: 1 });

    const reactions = await queryIsolatedRecords(db, config, {
      scope: scope(space),
      collection: "reaction",
    });
    expect(reactions.references?.[note.uri]?.uri).toBe(note.uri);

    await db.batch([
      ...deleteIsolatedWriterStatements(db, config, scope(space), "did:plc:bob"),
      ...rebuildIsolatedCountsStatements(db, config, scope(space)),
    ]);
    expect(
      await listIsolatedWriterRecords(db, scope(space), "did:plc:bob"),
    ).toEqual([]);
    expect(
      (
        await queryIsolatedRecords(db, config, {
          scope: scope(space),
          collection: "reaction",
        })
      ).records,
    ).toEqual([]);
    const afterRemoval = await queryIsolatedRecords(db, config, {
      scope: scope(space),
      collection: "note",
    });
    expect(afterRemoval.records[0].counts).toBeUndefined();
  });

  it("additively migrates relation-count columns on an existing schema", async () => {
    const db = createTestDb();
    const initial = resolveConfig({
      namespace: "garden.atmo.circle",
      profiles: [],
      collections: {
        note: { collection: "garden.atmo.circle.note" },
        reaction: { collection: "garden.atmo.circle.reaction" },
      },
    });
    await initIsolatedProjection(db, initial);
    await initIsolatedProjection(db, config);

    const space = "at:space/did:plc:alice/garden.atmo.circle/self";
    const note = event({ space });
    await project(
      db,
      scope(space),
      [note],
    );
    await project(
      db,
      scope(space),
      [
        event({
          space,
          did: "did:plc:bob",
          collection: "reaction",
          value: {
            subject: { uri: note.uri },
            createdAt: "2026-08-21T00:00:01Z",
          },
        }),
      ],
    );

    const result = await queryIsolatedRecords(db, config, {
      scope: scope(space),
      collection: "note",
    });
    expect(result.records[0].counts).toEqual({ reaction: 1 });
  });

  it("counts relations whose names have capitals", async () => {
    // PostgreSQL folds unquoted table and column names to lower case.
    const mixed = resolveConfig({
      namespace: "garden.atmo.circle",
      profiles: [],
      collections: {
        circleNote: {
          collection: "garden.atmo.circle.circleNote",
          relations: {
            reactions: { collection: "noteReaction", field: "subject.uri" },
          },
        },
        noteReaction: { collection: "garden.atmo.circle.noteReaction" },
      },
    });
    const db = createTestDb();
    await initIsolatedProjection(db, mixed);
    await initIsolatedProjection(db, mixed);
    const space = "at:space/did:plc:alice/garden.atmo.circle/self";
    const write = (did: string, short: string, value: Record<string, unknown>) => {
      const collection = `garden.atmo.circle.${short}`;
      return ingestRecords(
        db,
        [
          createIngestEvent({
            uri: `${space}/${did}/${collection}/one`,
            did,
            collection,
            rkey: "one",
            operation: "create",
            cid: "bafy-1",
            value,
            timeUs: 1_000_000,
            source: { id: `space:${space}`, revision: "1", time_us: 1_000_000 },
          }),
        ],
        mixed,
        {
          projection: createIsolatedProjection(scope(space)),
        },
      );
    };
    await write("did:plc:alice", "circleNote", { text: "hello", createdAt: "2026-08-21T00:00:00Z" });
    await write("did:plc:bob", "noteReaction", {
      subject: { uri: `${space}/did:plc:alice/garden.atmo.circle.circleNote/one` },
      createdAt: "2026-08-21T00:00:01Z",
    });

    const result = await queryIsolatedRecords(db, mixed, {
      scope: scope(space),
      collection: "circleNote",
    });
    expect(result.records[0].counts).toEqual({ noteReaction: 1 });
  });

  it("keeps one copy: an update replaces it and a removal leaves nothing behind", async () => {
    const db = createTestDb();
    await initIsolatedProjection(db, config);
    const space = "at:space/did:plc:alice/garden.atmo.circle/self";
    await project(db, scope(space), [
      event({ space, revision: "1", value: { text: "old words" } }),
      event({ space, rkey: "two", revision: "1", value: { text: "second" } }),
      event({ space, did: "did:plc:bob", revision: "1", value: { text: "bob" } }),
    ]);
    await project(
      db,
      scope(space),
      [
        event({ space, revision: "2", operation: "update", value: { text: "recovered" } }),
        event({ space, rkey: "two", revision: "2", operation: "delete" }),
      ],
      true,
    );

    const result = await queryIsolatedRecords(db, config, {
      scope: scope(space),
      collection: "note",
      did: "did:plc:alice",
    });
    expect(result.records.map((row) => JSON.parse(row.record!).text)).toEqual([
      "recovered",
    ]);
    // Exactly one physical row per record, and the tombstone is not "held".
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM isolated_records_note").first(),
    ).toEqual({ n: 2 });
    expect(
      await listIsolatedWriterRecords(db, scope(space), "did:plc:alice"),
    ).toEqual([
      {
        uri: `${space}/did:plc:alice/garden.atmo.circle.note/one`,
        collection: "garden.atmo.circle.note",
        rkey: "one",
        cid: "bafy-2",
        cursor: null,
      },
    ]);
    if (hasFts5) {
      const old = await queryIsolatedRecords(db, config, {
        scope: scope(space),
        collection: "note",
        search: "old",
      });
      expect(old.records).toEqual([]);
    }

    await db.batch(
      deleteIsolatedWriterStatements(db, config, scope(space), "did:plc:alice"),
    );
    const left = await queryIsolatedRecords(db, config, {
      scope: scope(space),
      collection: "note",
    });
    expect(left.records.map((row) => row.did)).toEqual(["did:plc:bob"]);
    if (hasFts5) {
      expect(
        await db.prepare("SELECT COUNT(*) AS n FROM isolated_fts_note_rows").first(),
      ).toEqual({ n: 1 });
      expect(
        await db.prepare("SELECT COUNT(*) AS n FROM isolated_fts_note").first(),
      ).toEqual({ n: 1 });
    }
  });

  it("lists what a writer holds in bounded pages, in another scope's absence", async () => {
    const db = createTestDb();
    await initIsolatedProjection(db, config);
    const space = "at:space/did:plc:alice/garden.atmo.circle/self";
    const other = "at:space/did:plc:carol/garden.atmo.circle/self";
    await project(
      db,
      scope(space),
      Array.from({ length: 7 }, (_, index) =>
        event({ space, rkey: `r${index}`, value: { text: `n${index}` } }),
      ),
    );
    await project(db, scope(other), [event({ space: other })]);
    await project(db, scope(space), [event({ space, did: "did:plc:bob" })]);
    const held = await listIsolatedWriterRecords(db, scope(space), "did:plc:alice", 3);
    expect(held.map((row) => row.rkey)).toEqual(
      Array.from({ length: 7 }, (_, index) => `r${index}`),
    );
  });

  it("escapes FTS5 special characters while preserving prefix matching", async () => {
    const db = createTestDb();
    await initIsolatedProjection(db, config);
    const space = "at:space/did:plc:alice/garden.atmo.circle/self";
    const note = event({ space, value: { text: 'hello "world" foo-bar:baz' } });
    await project(
      db,
      scope(space),
      [note],
    );

    if (hasFts5) {
      const searched = await queryIsolatedRecords(db, config, {
        scope: scope(space),
        collection: "note",
        search: '"world" foo-bar:baz*',
      });
      expect(searched.records).toHaveLength(1);

      const prefixed = await queryIsolatedRecords(db, config, {
        scope: scope(space),
        collection: "note",
        search: "hel*",
      });
      expect(prefixed.records).toHaveLength(1);
    }
  });
});
