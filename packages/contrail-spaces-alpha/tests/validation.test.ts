import { readFile } from "node:fs/promises";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { serializeRecord } from "@atproto/space";
import {
  bindRecordValidationProvider,
  createIngestEvent,
  resolveConfig,
  validateCanonicalRecord,
} from "@atmo-dev/contrail";
import { createSpaceRecordValidation } from "../src/validation";

const rsvp = JSON.parse(
  await readFile(
    new URL("./fixtures/calendar-rsvp.json", import.meta.url),
    "utf8",
  ),
);
const strongRef = JSON.parse(
  await readFile(
    new URL("./fixtures/strong-ref.json", import.meta.url),
    "utf8",
  ),
);
const collection = "community.lexicon.calendar.rsvp";
const rkey = "3h4oqw2vvxpwz";
const space = "at:space/did:plc:alice/rsvp.atmo.privateEvent/dinner";
const eventUri = `${space}/did:plc:alice/community.lexicon.calendar.event/${rkey}`;
const legacyEventUri = `at://did:plc:alice/space/rsvp.atmo.privateEvent/dinner/did:plc:alice/community.lexicon.calendar.event/${rkey}`;

describe("private calendar Lexicon validation", () => {
  it("validates the real calendar RSVP Lexicon strictly with a Space strongRef and retains CID checks", async () => {
    const config = resolveConfig({
      namespace: "rsvp.atmo.private",
      collections: { rsvp: { collection, validate: true } },
    });
    const validation = createSpaceRecordValidation(
      [rsvp, strongRef],
      [collection],
    );
    await validation.ready;
    bindRecordValidationProvider(config, validation.validate);
    const record = {
      $type: collection,
      status: "community.lexicon.calendar.rsvp#going",
      subject: {
        uri: eventUri,
        cid: "bafyreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy",
      },
    };
    const serialized = await serializeRecord(collection, rkey, record);
    const event = createIngestEvent({
      uri: `${space}/did:plc:bob/${collection}/${rkey}`,
      did: "did:plc:bob",
      collection,
      rkey,
      operation: "create",
      cid: serialized.cid.toString(),
      value: record,
      timeUs: 1,
      source: { id: "space", revision: "1", time_us: 1 },
    });
    expect(await validateCanonicalRecord(config, event, record)).toBeNull();

    // Legacy `at://{did}/space/...` URIs are rejected strictly.
    const legacyRecord = {
      ...record,
      subject: { ...record.subject, uri: legacyEventUri },
    };
    const legacySerialized = await serializeRecord(
      collection,
      rkey,
      legacyRecord,
    );
    expect(
      await validateCanonicalRecord(
        config,
        { ...event, cid: legacySerialized.cid.toString() },
        legacyRecord,
      ),
    ).toBe("lexicon_validation");

    expect(
      await validateCanonicalRecord(
        config,
        { ...event, cid: "invalid" },
        record,
      ),
    ).toBe("cid_mismatch");
    expect(
      await validateCanonicalRecord(config, event, {
        ...record,
        subject: { ...record.subject, uri: "https://not-an-at-uri" },
      }),
    ).toBe("lexicon_validation");
  });

  it("enforces strict string format validation such as datetime", async () => {
    const noteCollection = "garden.atmo.circle.note";
    const noteLexicon = {
      lexicon: 1,
      id: noteCollection,
      defs: {
        main: {
          type: "record",
          key: "tid",
          record: {
            type: "object",
            required: ["createdAt"],
            properties: {
              createdAt: { type: "string", format: "datetime" },
            },
          },
        },
      },
    };
    const validation = createSpaceRecordValidation(
      [noteLexicon],
      [noteCollection],
    );
    await validation.ready;
    expect(
      await validation.validate({
        collection: noteCollection,
        rkey,
        record: {
          $type: noteCollection,
          createdAt: "2026-11-28T00:00:00.000Z",
        },
        strict: true,
      }),
    ).toBe(true);
    expect(
      await validation.validate({
        collection: noteCollection,
        rkey,
        record: {
          $type: noteCollection,
          createdAt: "not-a-datetime",
        },
        strict: true,
      }),
    ).toBe(false);
  });
  it("fails setup on missing referenced documents rather than relaxing strongRef", async () => {
    await expect(
      createSpaceRecordValidation([rsvp], [collection]).ready,
    ).rejects.toThrow();
  });
});
