// Groups on Contrail Spaces. The rule: a group is read from the local index;
// its host is asked only to sync and to write.
//
// Spaces already syncs a group's Spaces and serves them to a person whose
// own delegation the host accepted. This adds what makes the host
// unnecessary on a normal read: once a person has proved to the host that
// they may read the group's members Space, whether they may read any other
// Space of the group is computed from the synced roster and that Space's
// synced policy, by the host's own rules (`rules.ts`).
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
import { groupsStore, type GroupsDatabase, type GroupsStore } from "./store.js";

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
  /** How many sponsors one renewal may try before giving up (default 4). */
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
   * when the host has to be asked. */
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
  takedowns(input: { space: string; now?: number }): Promise<TakenDown>;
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
   * schemas, Space types, computed read access, credential renewal, and a
   * read grant no longer than the roster window unless the application set
   * `accessLeaseMs` itself. */
  extend<Options extends SpacesWorkerOptions<Env>>(options: Options): Options;
  /** Give it the worker made from `extend(...)`. */
  attach(spaces: Spaces<Env>): void;
  integrated(env: Env, ctx: ExecutionContext): GroupsRuntime;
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

const refreshing = new Map<string, Promise<void>>();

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
  const binding = options.database ?? "DB";
  let attached: Spaces<Env> | undefined;

  const authority: NonNullable<SpaceTypeConfig["authority"]> = ({ host, published }) =>
    hosts.has(host) && published?.$type === GROUP_POLICY;

  const spaceTypes: Record<string, SpaceTypeConfig> = {
    [META_SPACE_TYPE]: { collections: META_COLLECTIONS, skey: "self", authority },
    [MEMBERS_SPACE_TYPE]: {
      collections: MEMBERS_COLLECTIONS,
      skey: "self",
      authority,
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

    const one = async (
      space: string,
      group: string,
      collection: string,
      rkey: string,
    ): Promise<unknown> => {
      const found = await local(() =>
        spaces.getSpaceRecords<Row>({
          userDid: group,
          space,
          collection,
          uris: [spaceRecordUri(space, group, collection, rkey)],
        }),
      );
      return found?.records[0]?.value ?? null;
    };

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

    /** When the Space last finished a sync or was last checked with its
     * host, whichever is later. */
    const syncedAt = async (space: string, group: string, checkedAt?: number) => {
      const checked = checkedAt ?? (await store.space(space))?.checkedAt ?? 0;
      if (fresh(checked)) return checked;
      const state = await local(() => spaces.getSpaceState({ userDid: group, space }));
      const synced = state?.lastSyncedAt ? Date.parse(state.lastSyncedAt) : 0;
      return Math.max(checked, synced);
    };

    const rosterFresh = async (group: string) =>
      fresh(await syncedAt(membersSpaceUri(group), group));

    /** The computed read grant: this person proved to the host that they
     * may read the members Space, the roster is fresh, it names them with
     * a role, and this Space's policy lets one of their roles read. */
    const computed = async (userDid: string, space: string): Promise<boolean> => {
      const group = parseSpaceUri(space)?.authority;
      if (!group) return false;
      const proven = await store.proof(userDid, group);
      if (proven === null || Date.now() - proven >= membersWarmMs) return false;
      if (!(await rosterFresh(group))) return false;
      const roles = rolesOf(
        await one(
          membersSpaceUri(group),
          group,
          MEMBERSHIP_COLLECTION,
          membershipRkey(userDid),
        ),
      );
      if (!roles.length) return false;
      const rules = rulesOf(await one(space, group, SPACE_POLICY_COLLECTION, "self"));
      return rules !== null && canRead(rules, roles);
    };

    const roleGrants = async (group: string) =>
      (await all(group, membersSpaceUri(group), ROLE_COLLECTION, group)).rows.map(
        (row) => roleGrant(parseSpaceRecordUri(row.uri)?.rkey ?? "", row.value),
      );

    return { spaces, store, fresh, one, all, syncedAt, rosterFresh, computed, roleGrants };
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
    // The host turned them down for a Space the roster said they read.
    for (const did of refused) if (did !== group) await store.unprove(did, group);
    const mint = options.delegation;
    const warm =
      ref.type === MEMBERS_SPACE_TYPE || ref.type === META_SPACE_TYPE
        ? membersWarmMs
        : contentWarmMs;
    if (!mint || Date.now() - row.visitedAt >= warm) return null;
    if (refused.size >= maxSponsors) return null;
    const sponsor = async (did: string): Promise<CredentialRenewal | null> => {
      // A session that cannot be restored is skipped, not an error.
      const delegation = await mint({ did, space: input.space, group }, { env }).catch(
        () => null,
      );
      return delegation ? { userDid: did, delegation } : null;
    };
    if (!refused.has(group)) {
      const own = await sponsor(group);
      if (own) return own;
    }
    const people = (
      await store.provenPeople(group, Date.now() - membersWarmMs, SPONSOR_POOL)
    ).filter((did) => !refused.has(did));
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
    const { spaces, store, fresh, one, all, syncedAt, rosterFresh, roleGrants } = core(
      env,
      ctx,
    );

    const reads = async (userDid: string | undefined, space: string) =>
      (await local(() => spaces.getAccess({ userDid, space }))) ?? { read: false };

    /** Bring a stored content Space up to date without holding the page. */
    const refresh = (
      userDid: string,
      space: string,
      group: string,
      checkedAt: number | undefined,
      delegation: ((space: string) => Promise<string>) | undefined,
    ) => {
      if (space === membersSpaceUri(group) || fresh(checkedAt)) return;
      if (refreshing.has(space)) return;
      const work = (async () => {
        if (fresh(await syncedAt(space, group, checkedAt))) return;
        if (!delegation || userDid === group) {
          await spaces.syncSpace({ userDid: group, space });
          return;
        }
        try {
          await spaces.authorizeSpace({
            userDid,
            space,
            delegation: await delegation(space),
            wait: true,
          });
          await store.checked(space, group, Date.now());
        } catch (error) {
          // The roster said yes and the host says no: stop trusting it for
          // this person until they prove themselves again.
          if (failure(error) === "refused") await store.unprove(userDid, group);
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
        try {
          await spaces.syncSpace({
            userDid: group,
            space: target,
            ...(repo ? { repo } : {}),
            wait: true,
          });
          if (!repo) await store.checked(target, group, Date.now());
        } catch (error) {
          if (!failure(error)) throw error;
        }
      }
    };

    const removed: GroupsRuntime["removed"] = async ({ userDid, group }) => {
      await store.unprove(userDid, group);
      const known = new Set([
        membersSpaceUri(group),
        metaSpaceUri(group),
        ...(await store.spacesOf(group)),
      ]);
      for (const space of known) await local(() => spaces.revokeAccess({ userDid, space }));
    };

    /** The same client, with `hooks` run after the writes they name. A
     * failing hook never fails the write. */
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
            await hook(args).catch(() => {});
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
        const { space, userDid, delegation } = input;
        const group = ref.authority;
        const members = membersSpaceUri(group);
        const now = Date.now();
        const row = await store.space(space);
        if (!row || now - row.visitedAt >= VISIT_STEP)
          await store.visit([...new Set([space, members, metaSpaceUri(group)])], group, now);
        if (!userDid) return anonymous(space, undefined);

        const access = await reads(userDid, space);
        if (access.read) {
          refresh(userDid, space, group, row?.checkedAt, delegation);
          return {
            read: true,
            as: userDid,
            via: "grantedAt" in access && access.grantedAt ? "grant" : "roster",
          };
        }
        let reason: Opened["reason"];
        if (delegation) {
          // The roster first, with the visitor's own delegation: this is the
          // one exchange that proves them, and it brings the roster up to date.
          let proven = false;
          try {
            await spaces.authorizeSpace({
              userDid,
              space: members,
              delegation: await delegation(members),
              wait: true,
            });
            await store.prove(userDid, group, Date.now());
            await store.checked(members, group, Date.now());
            proven = true;
          } catch (error) {
            const outcome = failure(error);
            if (!outcome) throw error;
            if (outcome === "refused") await store.unprove(userDid, group);
            if (outcome !== "request") reason = outcome;
          }
          if (space === members) {
            if (proven) return { read: true, as: userDid, via: "host" };
          } else {
            if (proven && (await reads(userDid, space)).read) {
              refresh(userDid, space, group, row?.checkedAt, delegation);
              return { read: true, as: userDid, via: "roster" };
            }
            // Access the roster does not explain, or a Space not here yet:
            // the host decides for this Space. Not while it is unreachable
            // or the person has to sign in again.
            if (reason !== "unavailable" && reason !== "reauthorize") {
              try {
                await spaces.authorizeSpace({
                  userDid,
                  space,
                  delegation: await delegation(space),
                  wait: true,
                });
                await store.checked(space, group, Date.now());
                return { read: true, as: userDid, via: "host" };
              } catch (error) {
                const outcome = failure(error);
                if (!outcome) throw error;
                if (outcome !== "request") reason = outcome;
              }
            }
          }
        }
        return anonymous(space, reason);
      },

      async standing({ userDid, group }) {
        const members = membersSpaceUri(group);
        const here = await local(() => spaces.getSpaceState({ userDid: group, space: members }));
        if (!here) return null;
        const [membership, grants] = await Promise.all([
          one(members, group, MEMBERSHIP_COLLECTION, membershipRkey(userDid)),
          roleGrants(group),
        ]);
        return { ...standingOf(membership, grants), fresh: await rosterFresh(group) };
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

      async takedowns({ space, now }) {
        const group = parseSpaceUri(space)?.authority;
        if (!group) throw new TypeError("not a Space URI");
        const members = membersSpaceUri(group);
        const labels = async (from: string) =>
          (await local(() => all(group, from, LABEL_COLLECTION, group)))?.rows ?? [];
        const [here, everywhere] = await Promise.all([
          labels(space),
          space === members ? [] : labels(members),
        ]);
        return takenDown(group, here, everywhere, now);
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
          setMemberRoles: members,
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
            await local(() => spaces.confirmSpaceDeleted({ space }));
            await store.forgetSpace(space);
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
      authority,
    }),
    extend(base) {
      const seen = new Set(
        (base.lexicons ?? []).map((lexicon) => (lexicon as { id?: string }).id),
      );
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
        spaceTypes: { ...spaceTypes, ...base.spaceTypes },
        accessLeaseMs: base.accessLeaseMs ?? rosterMaxAgeMs,
        localAccess: async (input, context) =>
          (await core(context.env, noContext).computed(input.userDid, input.spaceUri)) ||
          (await base.localAccess?.(input, context)) === true,
        renewCredential: async (input, context) => {
          const found = await renew(input, context.env);
          if (found !== undefined) return found;
          return (await base.renewCredential?.(input, context)) ?? null;
        },
        renewCredentialAttempts: Math.max(
          base.renewCredentialAttempts ?? 1,
          maxSponsors + 1,
        ),
      };
    },
    attach(spaces) {
      attached = spaces;
    },
    integrated,
  };
}
