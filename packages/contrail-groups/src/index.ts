// Groups on Contrail Spaces. The rule: a group is read from the local index;
// its host is asked only to sync and to write.
//
// Spaces already syncs a group's Spaces and serves them to a person whose
// own delegation the host accepted. This adds what makes the host
// unnecessary on a normal read: reuse an exact host acceptance only while
// its roster and policy evidence still agrees.
import type {
  CredentialRenewal,
  IntegratedSpacesRuntime,
  SpaceTypeConfig,
  SpacesWorkerEnv,
  SpacesWorkerOptions,
} from "@atmo-dev/contrail-spaces";
import type { GroupClient } from "./client/group.js";
import type { GroupRef } from "./client/hosts.js";
import {
  ABOUT_COLLECTION,
  CONFIG_COLLECTION,
  CONFIRMATION_COLLECTION,
  LABEL_COLLECTION,
  MEMBERSHIP_COLLECTION,
  ROLE_COLLECTION,
  RULE_COLLECTION,
  SPACE_INDEX_COLLECTION,
  SPACE_POLICY_COLLECTION,
  membersSpaceUri,
  membershipRkey,
  metaSpaceUri,
  parseSpaceRecordUri,
  parseSpaceUri,
  spaceRecordUri,
} from "./client/ids.js";
import { metaOf, type GroupMeta } from "./client/meta.js";
import type { PersonClient } from "./client/person.js";
import { rosterOf, type GroupRoster } from "./client/roster.js";
import type { SpaceRepo } from "./client/space/repo.js";
import {
  GROUP_POLICY,
  actionsFor,
  canRead,
  roleGrant,
  rolesOf,
  rulesOf,
  standingOf,
  takenDown,
  type Standing,
  type TakenDown,
} from "./rules.js";
import {
  EVERY_SPACE,
  MEMBERS_COLLECTIONS,
  MEMBERS_SPACE_TYPE,
  META_COLLECTIONS,
  META_SPACE_TYPE,
  groupCollections,
  groupLexicons,
} from "./schema.js";
import {
  groupsStore,
  type GroupsDatabase,
  type GroupsStore,
  type SpaceRow,
} from "./store.js";

export * from "./rules.js";
export {
  EVERY_SPACE,
  MEMBERS_COLLECTIONS,
  META_COLLECTIONS,
  groupCollections,
  groupLexicons,
} from "./schema.js";
export type { GroupMeta } from "./client/meta.js";
export type { GroupRoster, RosterMember } from "./client/roster.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A visit is written down at most this often. */
const VISIT_STEP = MINUTE;
/** People asked to sponsor one renewal, beyond the group's own session. */
const SPONSOR_POOL = 50;
/** A group session its host refused for a Space is left alone this long. */
const GROUP_RETRY = 24 * HOUR;
/** Labels read from one Space for its takedowns. Past this nothing of the
 * Space is shown, rather than something a label beyond it took down. */
const LABEL_LIMIT = 10_000;
/** Spaces lets one renewal try at most 20 sponsors, the last call included. */
const MAX_SPONSORS = 19;

export interface GroupsIndexOptions<Env extends SpacesWorkerEnv = SpacesWorkerEnv> {
  /** Origins of the group hosts this application lets decide access to
   * their groups' Spaces. A Space of any other host is never served from
   * here. */
  hosts: readonly string[];
  /** How old the synced roster may be for read access to be computed from
   * it (default 5 minutes). Past that the members Space is refreshed with
   * the visitor's own delegation before anything private is served. It is
   * also how long a removed member can still be shown what is stored. */
  rosterMaxAgeMs?: number;
  /** How long after the last visit to a group its members and meta Spaces
   * are kept in sync without anyone present (default 7 days). */
  membersWarmMs?: number;
  /** How long after it was last opened a content Space is kept in sync
   * without anyone present (default 24 hours). */
  contentWarmMs?: number;
  /** A delegation token for `space`, minted from a session the application
   * can restore for `did`: a member, or the group itself (`did === group`).
   * Null when it holds no such session. Without this nothing is kept in
   * sync while nobody is present. */
  delegation?: (
    input: { did: string; space: string; group: string },
    context: { env: Env },
  ) => Promise<string | null>;
  /** How many sponsors one renewal may try before giving up (default 4, at
   * most 19). */
  maxSponsors?: number;
  /** The binding of the database Spaces uses (default `DB`). */
  database?: string;
}

