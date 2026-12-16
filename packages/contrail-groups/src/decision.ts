// Whether a person may read a stored group Space, from facts already loaded.
// Pure: no reads, no clock of its own. The index's own decision (`computed`
// in index.ts) and the bounded reader (`read.ts`) both decide with exactly
// these functions, so there is one rule and two ways of loading its facts.
import { canRead, rolesOf, rulesOf } from "./rules.js";
import type { PersonRow, SpaceRow } from "./store.js";

/** What is known of how current one stored Space is. */
export interface SpaceTimes {
  /** The row kept here for it; null when nobody opened it yet. */
  row: SpaceRow | null;
  /** `authoritySyncedAt`: when the group's own repo in it was last known
   * read to the end. */
  at: number | null;
}

export interface Windows {
  now: number;
  /** How old the roster may be (`rosterMaxAgeMs`). */
  rosterMaxAgeMs: number;
  /** How long a proof of membership lasts (`membersWarmMs`). */
  membersWarmMs: number;
}

export const freshAt = (at: number | null | undefined, { now, rosterMaxAgeMs }: Windows) =>
  typeof at === "number" && now - at < rosterMaxAgeMs;

/** Whether the copy of that time kept here settles it: still fresh, and
 * from after the application's last write to the Space. */
export const currentRow = (row: SpaceRow | null | undefined, windows: Windows) =>
  Boolean(row && row.checkedAt > row.wroteAt && freshAt(row.checkedAt, windows));

/** When the Space was last known current, or 0 when that is from before the
 * application last wrote to it: what was read before a write is not the
 * Space now. */
export function syncedAtOf({ row, at }: SpaceTimes, windows: Windows): number {
  if (row && currentRow(row, windows)) return row.checkedAt;
  const found = at ?? 0;
  return found > (row?.wroteAt ?? 0) ? found : 0;
}

export interface Evidence {
  /** The exact combination a host acceptance is remembered for. */
  key: string;
  roles: string[];
  member: boolean;
  /** The stored policy lets these roles read. */
  allowed: boolean;
}

/** A roster and a policy from different times are not proof that the person
 * ever had access: the combination of both generations, the person's roles
 * and the policy's CID is. Null when the Space is not there to decide on. */
export function evidenceOf(input: {
  /** The members Space's generation; null when it is not served here. */
  roster: number | null;
  /** The target's generation (the roster's, for the members Space). */
  target: number | null;
  times: SpaceTimes;
  membership: unknown;
  policy: { cid?: string | null; value: unknown } | null | undefined;
  windows: Windows;
}): Evidence | null {
  const { roster, target, times, policy } = input;
  if (target === null || times.at === null || !syncedAtOf(times, input.windows)) return null;
  const roles = rolesOf(input.membership);
  const rules = rulesOf(policy?.value);
  if (!policy?.cid || !rules) return null;
  return {
    key: JSON.stringify([roster ?? undefined, target, roles, policy.cid]),
    roles,
    member: roles.length > 0,
    allowed: roles.length > 0 && canRead(rules, roles),
  };
}

/** The host accepted this person on exactly this evidence, in the epoch
 * they are in now, and has not refused them since. */
export const accepted = (person: PersonRow, evidence: Evidence | null): evidence is Evidence =>
  !person.refused &&
  evidence !== null &&
  person.accepted?.epoch === person.epoch &&
  person.accepted.evidence === evidence.key;

/** The last step, once the evidence is the accepted one. A role the policy
 * lets read needs a live proof of membership and a fresh roster. Anything
 * else is a host's own exception and needs the live personal grant; it
 * cannot be inferred from a missing membership after a normal grant. */
export function reads(input: {
  person: PersonRow;
  evidence: Evidence;
  hasLease: boolean;
  rosterFresh: boolean;
  windows: Windows;
}): boolean {
  const { person, evidence, windows } = input;
  return evidence.allowed
    ? person.provenAt !== null &&
        windows.now - person.provenAt < windows.membersWarmMs &&
        input.rosterFresh
    : input.hasLease && (!evidence.member || input.rosterFresh);
}

/** What a later decision is compared to. */
export const decisionEvidence = (person: PersonRow, evidence: Evidence) =>
  JSON.stringify([person.epoch, evidence.key, evidence.allowed]);

/** The whole decision from every fact at once. */
export function decide(input: {
  person: PersonRow;
  roster: number | null;
  target: number | null;
  times: SpaceTimes;
  /** The members Space's times (the same object for the members Space). */
  members: SpaceTimes;
  membership: unknown;
  policy: { cid?: string | null; value: unknown } | null | undefined;
  hasLease: boolean;
  windows: Windows;
}): { read: boolean; evidence?: string; found: Evidence | null } {
  const found = evidenceOf(input);
  if (!accepted(input.person, found)) return { read: false, found };
  const read = reads({
    person: input.person,
    evidence: found,
    hasLease: input.hasLease,
    rosterFresh: freshAt(syncedAtOf(input.members, input.windows), input.windows),
    windows: input.windows,
  });
  return { read, evidence: decisionEvidence(input.person, found), found };
}
