import {
  isSpaceAtUriString,
  isSpaceRefString,
  parseAtUriString,
  SPACE_URI_PREFIX,
  SpaceRef,
  type DidString,
  type NsidString,
  type RecordKeyString,
  type SpaceAtUriString,
  type SpaceRefString,
} from "@atproto/syntax";

export interface ParsedSpaceUri {
  uri: SpaceRefString;
  authorityDid: DidString;
  type: NsidString;
  skey: RecordKeyString;
}

export interface ParsedSpaceRecordUri extends Omit<ParsedSpaceUri, "uri"> {
  uri: SpaceAtUriString;
  spaceUri: SpaceRefString;
  writerDid: DidString;
  collection: NsidString;
  rkey: RecordKeyString;
}

export function parseSpaceUri(value: unknown): ParsedSpaceUri {
  if (typeof value !== "string")
    throw new TypeError("Space URI must be a string");
  if (!isSpaceRefString(value))
    throw new TypeError(`Invalid Space URI: ${value}`);
  const parsed = SpaceRef.parse(value);
  return {
    uri: value,
    authorityDid: parsed.spaceDid,
    type: parsed.spaceType,
    skey: parsed.skey,
  };
}

export function formatSpaceUri(input: {
  authorityDid: string;
  type: string;
  skey: string;
}): SpaceRefString {
  return parseSpaceUri(
    `${SPACE_URI_PREFIX}${input.authorityDid}/${input.type}/${input.skey}`,
  ).uri;
}

export function parseSpaceRecordUri(value: unknown): ParsedSpaceRecordUri {
  if (typeof value !== "string") {
    throw new TypeError("Space record URI must be a string");
  }
  if (!isSpaceAtUriString(value) || isSpaceRefString(value)) {
    throw new TypeError(`Invalid Space record URI: ${value}`);
  }
  const parsed = parseAtUriString(value, { strict: true });
  if (
    !parsed.success ||
    !parsed.value.isSpace ||
    !parsed.value.authorDid ||
    !parsed.value.collection ||
    !parsed.value.rkey ||
    parsed.value.query !== undefined ||
    parsed.value.hash !== undefined
  ) {
    throw new TypeError(`Invalid Space record URI: ${value}`);
  }
  const spaceUri = formatSpaceUri({
    authorityDid: parsed.value.authority,
    type: parsed.value.spaceType,
    skey: parsed.value.skey,
  });
  return {
    uri: value,
    spaceUri,
    authorityDid: parsed.value.authority,
    type: parsed.value.spaceType,
    skey: parsed.value.skey as RecordKeyString,
    writerDid: parsed.value.authorDid,
    collection: parsed.value.collection,
    rkey: parsed.value.rkey as RecordKeyString,
  };
}

export function formatSpaceRecordUri(input: {
  spaceUri: string;
  writerDid: string;
  collection: string;
  rkey: string;
}): SpaceAtUriString {
  parseSpaceUri(input.spaceUri);
  const value = `${input.spaceUri}/${input.writerDid}/${input.collection}/${input.rkey}`;
  return parseSpaceRecordUri(value).uri;
}

/** Opaque key consumed by Contrail's protocol-neutral isolated projector. It is
 * stored as text, which PostgreSQL cannot hold a NUL in; `#` cannot occur in a
 * Space URI. */
export function spaceProjectionKey(
  spaceUri: string,
  generation: number,
): string {
  parseSpaceUri(spaceUri);
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new TypeError("Space generation must be a non-negative integer");
  }
  return `${spaceUri}#${generation}`;
}