/** How a Space was opened for a visitor. */
export interface Opened {
  read: boolean;
  /** Who to read as: pass it as `userDid` to the Spaces runtime and to the
   * views here. Absent for a public read, which names nobody. */
  as?: string;
  /** `roster`: computed from the synced roster and policy, no host call.
   * `grant`: the host accepted this person for this Space a moment ago.
   * `host`: the host was just asked. `public`: anyone may read. */
  via?: "roster" | "grant" | "host" | "public";
  /** Why not, when the host was asked: it said no, the person must sign in
   * again, or it could not be reached. */
  reason?: "refused" | "reauthorize" | "unavailable";
}

export interface GroupsRuntime {
  /** Decide whether a visitor may read a Space of a group now, and say who
   * to read it as. Local when the roster is fresh; otherwise the members
   * Space is refreshed with the visitor's own delegation first. A stale
   * content Space is served as stored and refreshed in the background.
   * `delegation` mints the visitor's token for a Space and is called only
   * when the host has to be asked. When it throws, that is a reason, not an
   * error: `reauthorize` for a 4xx `status` on what it threw, `unavailable`
   * for anything else. A public Space is still served. */
  open(input: {
    userDid?: string;
    space: string;
    delegation?: (space: string) => Promise<string>;
  }): Promise<Opened>;
  /** A person's standing in a group, from the synced roster: what the
   * host's `getGroup` says of them. For the person themself; pass only a
   * DID the application authenticated. Null when the group's members Space
   * is not synced here. `fresh` is false when the roster is older than
   * `rosterMaxAgeMs`. */
  standing(input: {
    userDid: string;
    group: string;
  }): Promise<(Standing & { fresh: boolean }) | null>;
  /** The group's name, picture and join policy from its meta Space. Null
   * when `userDid` (or anyone, without it) cannot read it here. */
  info(input: { userDid?: string; group: string }): Promise<GroupMeta | null>;
  /** Members, roles, rules and listed Spaces from the members Space. Null
   * when `userDid` cannot read it here. */
  roster(input: {
    userDid?: string;
    group: string;
    /** Most memberships read (default 1000). */
    max?: number;
  }): Promise<GroupRoster | null>;
  /** What the group's takedowns hide in one of its Spaces. Apply it to
   * every list of that Space's records before showing them. */
  takedowns(input: { space: string; now?: number; signedOut?: boolean }): Promise<TakenDown>;
  /** Groups this person proved membership of here, newest first. */
  groups(input: { userDid: string }): Promise<string[]>;
  /** The application just removed this person, or they left: drop
   * everything that lets them read the group here, now. */
  removed(input: { userDid: string; group: string }): Promise<void>;
  /** The application just wrote to the group: sync again before the next
   * read. Without `space`, the members and meta Spaces. Failures are
   * swallowed; the next visit past the roster window asks the host. */
  changed(input: { group: string; space?: string; repo?: string }): Promise<void>;
  /** A person's client whose writes do that by themselves. */
  person(client: PersonClient): PersonClient;
  /** A group's client whose writes do that by themselves. */
  group(client: GroupClient): GroupClient;
  /** An account's own records in Spaces (a member's posts, the group's
   * labels), synced here straight after each write. */
  repo(client: SpaceRepo): SpaceRepo;
}

type Spaces<Env extends SpacesWorkerEnv> = {
  integrated(env: Env, ctx: ExecutionContext): IntegratedSpacesRuntime;
};

export interface GroupsIndex<Env extends SpacesWorkerEnv = SpacesWorkerEnv> {
  /** The Space types every group has (`org.atgrp.meta`, `org.atgrp.members`). */
  readonly spaceTypes: Record<string, SpaceTypeConfig>;
  /** The Space type for one of the application's own kinds of group Space:
   * its collections plus the policy and labels every group Space carries. */
  contentType(collections: readonly string[]): SpaceTypeConfig;
  /** The application's Spaces options with groups added: collections,
   * schemas, Space types, computed read access and, when `delegation` is
   * set, credential renewal. The group Space types carry their own
   * `accessLeaseMs`, the roster window; the application's is left alone. */
  extend<Options extends SpacesWorkerOptions<Env>>(options: Options): Options;
  /** Give it the worker made from `extend(...)`. */
  attach(spaces: Spaces<Env>): void;
  integrated(env: Env, ctx: ExecutionContext): GroupsRuntime;
}

export class GroupInvalidationError extends Error {
  readonly writeAccepted = true;
  constructor(cause: unknown) {
    super("Group write accepted, local invalidation failed. Do not retry the write.", { cause });
    this.name = "GroupInvalidationError";
  }
}

type Outcome = "refused" | "reauthorize" | "unavailable" | "request";

/** The outcome of a Spaces failure; null for anything else. */
function failure(error: unknown): Outcome | null {
  const outcome = (error as { outcome?: unknown } | null)?.outcome;
  return outcome === "refused" ||
    outcome === "reauthorize" ||
    outcome === "unavailable" ||
    outcome === "request"
    ? outcome
    : null;
}

