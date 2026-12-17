import { spaceUri } from "@atmo-dev/groups";
import type { GroupQuery, GroupsRuntime } from "../src/index.js";

export const calendar = "community.lexicon.calendar.collection";
export const event = "community.lexicon.calendar.event";

/** UTC microseconds. Reject unsupported precision instead of silently rounding
 * different instants onto the same key. The source has passed Lexicon validation. */
export function instantUs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || match[6] === "-00:00") return null;
  const day = Date.parse(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return null;
  const us = Date.parse(value) * 1000 + Number((match[5] ?? "").padEnd(6, "0").slice(3));
  return Number.isSafeInteger(us) ? us : null;
}

// Pass as `orders` to the Spaces worker. A malformed replacement must clear
// the old key, not keep a stale scheduled event. No changes to the signed JSON.
export const orders = {
  [event]: {
    version: 1,
    instant(record: Readonly<Record<string, unknown>>) {
      if (typeof record.name !== "string" || (record.status !== undefined &&
        record.status !== `${event}#scheduled` && record.status !== `${event}#rescheduled`)) return null;
      return instantUs(record.startsAt);
    },
  },
};

// Discovery, login and scope checks are server-side. Keep `fromUs` fixed
// across pages. This order means upcoming starts, not ongoing events.
export function upcoming(index: GroupsRuntime, viewer: GroupQuery["viewer"], groups: string[], fromUs: number, cursor?: string) {
  return index.query({ viewer, spaces: groups.map(did => spaceUri(did, calendar, "self")),
    collection: event, fromUs, limit: 10, cursor });
}
