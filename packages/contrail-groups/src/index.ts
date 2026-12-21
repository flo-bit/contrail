// Groups on Contrail Spaces. The rule: a group is read from the local index;
// its host is asked only to sync and to write.
//
// Spaces already syncs a group's Spaces and serves them to a person whose
// own delegation the host accepted. This adds what makes the host
// unnecessary on a normal read: reuse an exact host acceptance only while
// its roster and policy evidence still agrees.
import type {
  IntegratedSpacesRuntime,
  LocalAccessAnswer,
  SpaceListInput,
  SpaceReader,
  SpaceTypeConfig,
  SpacesWorkerEnv,
  SpacesWorkerOptions,
  StoredSpaces,
} from "@atmo-dev/contrail-spaces";
import {
  type GroupClient,
  type GroupMeta,
  type GroupRef,
  type GroupRoster,
  type PersonClient,
  metaOf,
  rosterOf,
  ABOUT_COLLECTION,
  CONFIG_COLLECTION,
  CONFIRMATION_COLLECTION,
  GROUP_POLICY_TYPE,
  LABEL_COLLECTION,
  MEMBERSHIP_COLLECTION,
  MEMBERS_SPACE_TYPE,
  META_SPACE_TYPE,
  ROLE_COLLECTION,
  RULE_COLLECTION,
  SPACE_INDEX_COLLECTION,
  SPACE_POLICY_COLLECTION,
  isDid,
  membersSpaceUri,
  membershipRkey,
  metaSpaceUri,
  parseSpaceRecordUri,
  parseSpaceUri,
  spaceRecordUri,
} from "@atmo-dev/groups";
import type { SpaceRepo } from "@atmo-dev/groups/space";
import {
  roleGrant,
  standingOf,
  type Standing,
  type TakenDown,
} from "./rules.js";
import {
  EVERY_SPACE,
  MEMBERS_COLLECTIONS,
  META_COLLECTIONS,
  groupCollections,
  groupLexicons,
} from "./schema.js";
import {
  accepted,
  decisionEvidence,
  evidenceOf,
  freshAt,
  reads as readsOn,
  syncedAtOf,
  type Windows,
} from "./decision.js";
import { createGroupReader, type GroupRead, type GroupReadInput } from "./read.js";
import {
  MAX_CANDIDATES,
  directory,
  type Attempt,
  entryOf,
  refreshLimits,
  type Entry,
  type MetaFound,
  type PublicPage,
  type PublicQuery,
  type PublicRank,
  type PublicRefresh,
  type PublicRefreshInput,
} from "./directory.js";
export type {
  PublicGroup,
  PublicRank,
  PublicPage,
  PublicQuery,
  PublicRefresh,
  PublicRefreshInput,
} from "./directory.js";
import {
  groupsStore,
  type GroupsDatabase,
  type GroupsStore,
  type SpaceRow,
} from "./store.js";

export * from "./rules.js";
export type {
  GroupRead,
  GroupReadInput,
  GroupReadList,
  GroupReadSpace,
  GroupReadView,
  GroupRecord,
} from "./read.js";
export {
  EVERY_SPACE,
  MEMBERS_COLLECTIONS,
  META_COLLECTIONS,
  groupCollections,
  groupLexicons,
} from "./schema.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface GroupsIndexOptions {
  /** Origins of the group hosts this application lets decide access to
   * their groups' Spaces. A Space of any other host is never served from
   * here. */
  hosts: readonly string[];
  /** How old the synced roster may be for read access to be computed from
   * it (default one hour). Past that the members Space is refreshed with
   * the visitor's own delegation before anything private is served. It is
   * also how long a removed member can still be shown what is stored. */
  rosterMaxAgeMs?: number;
  /** Discovery hint retention (default seven days), not a grant. */
  membersWarmMs?: number;
  /** The binding of the database Spaces uses (default `DB`). */
  database?: string;
  /** How long a group's public profile may be listed after it was last read
   * from its public Space (default and maximum one day). Read again from half of it. */
  directoryMaxAgeMs?: number;
  /** Turn the public directory on (`refreshPublic`, `listPublic`). Off by
   * default: an application that does not list groups then spends nothing on
   * it, not a table and not a query in `changed` or `open`. Set it wherever
   * this index is made, so that `changed` and `open` keep the directory
   * current too. */
  directory?: boolean;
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
  /** Host refusal, missing consent, or no reliable answer. */
  reason?: "refused" | "reauthorize" | "unavailable";
  /** The person's server concealed the Space while minting. Not a host refusal. */
  delegation?: "concealed";
  /** With `policy: true`, the Space's published policy record as stored,
   * read under the authorization this answer is: they were let in, it was
   * read, and they were let in again on the same evidence. Absent when
   * nothing is stored. */
  policy?: unknown;
}

import { renewGroup, type GroupRenewal } from "./renew.js";
import { queryGroups, type GroupQuery, type GroupPage } from "./query.js";
export type { GroupQuery, GroupPage } from "./query.js";

type Admission = Extract<GroupRead, { read: true }>;
type Repair = Pick<Opened, "reason" | "delegation">;

