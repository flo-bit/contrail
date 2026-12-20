import { describe, expect, it } from "vitest";
import {
  formatSpaceRecordUri,
  formatSpaceUri,
  parseSpaceRecordUri,
  parseSpaceUri,
  spaceProjectionKey,
} from "../src/uri";

describe("Space URIs", () => {
  const space = "at:space/did:plc:alice/garden.atmo.circle/self";
  const legacySpace = "at://did:plc:alice/space/garden.atmo.circle/self";

  it("round trips an exact Space and record URI", () => {
    expect(
      formatSpaceUri({
        authorityDid: "did:plc:alice",
        type: "garden.atmo.circle",
        skey: "self",
      }),
    ).toBe(space);
    expect(parseSpaceUri(space)).toMatchObject({
      uri: space,
      authorityDid: "did:plc:alice",
      type: "garden.atmo.circle",
      skey: "self",
    });
    const record = formatSpaceRecordUri({
      spaceUri: space,
      writerDid: "did:plc:bob",
      collection: "garden.atmo.circle.note",
      rkey: "3mtest",
    });
    expect(record).toBe(
      `${space}/did:plc:bob/garden.atmo.circle.note/3mtest`,
    );
    expect(parseSpaceRecordUri(record)).toMatchObject({
      uri: record,
      spaceUri: space,
      writerDid: "did:plc:bob",
      collection: "garden.atmo.circle.note",
      rkey: "3mtest",
    });
  });

  it("rejects legacy alpha Space URIs strictly", () => {
    expect(() => parseSpaceUri(legacySpace)).toThrow();
    expect(() =>
      parseSpaceRecordUri(
        `${legacySpace}/did:plc:bob/garden.atmo.circle.note/3mtest`,
      ),
    ).toThrow();
  });

  it("keeps recreated Space generations distinct", () => {
    expect(spaceProjectionKey(space, 1)).not.toBe(spaceProjectionKey(space, 2));
  });

  it("keeps projection keys storable as PostgreSQL text", () => {
    expect(spaceProjectionKey(space, 2)).toBe(`${space}#2`);
    expect(spaceProjectionKey(space, 2)).not.toContain("\u0000");
    expect(() => parseSpaceUri(`${space}#2`)).toThrow();
  });

  it("rejects ordinary, handle-based, space-ref-as-record, and overlong paths", () => {
    expect(() =>
      parseSpaceUri("at://did:plc:alice/garden.atmo.circle/self"),
    ).toThrow();
    expect(() =>
      parseSpaceUri("at:space/alice.bsky.social/garden.atmo.circle/self"),
    ).toThrow();
    expect(() => parseSpaceRecordUri(space)).toThrow();
    expect(() =>
      parseSpaceRecordUri(
        `${space}/did:plc:bob/garden.atmo.circle.note/a/extra`,
      ),
    ).toThrow();
  });
});