/** What a delegation that could not be minted means for the visitor: sign
 * in again when their server turned the request down, try later otherwise. */
function unminted(error: unknown): Error {
  if (failure(error)) return error as Error;
  const status = (error as { status?: unknown } | null)?.status;
  const outcome: Outcome =
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
      ? "reauthorize"
      : "unavailable";
  return Object.assign(
    new Error("no delegation could be minted", { cause: error }),
    { outcome },
  );
}

/** Hides everything: the answer when not every label could be read. */
const EVERYTHING: TakenDown = {
  empty: false,
  hides: () => true,
  hidesAccount: () => true,
};

/** Null when Spaces refuses or does not have it; other errors pass. */
async function local<T>(work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch (error) {
    if (failure(error)) return null;
    throw error;
  }
}

interface Row {
  uri: string;
  did: string;
  cid: string;
  value: unknown;
}

/** Records with what a group took down left out. */
export function withoutTakenDown<T extends { uri: string; did: string; cid: string }>(
  records: readonly T[],
  taken: TakenDown,
): T[] {
  return taken.empty
    ? [...records]
    : records.filter((record) => !taken.hides(record.uri, record.did, record.cid));
}

const noContext = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

export function createGroupsIndex<Env extends SpacesWorkerEnv = SpacesWorkerEnv>(
  options: GroupsIndexOptions<Env>,
): GroupsIndex<Env> {
  const hosts = new Set(options.hosts.map((host) => new URL(host).origin));
  const rosterMaxAgeMs = options.rosterMaxAgeMs ?? 5 * MINUTE;
  const membersWarmMs = options.membersWarmMs ?? 7 * 24 * HOUR;
  const contentWarmMs = options.contentWarmMs ?? 24 * HOUR;
  const maxSponsors = options.maxSponsors ?? 4;
  for (const [name, value] of Object.entries({
    rosterMaxAgeMs,
    membersWarmMs,
    contentWarmMs,
    maxSponsors,
  })) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new TypeError(`${name} must be a positive integer`);
  }
  if (maxSponsors > MAX_SPONSORS)
    throw new TypeError(`maxSponsors must be at most ${MAX_SPONSORS}`);
  const binding = options.database ?? "DB";
  /** Content Spaces being refreshed behind a page, one pass each. */
  const refreshing = new Map<string, Promise<void>>();
  let attached: Spaces<Env> | undefined;

  const authority: NonNullable<SpaceTypeConfig["authority"]> = ({ host, published }) =>
    hosts.has(host) && published?.$type === GROUP_POLICY;

  const trust = {
    authority,
    checkLeases: true,
    allowHost: (group, origin, db) => groupsStore(db).pin(group, origin, hosts.has(origin)),
    async allowStored(group, space, db, anonymous) {
      const store = groupsStore(db);
      const origin = await store.origin(group);
      if (!origin || !hosts.has(origin)) return false;
      if (!anonymous) return true;
      const row = await store.space(space);
      return !row?.wroteAt || row.checkedAt > row.wroteAt;
    },
  } satisfies Partial<SpaceTypeConfig>;

  // A grant the host issued itself lasts no longer than the roster may be
  // old, for a group's Spaces and nothing else of the application's.
  const spaceTypes: Record<string, SpaceTypeConfig> = {
    [META_SPACE_TYPE]: {
      collections: META_COLLECTIONS,
      skey: "self",
      ...trust,
      accessLeaseMs: rosterMaxAgeMs,
    },
    [MEMBERS_SPACE_TYPE]: {
      collections: MEMBERS_COLLECTIONS,
      skey: "self",
      ...trust,
      accessLeaseMs: rosterMaxAgeMs,
    },
  };

  /** Everything below reads the stored copy as the group itself, which
   * Spaces always lets read its own Spaces. Nothing here asks a host. */
  const core = (env: Env, ctx: ExecutionContext) => {
    if (!attached) throw new Error("createGroupsIndex: call attach(spaces) first");
    const spaces = attached.integrated(env, ctx);
    const store: GroupsStore = groupsStore(env[binding] as GroupsDatabase);
    const fresh = (at: number | null | undefined) =>
      typeof at === "number" && Date.now() - at < rosterMaxAgeMs;

    const record = async (
      space: string,
      group: string,
      collection: string,
      rkey: string,
    ) => {
      const found = await local(() =>
        spaces.getSpaceRecords<Row>({
          userDid: group,
          space,
          collection,
          uris: [spaceRecordUri(space, group, collection, rkey)],
        }),
      );
      return found?.records[0] ?? null;
    };
    const one = async (...args: Parameters<typeof record>) => (await record(...args))?.value ?? null;

    const all = async (
      userDid: string | undefined,
      space: string,
      collection: string,
      did?: string,
      max = 1000,
    ): Promise<{ rows: Row[]; cutOff: boolean }> => {
      const rows: Row[] = [];
      let cursor: string | undefined;
      do {
        const page = await spaces.listSpaceRecords<Row>({
          userDid,
          space,
          collection,
          limit: 100,
          ...(did ? { did } : {}),
          ...(cursor ? { cursor } : {}),
        });
        rows.push(...page.records);
        cursor = page.cursor;
      } while (cursor && rows.length < max);
      return { rows: rows.slice(0, max), cutOff: Boolean(cursor) || rows.length > max };
    };

    /** The one thing freshness is measured by: when Spaces last knew the
     * group's own repo in this Space read to the end (`authoritySyncedAt`).
     * The roster and every policy are the group's records. A pass that
     * failed, ran out of time, found the repo busy or died does not move
     * it, whatever else it wrote down. */
    const groupSyncedAt = async (space: string, group: string) => {
      const state = await local(() => spaces.getSpaceState({ userDid: group, space }));
      const at = state?.authoritySyncedAt ? Date.parse(state.authoritySyncedAt) : NaN;
      return Number.isFinite(at) ? at : null;
    };

    /** Whether the copy of that time kept here settles it: still fresh,
     * and from after the application's last write to the Space. */
    const current = (row: SpaceRow | null | undefined) =>
      Boolean(row && row.checkedAt > row.wroteAt && fresh(row.checkedAt));

    /** That time, or 0 when it is from before the application last wrote
     * to the Space: what was read before a write is not the Space now. */
    const syncedAt = async (space: string, group: string, known?: SpaceRow | null) => {
      const row = known === undefined ? await store.space(space) : known;
      if (row && current(row)) return row.checkedAt;
      const at = (await groupSyncedAt(space, group)) ?? 0;
      return at > (row?.wroteAt ?? 0) ? at : 0;
    };

    /** An exchange with the host that began at `since` just returned. True
     * only if the group's own repo was read to the end by something that
     * started no earlier; then the copy here is brought up to it. A time
     * from before the exchange says nothing about it. (Compared to the
     * millisecond: a runtime's clock may not move between the two.) */
    const mark = async (space: string, group: string, since: number): Promise<boolean> => {
      const at = await groupSyncedAt(space, group);
      if (at === null || at < since) return false;
      await store.checked(space, at);
      return true;
    };

    const rosterFresh = async (group: string) =>
      fresh(await syncedAt(membersSpaceUri(group), group));

    // A roster and a policy from different times are not proof that the
    // person ever had access. Reuse only a combination actually opened by
    // this person at this host, in these exact Space generations.
    const evidence = async (userDid: string, group: string, space: string) => {
      const members = membersSpaceUri(group);
      const state = (target: string) => local(() => spaces.getSpaceState({ userDid: group, space: target }));
      const roster = await state(members);
      const target = space === members ? roster : await state(space);
      if (!target?.authoritySyncedAt || !(await syncedAt(space, group))) return null;
      const roles = rolesOf(await one(members, group, MEMBERSHIP_COLLECTION, membershipRkey(userDid)));
      const policy = await record(space, group, SPACE_POLICY_COLLECTION, "self");
      const rules = rulesOf(policy?.value);
      if (!policy?.cid || !rules) return null;
      return {
        key: JSON.stringify([roster?.generation, target.generation, roles, policy.cid]),
        member: roles.length > 0,
        allowed: roles.length > 0 && canRead(rules, roles),
      };
    };

    const computed = async (userDid: string, space: string, hasLease = false) => {
      const group = parseSpaceUri(space)?.authority;
      if (!group || await store.refused(userDid, space)) return false;
      const epoch = await store.epoch(userDid, group);
      const snapshot = await evidence(userDid, group, space);
      if (!snapshot || !(await store.accepted(userDid, space, epoch, snapshot.key))) return false;
      // An imported exception needs the live personal lease. It cannot be
      // inferred from a missing membership after a previously normal grant.
      if (!snapshot.allowed) return hasLease && (!snapshot.member || await rosterFresh(group));
      const proven = await store.proof(userDid, group);
      return proven !== null && Date.now() - proven < membersWarmMs && await rosterFresh(group);
    };

    const roleGrants = async (group: string) =>
      (await all(group, membersSpaceUri(group), ROLE_COLLECTION, group)).rows.map(
        (row) => roleGrant(parseSpaceRecordUri(row.uri)?.rkey ?? "", row.value),
      );

    return {
      spaces,
      store,
      fresh,
      one,
      all,
      syncedAt,
      mark,
      current,
      rosterFresh,
      computed,
      evidence,
      roleGrants,
    };
  };

  /** Pick who pays for the next sync credential of a group Space: the
   * group's own session, then admins, then anyone whose role reads it.
   * Null (the Space goes idle and keeps its data) once nobody has visited
   * within the warm limit, or nobody can. */
  const renew = async (
    input: { space: string; refused?: readonly string[] },
    env: Env,
  ): Promise<CredentialRenewal | null | undefined> => {
    const ref = parseSpaceUri(input.space);
    if (!ref) return undefined;
    const { spaces, store, one, roleGrants } = core(env, noContext);
    const row = await store.space(input.space);
    // Never opened through here: not a group Space, the application's own.
    if (!row) return undefined;
    const group = ref.authority;
    const refused = new Set(input.refused ?? []);
    const now = Date.now();
    // The host turned them down for a Space the roster said they read: for
    // the roster itself they are no longer known here, for any other Space
    // only that Space is closed to them.
    for (const did of refused) {
      if (did !== group && ref.type === MEMBERS_SPACE_TYPE)
        await store.unprove(did, group);
      else await store.refuse(did, input.space, now);
    }
    const turnedDown = await store.refusals(input.space);
    const mint = options.delegation;
    const warm =
      ref.type === MEMBERS_SPACE_TYPE || ref.type === META_SPACE_TYPE
        ? membersWarmMs
        : contentWarmMs;
    if (!mint || now - row.visitedAt >= warm) return null;
    if (refused.size >= maxSponsors) return null;
    const sponsor = async (did: string): Promise<CredentialRenewal | null> => {
      // A session that cannot be restored is skipped, not an error.
      const delegation = await mint({ did, space: input.space, group }, { env }).catch(
        () => null,
      );
      return delegation ? { userDid: did, delegation } : null;
    };
    // A group session the host refused is not asked again on every renewal.
    if (now - (turnedDown.get(group) ?? -GROUP_RETRY) >= GROUP_RETRY) {
      const own = await sponsor(group);
      if (own) return own;
    }
    const people = (
      await store.provenPeople(group, now - membersWarmMs, SPONSOR_POOL)
    ).filter((did) => !turnedDown.has(did));
    if (!people.length) return null;
    const members = membersSpaceUri(group);
    const memberships = await local(() =>
      spaces.getSpaceRecords<Row>({
        userDid: group,
        space: members,
        collection: MEMBERSHIP_COLLECTION,
        uris: people.map((did) =>
          spaceRecordUri(members, group, MEMBERSHIP_COLLECTION, membershipRkey(did)),
        ),
      }),
    );
    if (!memberships) return null;
    const grants = (await local(() => roleGrants(group))) ?? [];
    const rules = rulesOf(await one(input.space, group, SPACE_POLICY_COLLECTION, "self"));
    const candidates = people
      .map((did, index) => {
        const roles = rolesOf(memberships.records[index]?.value);
        return {
          did,
          admin: actionsFor(grants, roles).includes("group.configure"),
          reads: rules ? canRead(rules, roles) : false,
          member: roles.length > 0,
        };
      })
      // Before the Space's policy is here, only admins are tried.
      .filter((person) => person.member && (rules ? person.reads : person.admin))
      .sort((a, b) => Number(b.admin) - Number(a.admin));
    for (const person of candidates) {
      const found = await sponsor(person.did);
      if (found) return found;
    }
    return null;
  };

  const integrated = (env: Env, ctx: ExecutionContext): GroupsRuntime => {
    const { spaces, store, current, one, all, syncedAt, mark, rosterFresh, evidence, roleGrants } =
      core(env, ctx);

    const reads = async (userDid: string | undefined, space: string) =>
      (await local(() => spaces.getAccess({ userDid, space }))) ?? { read: false };

    /** Bring a stored content Space up to date without holding the page. */
    const refresh = (
      userDid: string,
      space: string,
      group: string,
      row: SpaceRow | null,
      delegation: ((space: string) => Promise<string>) | undefined,
    ) => {
      if (space === membersSpaceUri(group) || current(row)) return;
      if (refreshing.has(space)) return;
      const work = (async () => {
        if (Date.now() - (await syncedAt(space, group, row)) < rosterMaxAgeMs) return;
        // Nobody's delegation to ask with: whatever sync credential the
        // Space still has, or its next sponsor, brings it up to date.
        const token =
          delegation && userDid !== group
            ? await delegation(space).catch(() => undefined)
            : undefined;
        if (token === undefined) {
          await spaces.syncSpace({ userDid: group, space });
          return;
        }
        const since = Date.now();
        try {
          await spaces.authorizeSpace({ userDid, space, delegation: token, wait: true });
          await store.accept(userDid, space);
          await mark(space, group, since);
        } catch (error) {
          if (failure(error) !== "refused") return;
          // What is stored said yes and the host says no, for this Space:
          // it is closed to this person until the host says yes again, and
          // it is synced now so nobody else is served the old policy.
          await store.refuse(userDid, space, Date.now());
          await local(() => spaces.syncSpace({ userDid: group, space, wait: true }));
        }
      })()
        .catch(() => {})
        .finally(() => refreshing.delete(space));
      refreshing.set(space, work);
      ctx.waitUntil(work);
    };

    const anonymous = async (
      space: string,
      reason: Opened["reason"],
    ): Promise<Opened> => {
      if ((await reads(undefined, space)).read) return { read: true, via: "public" };
      try {
        await spaces.authorizeSpace({ space, wait: true });
        const group = parseSpaceUri(space)!.authority;
        await mark(space, group, 0);
        if ((await reads(undefined, space)).read) return { read: true, via: "public" };
      } catch (error) {
        const outcome = failure(error);
        if (!outcome) throw error;
        if (!reason && outcome !== "request") reason = outcome;
      }
      return { read: false, ...(reason ? { reason } : {}) };
    };

    const changed: GroupsRuntime["changed"] = async ({ group, space, repo }) => {
      const targets = space ? [space] : [membersSpaceUri(group), metaSpaceUri(group)];
      for (const target of targets) {
        const since = Date.now();
        // Until a sync that starts now reads the group's repo to the end,
        // nothing stored for this Space counts as current.
        if (!repo) await store.wrote(target, group, since);
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await spaces.syncSpace({
              userDid: group,
              space: target,
              ...(repo ? { repo } : {}),
              wait: true,
            });
            if (!repo) await mark(target, group, since);
            break;
          } catch (error) {
            if (!failure(error)) throw error;
            // The sync credential was someone's the host just removed: the
            // second try renews it with another sponsor, if there is one.
            if ((error as { code?: unknown }).code !== "CredentialRevoked") break;
          }
        }
      }
    };

    /** Drop the grants the host issued this person for the group's Spaces. */
    const unlease = async (userDid: string, group: string) => {
      const known = new Set([
        membersSpaceUri(group),
        metaSpaceUri(group),
        ...(await store.spacesOf(group)),
      ]);
      for (const space of known) await spaces.revokeAccess({ userDid, space });
    };

    const removed: GroupsRuntime["removed"] = async ({ userDid, group }) => {
      await store.unprove(userDid, group);
      await store.forgetRefusals(userDid, group);
      await unlease(userDid, group);
    };

    /** Distinguish an accepted write from a failure of its local hook. */
    const after = <T extends object>(
      client: T,
      hooks: Partial<Record<keyof T, (args: unknown[]) => Promise<void>>>,
    ): T =>
      new Proxy(client, {
        get(target, key) {
          const value = Reflect.get(target, key, target) as unknown;
          const hook = hooks[key as keyof T];
          if (typeof value !== "function" || !hook) return value;
          return async (...args: unknown[]) => {
            const result = await (value as (...args: unknown[]) => unknown).apply(
              target,
              args,
            );
            try {
              await hook(args);
            } catch (error) {
              throw new GroupInvalidationError(error);
            }
            return result;
          };
        },
      });
    const groupOf = (ref: unknown) =>
      typeof ref === "string" ? ref : (ref as Exclude<GroupRef, string>).did;

    return {
      async open(input) {
        const ref = parseSpaceUri(input.space);
        if (!ref) throw new TypeError("not a Space URI");
        const { space, userDid } = input;
        const group = ref.authority;
        const members = membersSpaceUri(group);
        const row = await store.space(space);
        const mint = input.delegation;
        const delegation = mint
          ? async (target: string) => {
              try {
                return await mint(target);
              } catch (error) {
                throw unminted(error);
              }
            }
          : undefined;
        /** Write the visit down, which keeps the group's Spaces in sync for
         * a while: only once someone was let in, and only where the stored
         * policy is a group's. Anything else is the application's own. */
        const visited = async (opened: Opened): Promise<Opened> => {
          const now = Date.now();
          if (!opened.read || (row && now - row.visitedAt < VISIT_STEP)) return opened;
          if (rulesOf(await one(space, group, SPACE_POLICY_COLLECTION, "self")) === null)
            return opened;
          await store.visit([...new Set([space, members, metaSpaceUri(group)])], group, now);
          return opened;
        };
        if (!userDid) return visited(await anonymous(space, undefined));

        const access = await reads(userDid, space);
        if (access.read) {
          const opened = await visited({
            read: true,
            as: userDid,
            via: "grantedAt" in access && access.grantedAt ? "grant" : "roster",
          });
          // Last, so nothing of it runs before the answer is on its way.
          refresh(userDid, space, group, row, delegation);
          return opened;
        }
        if (!delegation) return visited(await anonymous(space, undefined));

        // Capture the epoch before minting. A concurrent removal makes both
        // the proof and every acceptance from this visit unusable.
        let epoch = await store.epoch(userDid, group);
        const ask = async (target: string): Promise<Opened["reason"]> => {
          const since = Date.now();
          try {
            await spaces.authorizeSpace({ userDid, space: target, delegation: await delegation(target), wait: true });
          } catch (error) {
            const outcome = failure(error);
            if (!outcome) throw error;
            if (outcome === "refused") {
              if (target === members) {
                await store.unprove(userDid, group);
                epoch = await store.epoch(userDid, group);
              } else if ((await store.proof(userDid, group)) !== null) {
                // A membership refusal already fenced every prior grant. An
                // outsider's failed probe should not schedule a group sync.
                await store.refuse(userDid, target, Date.now());
                await local(() => spaces.syncSpace({ userDid: group, space: target }));
              }
            }
            return outcome === "request" ? "unavailable" : outcome;
          }
          await mark(target, group, since);
          const snapshot = await evidence(userDid, group, target);
          if (!snapshot) return "unavailable";
          if (target === members) {
            if (!(await rosterFresh(group))) return "unavailable";
            await store.prove(userDid, group, since, epoch);
            await store.visit([members, metaSpaceUri(group)], group, Date.now());
          }
          await store.remember(userDid, target, epoch, snapshot.key);
          await store.accept(userDid, target);
          return (await reads(userDid, target)).read ? undefined : "unavailable";
        };

        let reason = space !== members && (await reads(userDid, members)).read
          ? undefined : await ask(members);
        if (space !== members && (!reason || reason === "refused")) {
          if (!reason && (await reads(userDid, space)).read) {
            const opened = await visited({ read: true, as: userDid, via: "roster" });
            refresh(userDid, space, group, row, delegation);
            return opened;
          }
          // A person refused membership may have an imported exact exception.
          reason = await ask(space);
        }
        return visited(reason ? await anonymous(space, reason) : { read: true, as: userDid, via: "host" });
      },

      async standing({ userDid, group }) {
        const members = membersSpaceUri(group);
        const here = await local(() => spaces.getSpaceState({ userDid: group, space: members }));
        if (!here) return null;
        const [membership, grants] = await Promise.all([
          one(members, group, MEMBERSHIP_COLLECTION, membershipRkey(userDid)),
          roleGrants(group),
        ]);
        const standing = standingOf(membership, grants);
        const revoked = standing.member && (await store.epoch(userDid, group)) > 0 &&
          (await store.proof(userDid, group)) === null;
        return { ...standing, fresh: !revoked && await rosterFresh(group) };
      },

      info: ({ userDid, group }) =>
        local(async () => {
          const space = metaSpaceUri(group);
          const [about, config, policy] = await Promise.all(
            [ABOUT_COLLECTION, CONFIG_COLLECTION, SPACE_POLICY_COLLECTION].map(
              async (collection) =>
                (
                  await spaces.getSpaceRecords<Row>({
                    userDid,
                    space,
                    collection,
                    uris: [spaceRecordUri(space, group, collection, "self")],
                  })
                ).records[0]?.value as Record<string, unknown> | undefined,
            ),
          );
          return metaOf(group, about, config, policy);
        }),

      roster: ({ userDid, group, max }) =>
        local(async () => {
          const space = membersSpaceUri(group);
          const [memberships, confirmations, ...rest] = await Promise.all([
            all(userDid, space, MEMBERSHIP_COLLECTION, group, max),
            all(userDid, space, CONFIRMATION_COLLECTION, undefined, max),
            all(userDid, space, ROLE_COLLECTION, group),
            all(userDid, space, RULE_COLLECTION, group),
            all(userDid, space, SPACE_INDEX_COLLECTION, group),
          ]);
          const lists = [memberships, ...rest];
          return rosterOf(
            lists.flatMap((list) =>
              list.rows.flatMap((row) => {
                const ref = parseSpaceRecordUri(row.uri);
                return ref
                  ? [{ collection: ref.collection, rkey: ref.rkey, value: row.value }]
                  : [];
              }),
            ),
            confirmations.rows.map((row) => ({ did: row.did, empty: false })),
            lists.some((list) => list.cutOff) || confirmations.cutOff,
          );
        }),

      async takedowns({ space, now, signedOut }) {
        const group = parseSpaceUri(space)?.authority;
        if (!group) throw new TypeError("not a Space URI");
        const members = membersSpaceUri(group);
        const labels = async (from: string) =>
          (await local(() => all(group, from, LABEL_COLLECTION, group, LABEL_LIMIT))) ?? {
            rows: [],
            cutOff: true,
          };
        const [here, everywhere] = await Promise.all([
          labels(space),
          space === members || signedOut ? { rows: [], cutOff: false } : labels(members),
        ]);
        if (here.cutOff || everywhere.cutOff) return EVERYTHING;
        return takenDown(group, here.rows, everywhere.rows, now);
      },

      groups: ({ userDid }) => store.provenGroups(userDid, Date.now() - membersWarmMs),
      removed,
      changed,

      person(client) {
        const members = (args: unknown[]) => changed({ group: groupOf(args[0]) });
        const own = (args: unknown[]) => {
          const group = groupOf(args[0]);
          return changed({ group, space: membersSpaceUri(group), repo: client.did });
        };
        return after(client, {
          requestJoin: members,
          acceptInvite: members,
          confirmMembership: own,
          deleteConfirmation: own,
          async leaveGroup(args) {
            const group = groupOf(args[0]);
            await removed({ userDid: client.did, group });
            await changed({ group, space: membersSpaceUri(group) });
          },
        });
      },

      repo(client) {
        const own = async (args: unknown[]) => {
          const space = String(args[0]);
          const group = parseSpaceUri(space)?.authority;
          if (group) await changed({ group, space, repo: client.did });
        };
        return after(client, { create: own, put: own, delete: own });
      },

      group(client) {
        const group = client.did;
        const members = () => changed({ group, space: membersSpaceUri(group) });
        const meta = () => changed({ group, space: metaSpaceUri(group) });
        return after(client, {
          admit: members,
          async setMemberRoles(args) {
            const userDid = String(args[0]);
            // The roster decides from here: grants the host issued under the
            // old roles go. Until the roster is synced past this write it
            // counts as stale, so the old roles are not computed from either.
            await members();
            await unlease(userDid, group);
          },
          createRole: members,
          updateRole: members,
          deleteRole: members,
          createRule: members,
          updateRule: members,
          deleteRule: members,
          createSpace: members,
          updateAbout: meta,
          setJoinPolicy: meta,
          async removeMember(args) {
            await removed({ userDid: String(args[0]), group });
            await members();
          },
          setSpacePolicy: (args) => changed({ group, space: String(args[0]) }),
          async deleteSpace(args) {
            const space = String(args[0]);
            // Only once the host confirms it is gone.
            const gone = await local(() => spaces.confirmSpaceDeleted({ space }));
            if (gone?.deleted) await store.forgetSpace(space);
            await members();
          },
        });
      },
    };
  };

  return {
    spaceTypes,
    contentType: (collections) => ({
      collections: [...new Set([...collections, ...EVERY_SPACE])],
      ...trust,
      accessLeaseMs: rosterMaxAgeMs,
    }),
    extend(base) {
      const seen = new Set(
        (base.lexicons ?? []).map((lexicon) => (lexicon as { id?: string }).id),
      );
      const types = { ...spaceTypes, ...base.spaceTypes };
      return {
        ...base,
        projection: {
          ...base.projection,
          collections: { ...groupCollections, ...base.projection.collections },
        },
        lexicons: [
          ...(base.lexicons ?? []),
          ...groupLexicons.filter((lexicon) => !seen.has((lexicon as { id: string }).id)),
        ],
        spaceTypes: types,
        localAccess: async (input, context) =>
          types[input.spaceType]?.authority === authority
            ? core(context.env, noContext).computed(input.userDid, input.spaceUri, input.hasLease)
            : (await base.localAccess?.(input, context)) === true,
        // Without a way to restore a session there is nothing to renew
        // with: Spaces is not told to keep idle group Spaces due.
        ...(options.delegation
          ? {
              renewCredential: async (input, context) => {
                const found = await renew(input, context.env);
                if (found !== undefined) return found;
                return (await base.renewCredential?.(input, context)) ?? null;
              },
              // One more call than sponsors, so the last refusal is noted.
              renewCredentialAttempts: Math.max(
                base.renewCredentialAttempts ?? 1,
                maxSponsors + 1,
              ),
            }
          : {}),
      };
    },
    attach(spaces) {
      attached = spaces;
    },
    integrated,
  };
}