export interface GroupsRuntime {
  /** Ensure Spaces and Groups storage is ready before application setup. */
  ready(): Promise<void>;
  /** Local authorized membership feed over exactly the selected targets. */
  query(input: GroupQuery): Promise<GroupPage>;
  /** Repair one exact target after admitting its roster. This does not
   * release a policy or data: call `read` again, even after success. */
  refresh(input: { userDid: string; space: string; delegation: (space: string) => Promise<string>; }): Promise<Repair & { unchanged?: true }>;
  /** Decide whether a visitor may read a Space of a group now, and say who
   * to read it as. Repair expired personal or control evidence before release.
   * `delegation` mints the visitor's token for a Space and is called only
   * when the host has to be asked. When it throws, that is a reason, not an
   * error: a 4xx `SpaceNotFound` is `unavailable` with `delegation: "concealed"`;
   * 408 and 429 are unavailable. Otherwise prefer the structured kind or
   * outcome; only unclassified 4xx default to reauthorization.
   * Omit the viewer to request public access separately. */
  open(input: {
    userDid?: string;
    space: string;
    delegation?: (space: string) => Promise<string>;
    /** Also return the Space's published policy record (`Opened.policy`). */
    policy?: boolean;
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
  /** Read the public profile of the groups an application already knows of
   * (from its own index of declarations), at most `limit` of those missing or
   * not read lately, each by an anonymous read of its meta Space: no person,
   * no member data, only a host this index approves. A group that is not
   * verifiably public leaves the directory. One group's failure never fails
   * the rest or throws; the result says what happened to each, and why a
   * group failed. A group that failed waits before it is asked again.
   * Needs the `directory` option. */
  refreshPublic(input?: PublicRefreshInput): Promise<PublicRefresh>;
  /** Groups whose public profile was read lately, by name (or, with
   * `order: "rank"`, by the application's ranks first), in one query, with a
   * plain text search over name and description. Needs the `directory`
   * option. */
  listPublic(input?: PublicQuery): Promise<PublicPage>;
  /** Set or clear (`rank: null`) the application's ranks for
   * `listPublic({ order: "rank" })`, up to 500 groups per call, in one call
   * to the database. Only the groups named change. A rank never lists a
   * group: it orders only the groups listed anyway. Needs the `directory`
   * option. */
  updatePublicRanks(ranks: readonly PublicRank[]): Promise<void>;
  /** A declaration disappeared or was moderated. Drop its profile until
   * explicitly nominated again in `refreshPublic({ groups })`. */
  unlistPublic(input: { group: string }): Promise<void>;
  /** Members, roles, rules and listed Spaces from the members Space. Null
   * when `userDid` cannot read it here. */
  roster(input: {
    userDid?: string;
    group: string;
    /** Most memberships read (default 1000). */
    max?: number;
  }): Promise<GroupRoster | null>;
  /** Local authorized snapshot. No implicit upkeep, retries or network. */
  read(input: GroupReadInput): Promise<GroupRead>;
  /** Re-admit an original successful read on this runtime, without payload lists.
   * Only `same` confirms admission on the original revision. */
  recheck(prior: Admission): Promise<"same" | "changed" | "closed" | "unavailable" | "unsupported">;
  /** Renew previously accepted targets from one authenticated personal host view. */
  renew(input: GroupRenewal): Promise<{ renewed: string[]; refused: string[] }>;
  /** Groups this person proved membership of here, newest first. */
  groups(input: { userDid: string }): Promise<string[]>;
  /** The application just removed this person, or they left: drop
   * everything that lets them read the group here, now. */
  removed(input: { userDid: string; group: string }): Promise<void>;
  /** The application just wrote to the group: sync again before the next
   * read. Without `space`, the members and meta Spaces. Failures are
   * swallowed; the next visit past the roster window asks the host. */
  changed(input: { group: string; space?: string; repo?: string;
    /** Active writer only. Used for read-back if the sync credential is missing. */
    delegation?: (space: string) => Promise<string> }): Promise<void>;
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
  storageReady?(db: object): Promise<boolean>;
};

export interface GroupsIndex<Env extends SpacesWorkerEnv = SpacesWorkerEnv> {
  /** The Space types every group has (`org.atgrp.meta`, `org.atgrp.members`). */
  readonly spaceTypes: Record<string, SpaceTypeConfig>;
  /** The Space type for one of the application's own kinds of group Space:
   * its collections plus the policy and labels every group Space carries. */
  contentType(collections: readonly string[]): SpaceTypeConfig;
  /** The application's Spaces options with groups added: collections,
   * schemas, Space types and computed read access. Group Space types carry their own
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

const directoryOff = "the public directory is off: pass `directory: true` to createGroupsIndex";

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

/** Minting is not an exchange with the authority, even for a refusal-shaped error. */
function unminted(error: unknown) {
  // Spaces' PdsRequestError uses `code`, GroupsError uses `error`.
  const { status, code, error: name, kind } = (error ?? {}) as {
    status?: unknown; code?: unknown; error?: unknown; kind?: unknown;
  };
  const clientError = typeof status === "number" && status >= 400 && status < 500;
  if (status !== undefined && (!clientError || status === 408 || status === 429))
    return { reason: "unavailable" } as const;
  if (clientError && (code === "SpaceNotFound" || name === "SpaceNotFound"))
    return { reason: "unavailable", delegation: "concealed" } as const;
  const outcome = failure(error) ?? kind;
  if (outcome === "reauthorize" || (outcome === undefined && clientError))
    return { reason: "reauthorize" } as const;
  return { reason: "unavailable" } as const;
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

/** The stored copy of a group's own Spaces, read as the group. Null where
 * a Space is not served here. */
interface GroupReader {
  generation(space: string): Promise<number | null>;
  /** `authoritySyncedAt`: the one thing freshness is measured by. */
  syncedAt(space: string): Promise<number | null>;
  record(space: string, collection: string, rkey: string): Promise<Row | null>;
}

/** The reads one authorization covers (`readSpace`). */
type Reads = Pick<SpaceReader, "freshness" | "listRecords" | "getRecords"> & {
  grantedAt?: string;
};

const millis = (iso: string | undefined) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : null;
};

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
  options: GroupsIndexOptions,
): GroupsIndex<Env> {
  const hosts = new Set(options.hosts.map((host) => new URL(host).origin));
  const rosterMaxAgeMs = options.rosterMaxAgeMs ?? HOUR;
  const membersWarmMs = options.membersWarmMs ?? 7 * 24 * HOUR;
  const directoryMaxAgeMs = options.directoryMaxAgeMs ?? 24 * HOUR;
  const directoryOn = options.directory === true;
  for (const [name, value] of Object.entries({
    rosterMaxAgeMs,
    membersWarmMs,
    directoryMaxAgeMs,
  })) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new TypeError(`${name} must be a positive integer`);
  }
  if (directoryMaxAgeMs > 24 * HOUR) throw new TypeError("directoryMaxAgeMs cannot exceed one day");
  const binding = options.database ?? "DB";
  let attached: Spaces<Env> | undefined;
  let cursorBinding = "SPACES_CREDENTIAL_ENCRYPTION_KEY";

  const authority: NonNullable<SpaceTypeConfig["authority"]> = ({ host, published }) =>
    hosts.has(host) && published?.$type === GROUP_POLICY_TYPE;

  // Hooks have only a database, not the environment needed to validate its layout.
  // Never let one bootstrap Groups on a database Spaces has not admitted.
  const layouts = new WeakMap<object, Promise<void>>();
  const validated = async (db: object) => {
    if (attached?.storageReady) return attached.storageReady(db);
    // Older Spaces workers expose readiness only through their integrated runtime.
    const layout = layouts.get(db);
    return layout ? layout.then(() => true, () => false) : false;
  };
  const trust = {
    authority,
    checkLeases: true,
    async allowHost(group, origin, db) {
      if (!await validated(db)) return false;
      return groupsStore(db).pin(group, origin, hosts.has(origin));
    },
    // `allowStored` for the group's own read, as one statement of a snapshot.
    storedInSnapshot: {
      statement: (group, db) =>
        db.prepare(`SELECT origin FROM groups_hosts WHERE group_did = ? AND moved = 0`).bind(group),
      many: (groups, db) => db.prepare(`SELECT group_did AS authority, origin FROM groups_hosts
        WHERE moved = 0 AND group_did IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(groups)),
      allow: (_group, _space, rows) => {
        const origin = (rows[0] as { origin?: unknown } | undefined)?.origin;
        return typeof origin === "string" && hosts.has(origin);
      },
    },
    async allowStored(group, space, db, anonymous) {
      if (!await validated(db)) return false;
      const store = groupsStore(db);
      if (!anonymous) {
        const origin = await store.origin(group);
        return Boolean(origin && hosts.has(origin));
      }
      // Without a person: the pin, and nothing the application wrote since
      // the copy was last brought up to date. One statement for both.
      const { origin, space: row } = await store.pinned(group, space);
      if (!origin || !hosts.has(origin)) return false;
      return !row?.wroteAt;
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
    const from = attached;
    let runtime: IntegratedSpacesRuntime | undefined;
    const made = () => (runtime ??= from.integrated(env, ctx));
    const db = env[binding] as GroupsDatabase;
    const store: GroupsStore = groupsStore(db, () => {
      const layout = (async () => {
        const spaces = made();
        if (!spaces.ready) throw new Error("Spaces storage readiness is required");
        await spaces.ready();
        if (from.storageReady && !await from.storageReady(db)) throw new Error("Unvalidated Groups database");
      })();
      if (!from.storageReady) layouts.set(db, layout);
      layout.catch(() => {
        if (layouts.get(db) === layout) layouts.delete(db);
        // A Spaces runtime captures its initialization promise. Retry with a fresh one.
        runtime = undefined;
      });
      return layout;
    });
    const windows = (): Windows => ({ now: Date.now(), rosterMaxAgeMs, membersWarmMs });
    const fresh = (at: number | null | undefined) => freshAt(at, windows());

    const record = async (
      space: string,
      group: string,
      collection: string,
      rkey: string,
    ) => {
      const found = await local(() =>
        made().getSpaceRecords<Row>({
          userDid: group,
          space,
          collection,
          uris: [spaceRecordUri(space, group, collection, rkey)],
        }),
      );
      return found?.records[0] ?? null;
    };

    /** Every page of one list, up to `max` rows. */
    const pages = async (
      list: (input: SpaceListInput) => Promise<{ records: Row[]; cursor?: string }>,
      collection: string,
      did?: string,
      max = 1000,
    ): Promise<{ rows: Row[]; cutOff: boolean }> => {
      const rows: Row[] = [];
      let cursor: string | undefined;
      do {
        const page = await list({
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
    const freshness = (input: { userDid: string; space: string }) =>
      made().getSpaceFreshness(input);

    /** Several reads of one Space under one authorization, checked again
     * before anything is returned. */
    const reading = <T>(
      userDid: string | undefined,
      space: string,
      work: (reader: Reads) => Promise<T>,
    ): Promise<T> => made().readSpace({ userDid, space }, work);

    /** The group's own reads for one decision: through what Spaces handed
     * the decision (`stored`), or through the runtime as the group. Each
     * Space's state is read once per reader. */
    const groupReader = (group: string, stored?: StoredSpaces): GroupReader => {
      if (stored)
        return {
          generation: (space) => stored.generation(space),
          syncedAt: (space) => stored.authoritySyncedAt(space),
          record: async (space, collection, rkey) =>
            ((
              await stored.records(space, collection, [
                spaceRecordUri(space, group, collection, rkey),
              ])
            )?.[0] as Row | null | undefined) ?? null,
        };
      const states = new Map<
        string,
        Promise<{ generation: number; at: number | null } | null>
      >();
      const state = (space: string) => {
        let found = states.get(space);
        if (!found) {
          found = local(() => freshness({ userDid: group, space })).then(
            (state) =>
              state && {
                generation: state.generation,
                at: millis(state.authoritySyncedAt),
              },
          );
          states.set(space, found);
        }
        return found;
      };
      return {
        generation: async (space) => (await state(space))?.generation ?? null,
        syncedAt: async (space) => (await state(space))?.at ?? null,
        record: (space, collection, rkey) => record(space, group, collection, rkey),
      };
    };

    /** What one decision about `space` knows of freshness, each fact loaded
     * once: the rows kept here for the Space and the roster, and when the
     * group's own repo in each was last read to the end
     * (`authoritySyncedAt`). The roster and every policy are the group's
     * records. A pass that failed, ran out of time, found the repo busy or
     * died does not move that time, whatever else it wrote down. */
    const facts = (
      group: string,
      space: string,
      reader: GroupReader = groupReader(group),
    ) => {
      const members = membersSpaceUri(group);
      let rows: Promise<Map<string, SpaceRow>> | undefined;
      const row = async (target: string) =>
        (await (rows ??= store.rows([...new Set([space, members])]))).get(target) ?? null;
      const times = new Map<string, Promise<number | null>>();
      const at = (target: string) => {
        let found = times.get(target);
        if (!found) times.set(target, (found = reader.syncedAt(target)));
        return found;
      };
      /** That time, or 0 when it is from before the application last wrote
       * to the Space: what was read before a write is not the Space now. */
      const syncedAt = async (target: string) => {
        const kept = await row(target);
        return syncedAtOf(
          { row: kept, at: await at(target) },
          windows(),
        );
      };
      return {
        reader,
        row,
        at,
        syncedAt,
        rosterFresh: async () => fresh(await syncedAt(members)),
      };
    };
    /** An exchange with the host that began at `since` just returned. The
     * time the group's own repo was read to the end, only if by something
     * that started no earlier; then the copy here is brought up to it. A
     * time from before the exchange says nothing about it, and is null.
     * (Compared to the millisecond: a runtime's clock may not move between
     * the two.) */
    const mark = async (space: string, group: string, since: number): Promise<number | null> => {
      const at = await groupReader(group).syncedAt(space);
      if (at === null || at < since) return null;
      await store.settled(space, at);
      return at;
    };

    // A roster and a policy from different times are not proof that the
    // person ever had access. Reuse only a combination actually opened by
    // this person at this host, in these exact Space generations.
    const evidence = async (
      userDid: string,
      group: string,
      space: string,
      known = facts(group, space),
    ) => {
      const members = membersSpaceUri(group);
      const { reader } = known;
      const roster = await reader.generation(members);
      const target = space === members ? roster : await reader.generation(space);
      const at = await known.at(space);
      // Nothing to decide on: the two records are not read.
      if (target === null || at === null || !(await known.syncedAt(space))) return null;
      return evidenceOf({
        roster,
        target,
        times: { row: await known.row(space), at },
        membership: (await reader.record(members, MEMBERSHIP_COLLECTION, membershipRkey(userDid)))
          ?.value,
        policy: await reader.record(space, SPACE_POLICY_COLLECTION, "self"),
        windows: windows(),
      });
    };

    /** May this person read the stored Space now? What Groups keeps about
     * them is read first and at once (refusal, epoch, proof, acceptance),
     * then the evidence, which must be the one the host accepted them on
     * in that epoch. Given `stored`, the answer names what it rests on, so
     * a read that checks again is released only on the same evidence. */
    const computed = async (
      userDid: string,
      space: string,
      hasLease = false,
      stored?: StoredSpaces,
    ): Promise<boolean | LocalAccessAnswer> => {
      const group = parseSpaceUri(space)?.authority;
      if (!group || !hasLease) return false;
      const person = await store.person(userDid, group, space);
      if (person.refused) return false;
      const known = facts(group, space, groupReader(group, stored));
      const snapshot = await evidence(userDid, group, space, known);
      if (!accepted(person, snapshot)) return false;
      const read = readsOn({
        person,
        evidence: snapshot,
        hasLease,
        rosterFresh: await known.rosterFresh() && fresh(await known.syncedAt(space)),
        windows: windows(),
      });
      if (!read || !stored) return read;
      return { read, evidence: decisionEvidence(person, snapshot) };
    };

    return {
      spaces: made,
      store,
      fresh,
      pages,
      reading,
      facts,
      mark,
      computed,
    };
  };

  const integrated = (env: Env, ctx: ExecutionContext): GroupsRuntime => {
    const {
      spaces,
      store,
      pages,
      reading,
      facts,
      mark,
    } = core(env, ctx);
    const dir = directory(env[binding] as GroupsDatabase, {
      hosts: [...hosts],
      maxAgeMs: directoryMaxAgeMs,
    });

    const reader = createGroupReader({ snapshot: input => spaces().snapshot(input) },
      env[binding] as GroupsDatabase, { rosterMaxAgeMs, membersWarmMs });
    // Keep the original admission private, independent of mutable inputs and returned views.
    const admissions = new WeakMap<Admission, { plan: GroupReadInput; revision: string }>();

    type Access = { read: boolean; grantedAt?: string };
    const access = async (userDid: string | undefined, space: string): Promise<Access> =>
      (await local(() => spaces().getAccess({ userDid, space }))) ?? { read: false };

    /** `access` for a person, answered by `read`'s one transaction instead of the
     * dozen statements of `access`: the same decision (`decide`) on the same
     * stored facts. Only a yes is taken from it. Anything else (not provable
     * from what is stored, a database without snapshots, a read that could not
     * be made, the group itself, no person) is asked of `access`, which also
     * decides stored copies a snapshot cannot read, so a no is never new. */
    const admits = async (userDid: string | undefined, group: string, target: string): Promise<Access> => {
      if (userDid && userDid !== group) {
        try {
          await store.ready();
          const answer = await reader({ userDid, group, space: target });
          // A person who reads has a live grant: say so as `access` does (`via` is "grant"). Only
          // that it is set is used here. The time is when the Space was last known current, not
          // the lease's `grantedAt`, so don't hand it on as that.
          if (answer.read)
            return { read: true, grantedAt: new Date(answer.view.target.syncedAt || answer.view.now).toISOString() };
        } catch {
          // The longer path decides, and reports what it finds.
        }
      }
      return access(userDid, target);
    };

    const exchange = async (userDid: string, group: string, target: string, epoch: number,
      delegation: (space: string) => Promise<string>): Promise<Repair & { unchanged?: true; transportReady?: true }> => {
      const members = membersSpaceUri(group);
      const since = Date.now();
      let token;
      try {
        token = await delegation(target);
      } catch (error) {
        return unminted(error);
      }
      let authorization;
      try {
        authorization = await spaces().authorizeSpace({ userDid, space: target, delegation: token, wait: true });
      } catch (error) {
        const outcome = failure(error);
        if (!outcome) throw error;
        if (outcome === "refused") {
          if (target === members) await store.unprove(userDid, group);
          else if ((await store.proof(userDid, group)) !== null) {
            await store.refuse(userDid, target, Date.now());
            await local(() => spaces().syncSpace({ userDid: group, space: target }));
          }
        }
        return { reason: outcome === "request" ? "unavailable" : outcome } as const;
      }
      const row = await store.space(target);
      const result = await spaces().snapshot({ authorityDid: group, userDid,
        spaces: target === members ? [members] : [members, target],
        records: [
          { space: members, collection: MEMBERSHIP_COLLECTION, rkeys: [membershipRkey(userDid)] },
          { space: target, collection: SPACE_POLICY_COLLECTION, rkeys: ["self"] },
        ],
      });
      const current = result.spaces.at(-1);
      if (!current?.lease || current.policy !== "authority") return { reason: "unavailable" } as const;
      // A transport can be ready for read-back without evidence for personal access.
      const roster = result.spaces[0];
      if (!roster) return { reason: "unavailable", transportReady: true } as const;
      const at = current.authoritySyncedAt;
      const snapshot = evidenceOf({ roster: roster.generation, target: current.generation,
        times: { row, at }, membership: result.records[0]?.[0]?.value, policy: result.records[1]?.[0],
        windows: { now: Date.now(), rosterMaxAgeMs, membersWarmMs } });
      if (!snapshot || !at || at < since) return { reason: "unavailable" } as const;
      if (row?.wroteAt) await store.settled(target, at);
      await store.grant({ userDid, group, space: target, epoch, evidence: snapshot.key, since,
        ...(target === members ? { proven: since } : {}), register: !row });
      return { unchanged: authorization?.unchanged };
    };

    /** The application's own write to a Space is cleared only by a verified
     * pass over it (`mark`). Without one pending there is nothing to clear. */
    const settle = async (space: string): Promise<boolean> => {
      const group = parseSpaceUri(space)!.authority;
      if (!(await store.pinned(group, space)).space?.wroteAt) return false;
      await mark(space, group, 0);
      return true;
    };

    const anonymous = async (
      space: string,
      reason: Opened["reason"],
      reads: (userDid: undefined, space: string) => Promise<Access>,
    ): Promise<Opened> => {
      if ((await reads(undefined, space)).read) return { read: true, via: "public" };
      try {
        await spaces().authorizeSpace({ space, wait: true });
        if ((await reads(undefined, space)).read) return { read: true, via: "public" };
        // Refused only because of a write the application made: a verified
        // pass has just read the group's repo to the end, so clear it.
        if (await settle(space) && (await reads(undefined, space)).read)
          return { read: true, via: "public" };
      } catch (error) {
        const outcome = failure(error);
        if (!outcome) throw error;
        if (!reason && outcome !== "request") reason = outcome;
        // The host's own no: a group that closed leaves the directory now,
        // not when its profile has aged out. Best effort, and never a reason
        // for this read to fail: the next `refreshPublic` finds it anyway.
        const group = parseSpaceUri(space)!.authority;
        if (directoryOn && outcome === "refused" && space === metaSpaceUri(group))
          await dir.close(group, space, Date.now()).catch(() => {});
      }
      return { read: false, ...(reason ? { reason } : {}) };
    };

    /** What a group's meta Space says in public: its profile records, policy
     * and labels, read without a person under one authorization. */
    const metaRead = (group: string, space: string) =>
      reading(undefined, space, async (reader): Promise<MetaFound> => {
        const one = async (collection: string) =>
          (
            await reader.getRecords<Row>({
              collection,
              uris: [spaceRecordUri(space, group, collection, "self")],
            })
          ).records[0] ?? undefined;
        const [about, config, policy] = await Promise.all(
          [ABOUT_COLLECTION, CONFIG_COLLECTION, SPACE_POLICY_COLLECTION].map(one),
        );
        const labels = await pages((input) => reader.listRecords<Row>(input), LABEL_COLLECTION, group);
        return { about, config, policy, labels: labels.rows, cutOff: labels.cutOff };
      });

    const tried = async (group: string, space: string) => {
      try {
        return { found: await metaRead(group, space) };
      } catch (error) {
        const outcome = failure(error);
        if (!outcome) throw error;
        return { outcome };
      }
    };

    /** Whether a group is public now, as one anonymous read of its meta
     * Space says: the stored copy if the host's yes is still current,
     * otherwise after asking the host once. Not an entry but a reason when
     * that could not be told (an outage, a pass under way): the directory
     * keeps what it had. */
    const publicEntry = async (group: string, now: number): Promise<{ entry: Entry } | { reason: string } | { excluded: true }> => {
      const space = metaSpaceUri(group);
      const closed = { entry: { group, space, checkedAt: now } } as const;
      const why = (outcome: Outcome) => (outcome === "request" ? "unavailable" : outcome);
      let read = await tried(group, space);
      if (!read.found) {
        try {
          await spaces().authorizeSpace({ space, wait: true });
        } catch (error) {
          // Spaces reports host policy denials as unavailable, not a host
          // refusing public access. Never cache this index's choice as a
          // closure or an outage for another index using the same store.
          if ((error as { code?: string } | null)?.code === "HostNotAllowed") return { excluded: true };
          const outcome = failure(error);
          if (outcome === "refused") return closed;
          if (outcome) return { reason: why(outcome) };
          throw error;
        }
        read = await tried(group, space);
        if (!read.found && read.outcome === "refused" && (await settle(space)))
          read = await tried(group, space);
      }
      if (read.found) return { entry: entryOf(group, space, read.found, now) };
      if (read.outcome === "refused") {
        // The host said yes and the stored copy says no. At a host this index
        // does not approve, that is the answer: closed. Otherwise (a lease
        // that lapsed between the two, a write not yet cleared) it is not the
        // host's no, and "closed" would keep the group out for half a
        // profile's life: it is tried again after its wait.
        const { origin } = await store.pinned(group, space);
        return origin !== null && hosts.has(origin) ? { reason: "refused after the host accepted" } : { excluded: true };
      }
      return { reason: why(read.outcome) };
    };

    const changed: GroupsRuntime["changed"] = async ({ group, space, repo, delegation }) => {
      const targets = space ? [space] : [membersSpaceUri(group), metaSpaceUri(group)];
      for (const target of targets) {
        const since = Date.now();
        // Until a sync that starts now reads the group's repo to the end,
        // nothing stored for this Space counts as current.
        const authorityWrite = !repo || repo === group;
        if (authorityWrite) {
          await store.wrote(target, group, since);
          // What is kept of the group's public profile is not listed from the
          // moment the application writes to it, until it is read again.
          // After the write is recorded, and never a reason for this to fail:
          // while the write is unverified the group is not listed anyway.
          if (directoryOn && target === metaSpaceUri(group))
            await dir.stale(group, target, since).catch(() => {});
        }
        const sync = async () => {
          // A single-repo pass cannot certify the authority's writer log.
          await spaces().syncSpace({
            userDid: group,
            space: target,
            ...(!authorityWrite ? { repo } : {}),
            wait: true,
          });
          if (authorityWrite) await mark(target, group, since);
        };
        try {
          await sync();
        } catch (error) {
          if (!failure(error)) throw error;
          const code = (error as { code?: string }).code;
          if (repo && delegation && space && parseSpaceUri(space)?.authority === group &&
              (code === "CredentialMissing" || code === "CredentialRevoked" || code === "CredentialExpired" || code === "SpaceUnavailable")) {
            await local(async () => {
              const result = await exchange(repo, group, space, await store.epoch(repo, group), delegation);
              // An unchanged listing may not include a just-accepted write yet.
              if (!result.reason || result.transportReady) await sync();
            });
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
      for (const space of known) await spaces().revokeAccess({ userDid, space });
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
      ready: store.ready,
      async refresh({userDid, space, delegation}) {
        const group = parseSpaceUri(space)?.authority;
        if (!group || userDid === group || space === membersSpaceUri(group)) throw new TypeError("expected a personal target");
        return exchange(userDid, group, space, await store.epoch(userDid, group), delegation);
      },
      async open(input) {
        const ref = parseSpaceUri(input.space);
        if (!ref) throw new TypeError("not a Space URI");
        const { space, userDid } = input;
        const group = ref.authority;
        const members = membersSpaceUri(group);
        /** The policy read under the authorization that last let them in. */
        let policy: unknown;
        const policyUri = spaceRecordUri(space, group, SPACE_POLICY_COLLECTION, "self");
        /** May they read `target` now? For the Space being opened with
         * `policy: true` the answer and the policy are one authorized read:
         * let in, the record read, let in again on the same evidence. */
        const reads = async (who: string | undefined, target: string): Promise<Access> => {
          if (!input.policy || target !== space) return admits(who, group, target);
          policy = undefined;
          const found = await local(() =>
            reading(who, space, async (reader) => ({
              grantedAt: reader.grantedAt,
              policy: (
                await reader.getRecords<Row>({
                  collection: SPACE_POLICY_COLLECTION,
                  uris: [policyUri],
                })
              ).records[0]?.value,
            })),
          );
          if (!found) return { read: false };
          policy = found.policy;
          return { read: true, ...(found.grantedAt ? { grantedAt: found.grantedAt } : {}) };
        };
        const delegation = input.delegation;
        const withPolicy = (opened: Opened): Opened =>
          opened.read && policy !== undefined ? { ...opened, policy } : opened;
        if (!userDid) return withPolicy(await anonymous(space, undefined, reads));

        const allowed = await reads(userDid, space);
        if (allowed.read) {
          return withPolicy({
            read: true,
            as: userDid,
            via: allowed.grantedAt ? "grant" : "roster",
          });
        }
        if (!delegation) return { read: false, reason: "reauthorize" };

        // Capture the epoch before minting. A concurrent removal makes both
        // the proof and every acceptance from this visit unusable.
        let epoch = await store.epoch(userDid, group);
        const ask = async (target: string): Promise<Repair | undefined> => {
          const { reason, delegation: detail } = await exchange(userDid, group, target, epoch, delegation);
          if (reason === "refused" && target === members) epoch = await store.epoch(userDid, group);
          if (reason) return { reason, ...(detail && { delegation: detail }) };
          return (await reads(userDid, target)).read ? undefined : { reason: "unavailable" };
        };

        let denied = space !== members && (await reads(userDid, members)).read
          ? undefined : await ask(members);
        if (space !== members && (!denied || denied.reason === "refused")) {
          if (!denied && (await reads(userDid, space)).read) {
            return withPolicy({ read: true, as: userDid, via: "roster" });
          }
          // A person refused membership may have an imported exact exception.
          denied = await ask(space);
        }
        return withPolicy(
          denied
            ? { read: false, ...denied }
            : { read: true, as: userDid, via: "host" },
        );
      },

      async standing({ userDid, group }) {
        const members = membersSpaceUri(group);
        // The group's own reads of its roster, under one check of the Space.
        const found = await local(() =>
          reading(group, members, async (reader) => {
            const [membership, roles] = await Promise.all([
              reader.getRecords<Row>({
                collection: MEMBERSHIP_COLLECTION,
                uris: [
                  spaceRecordUri(members, group, MEMBERSHIP_COLLECTION, membershipRkey(userDid)),
                ],
              }),
              pages((input) => reader.listRecords<Row>(input), ROLE_COLLECTION, group),
            ]);
            return {
              membership: membership.records[0]?.value ?? null,
              grants: roles.rows.map((row) =>
                roleGrant(parseSpaceRecordUri(row.uri)?.rkey ?? "", row.value),
              ),
              fresh: await facts(group, members, {
                generation: async () => (await reader.freshness()).generation,
                syncedAt: async () => millis((await reader.freshness()).authoritySyncedAt),
                record: async () => null,
              }).rosterFresh(),
            };
          }),
        );
        if (!found) return null;
        const standing = standingOf(found.membership, found.grants);
        const person = await store.person(userDid, group, members);
        const revoked = standing.member && person.epoch > 0 && person.provenAt === null;
        return { ...standing, fresh: !revoked && found.fresh };
      },

      info: ({ userDid, group }) =>
        local(() => {
          const space = metaSpaceUri(group);
          return reading(userDid, space, async (reader) => {
            const [about, config, policy] = await Promise.all(
              [ABOUT_COLLECTION, CONFIG_COLLECTION, SPACE_POLICY_COLLECTION].map(
                async (collection) =>
                  (
                    await reader.getRecords<Row>({
                      collection,
                      uris: [spaceRecordUri(space, group, collection, "self")],
                    })
                  ).records[0]?.value as Record<string, unknown> | undefined,
              ),
            );
            return metaOf(group, about, config, policy);
          });
        }),

      async refreshPublic(input = {}) {
        if (!directoryOn) throw new Error(directoryOff);
        const limit = input.limit ?? refreshLimits.default;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > refreshLimits.most)
          throw new TypeError("invalid limit");
        if (input.groups && input.groups.length > MAX_CANDIDATES)
          throw new TypeError(`at most ${MAX_CANDIDATES} groups at a time`);
        if (input.groups && !input.groups.every(isDid)) throw new TypeError("expected group DIDs");
        const now = input.now ?? Date.now();
        if (!Number.isSafeInteger(now) || now < 1 || now > Date.now()) throw new TypeError("invalid refresh time");
        await store.ready();
        const { excluded, picked, fresh, deferred, backedOff } = await dir.pick({
          ...(input.groups ? { groups: input.groups } : {}),
          limit,
          force: input.force === true,
          now,
        });
        const result: PublicRefresh = {
          listed: [],
          closed: excluded,
          failed: [],
          reasons: {},
          fresh,
          deferred,
          backedOff,
        };
        const entries: Entry[] = [];
        const attempts: Attempt[] = [];
        // One at a time: each needs the group's host, and a call has a budget.
        for (const group of picked) {
          const found = await publicEntry(group, now).catch((error: unknown) => ({
            reason: error instanceof Error && error.message ? error.message.slice(0, 200) : "failed",
          }));
          if ("excluded" in found) {
            result.closed.push(group);
          } else if ("entry" in found) {
            entries.push(found.entry);
            (found.entry.profile ? result.listed : result.closed).push(group);
          } else {
            result.failed.push(group);
            result.reasons[group] = found.reason;
            attempts.push({ group, space: metaSpaceUri(group) });
          }
        }
        // A row that could not be stored is a failure of its group, not of the rest.
        for (const [group, reason] of await dir.save(entries, attempts, now)) {
          for (const list of [result.listed, result.closed]) {
            const at = list.indexOf(group);
            if (at >= 0) list.splice(at, 1);
          }
          result.failed.push(group);
          result.reasons[group] = reason;
        }
        return result;
      },

      async unlistPublic({ group }) {
        if (!directoryOn) throw new Error(directoryOff);
        if (!isDid(group)) throw new TypeError("expected a group DID");
        await store.ready();
        await dir.close(group, metaSpaceUri(group), Date.now(), "removed");
      },

      async listPublic(input = {}) {
        if (!directoryOn) throw new Error(directoryOff);
        await store.ready();
        return dir.list(input);
      },

      async updatePublicRanks(ranks) {
        if (!directoryOn) throw new Error(directoryOff);
        await store.ready();
        await dir.ranks(ranks);
      },

      roster: ({ userDid, group, max }) =>
        local(() =>
          reading(userDid, membersSpaceUri(group), async (reader) => {
            const list = (collection: string, did?: string, most?: number) =>
              pages((input) => reader.listRecords<Row>(input), collection, did, most);
            const [memberships, confirmations, ...rest] = await Promise.all([
              list(MEMBERSHIP_COLLECTION, group, max),
              list(CONFIRMATION_COLLECTION, undefined, max),
              list(ROLE_COLLECTION, group),
              list(RULE_COLLECTION, group),
              list(SPACE_INDEX_COLLECTION, group),
            ]);
            const lists = [memberships, ...rest];
            return rosterOf(
              lists.flatMap((found) =>
                found.rows.flatMap((row) => {
                  const ref = parseSpaceRecordUri(row.uri);
                  if (!ref || ref.repo !== group || ref.space !== membersSpaceUri(group)) return [];
                  const { value, cid, uri } = row;
                  if (!value || typeof value !== "object" || Array.isArray(value) || typeof cid !== "string")
                    return [];
                  return [{ uri, cid, collection: ref.collection, rkey: ref.rkey, value: value as Record<string, unknown> }];
                }),
              ),
              confirmations.rows.map((row) => ({ did: row.did, empty: false })),
              lists.some((found) => found.cutOff) || confirmations.cutOff,
            );
          }),
        ),

      async renew(input) {
        if (!hosts.has(input.origin)) throw new TypeError("unapproved group host");
        return renewGroup(spaces(), env[binding] as GroupsDatabase, store, rosterMaxAgeMs, input);
      },

      async query(input) {
        await store.ready();
        return queryGroups(spaces(), env[binding] as GroupsDatabase, { rosterMaxAgeMs, membersWarmMs }, env[cursorBinding], input);
      },

      async read(input) {
        const { userDid, group, space, also, gate, cleanMeta, lists, takedowns } = input;
        const plan = { userDid, group, space, also, gate, cleanMeta };
        await store.ready();
        const result = await reader({ ...plan, lists, takedowns });
        if (result.read) admissions.set(result, { plan, revision: result.revision });
        return result;
      },

      async recheck(prior) {
        const original = admissions.get(prior);
        if (!original) return "closed";
        const current = await reader(original.plan);
        if (!current.read) return current.reason;
        return current.revision === original.revision ? "same" : "changed";
      },

      groups: ({ userDid }) => store.provenGroups(userDid, Date.now() - membersWarmMs),
      removed,
      changed,

      person(client) {
        const members = (args: unknown[]) => {
          const group = groupOf(args[0]);
          return changed({ group, space: membersSpaceUri(group) });
        };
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
            const gone = await local(() => spaces().confirmSpaceDeleted({ space }));
            if (gone?.deleted) {
              if (directoryOn && space === metaSpaceUri(group))
                await dir.close(group, space, Date.now(), "removed").catch(() => {});
              await store.forgetSpace(space);
            }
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
      cursorBinding = base.bindings?.credentialEncryptionKey ?? "SPACES_CREDENTIAL_ENCRYPTION_KEY";
      const seen = new Set(
        (base.lexicons ?? []).map((lexicon) => (lexicon as { id?: string }).id),
      );
      const types = { ...spaceTypes, ...base.spaceTypes };
      return {
        onDemand: true,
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
            ? core(context.env, noContext).computed(
                input.userDid,
                input.spaceUri,
                input.hasLease,
                context.stored,
              )
            : ((await base.localAccess?.(input, context)) ?? false),
      };
    },
    attach(spaces) {
      attached = spaces;
    },
    integrated,
  };
}
