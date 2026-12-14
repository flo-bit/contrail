// The group host's access rules, as pure functions over the records it decides
// from. A mirror of group host 0.14.0: `rbac.rs` (`roles_of`, `Policy::of`,
// `can_read`, `writes_own`, `Grant::of`, `actions_for`), `group_api.rs`
// (what `getGroup` tells a viewer) and `takedown.rs`. Nothing here reads a
// database or the network, so the same inputs give the host's answer.
//
// The host also decides from two things that are not records, which this
// cannot mirror: a group that is switched off (it serves nothing), and
// read or write access it keeps for single accounts of a space brought to it
// with its members. Both make the host's answer differ from these functions
// in one direction only for reads: the host may say yes where this says no.
// A switched-off group is the exception; its Spaces are refused at the next
// sync.
import { actionsOf, type GroupAction } from "./client/scopes.js";

/** The policy type whose Spaces a group host decides by these rules. */
export const GROUP_POLICY = "org.atgrp.policy";
/** The label that takes content down. */
export const TAKEDOWN = "!takedown";

type Json = Record<string, unknown>;

function object(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
}

/** The strings in a list of them, as the host's `strings` reads one. */
function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** The roles a membership record gives (`roles_of`): none for no record. */
export function rolesOf(membership: unknown): string[] {
  return strings(object(membership)?.roles);
}

export interface PolicyGrant {
  role: string;
  read: boolean;
  write: boolean;
  permissions: string[];
}

/** A Space's `org.atgrp.policy`, as the host reads it (`Policy::of`). */
export interface SpaceRules {
  publicRead: boolean;
  unlisted: boolean;
  grants: PolicyGrant[];
}

/** The group policy inside a Space's published `com.atproto.space.policy`
 * record, or the policy object itself. Null for any other kind of policy
 * (memberspace, managedspace, personalspace) and for no record: the host
 * decides those by other rules, which are not mirrored. */
export function rulesOf(published: unknown): SpaceRules | null {
  const record = object(published);
  const policy = object(record?.policy) ?? record;
  if (!policy || policy.$type !== GROUP_POLICY) return null;
  const grants = Array.isArray(policy.grants) ? policy.grants : [];
  return {
    publicRead: policy.publicRead === true,
    unlisted: policy.unlisted === true,
    grants: grants.map((entry) => {
      const grant = object(entry) ?? {};
      return {
        role: typeof grant.role === "string" ? grant.role : "",
        read: grant.read === true,
        write: grant.write === true,
        permissions: strings(grant.permissions),
      };
    }),
  };
}

/** May a holder of `roles` read the Space (`can_read`)? Anyone, if it is
 * public; else those whose roles are granted `read`. Roles compose by union.
 * False without a group policy. */
export function canRead(
  rules: SpaceRules | null,
  roles: readonly string[],
): boolean {
  if (!rules) return false;
  return (
    rules.publicRead ||
    rules.grants.some((grant) => grant.read && roles.includes(grant.role))
  );
}

/** Whether a holder of `roles` writes their own records in the Space
 * (`writes_own`). Never by `publicRead`. */
export function canWrite(
  rules: SpaceRules | null,
  roles: readonly string[],
): boolean {
  if (!rules) return false;
  return rules.grants.some(
    (grant) => grant.write && roles.includes(grant.role),
  );
}

/** A role's group-wide grant, by its record (`Grant::of`). */
export interface RoleGrant {
  /** The role record's key. */
  role: string;
  permissions: string[];
  canAssign: string[];
}

export function roleGrant(role: string, record: unknown): RoleGrant {
  const raw = object(record);
  return {
    role,
    permissions: strings(raw?.permissions),
    canAssign: strings(raw?.canAssign),
  };
}

/** Every action a holder of `roles` has across the group, by union
 * (`actions_for`), in the host's order (sorted). */
export function actionsFor(
  grants: readonly RoleGrant[],
  roles: readonly string[],
): GroupAction[] {
  const held = grants
    .filter((grant) => roles.includes(grant.role))
    .flatMap((grant) => grant.permissions);
  return [...actionsOf(held)].sort();
}

/** What the host's `getGroup` says of the person asking. */
export interface Standing {
  /** They hold at least one role: the host counts nothing else. */
  member: boolean;
  roles: string[];
  /** A hint for which controls to show. The host decides every write. */
  actions: GroupAction[];
}

/** A person's standing from their membership record (or none) and the
 * group's role records. */
export function standingOf(
  membership: unknown,
  grants: readonly RoleGrant[],
): Standing {
  const roles = rolesOf(membership);
  return {
    member: roles.length > 0,
    roles,
    actions: actionsFor(grants, roles),
  };
}

/** RFC 3339 as atproto writes it and the host's `millis_of` takes it: UTC or
 * an offset (not `-00:00`), fractions allowed. Null for anything else. */
function millisOf(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(
      text,
    );
  if (!match || match[8] === "-00:00") return null;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : at;
}

const isDid = (value: string) => /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/.test(value);

/** A label record with who wrote it. */
export interface LabelRecord {
  /** The repo it is in. Only the group's own labels count. */
  did: string;
  value: unknown;
}

/** What a group's takedowns take out of one of its Spaces (`TakenDown`). */
export interface TakenDown {
  /** Whether the record at `uri`, written by `repo`, as it is at `cid`, is
   * taken down. */
  hides(uri: string, repo: string, cid: string): boolean;
  /** Whether everything of `repo` is. */
  hidesAccount(repo: string): boolean;
  readonly empty: boolean;
}

/** The group's `!takedown` labels in force (`taken_down`): those written in
 * the Space itself (`here`), and those on accounts written in the members
 * Space (`everywhere`), which cover every Space of the group. A label on an
 * account takes out all it wrote; one on a record takes out that record, or
 * only the version it names. A label past its `exp` counts for nothing, and
 * so does one the group did not write. For the members Space itself pass its
 * labels as `here` and nothing as `everywhere`. */
export function takenDown(
  group: string,
  here: readonly LabelRecord[],
  everywhere: readonly LabelRecord[] = [],
  now = Date.now(),
): TakenDown {
  const accounts = new Set<string>();
  const records: Array<[uri: string, version: string | null]> = [];
  for (const label of [...here, ...everywhere]) {
    if (label.did !== group) continue;
    const value = object(label.value);
    if (!value || value.val !== TAKEDOWN) continue;
    const exp = millisOf(value.exp);
    if (exp !== null && exp <= now) continue;
    const uri = typeof value.uri === "string" ? value.uri : "";
    if (isDid(uri)) accounts.add(uri);
    else records.push([uri, typeof value.cid === "string" ? value.cid : null]);
  }
  return {
    empty: accounts.size === 0 && records.length === 0,
    hidesAccount: (repo) => accounts.has(repo),
    hides: (uri, repo, cid) =>
      accounts.has(repo) ||
      records.some(
        ([at, version]) => at === uri && (version === null || version === cid),
      ),
  };
}
