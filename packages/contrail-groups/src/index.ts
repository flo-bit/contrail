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
  LocalAccessAnswer,
  SpaceListInput,
  SpaceReader,
  SpaceTypeConfig,
  SpacesWorkerEnv,
  SpacesWorkerOptions,
  StoredSpaces,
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
import { parseRole, type GroupRole } from "./client/records.js";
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
  accepted,
  currentRow,
  decisionEvidence,
  evidenceOf,
  freshAt,
  reads as readsOn,
  syncedAtOf,
  type Windows,
} from "./decision.js";
import { createGroupReader, type GroupRead, type GroupReadInput } from "./read.js";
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
export type { GroupMeta } from "./client/meta.js";
export type { GroupRole } from "./client/records.js";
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
  /** Space types of a group that the application itself reads as the group
   * (`read`), once the person it reads for holds the members Space, their
   * standing is fresh and the application's own gate passes: a store only
   * the group reads, such as a report inbox. Never a type people are
   * granted read access to. */
  ownTypes?: readonly string[];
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
  /** With `policy: true`, the Space's published policy record as stored,
   * read under the authorization this answer is: they were let in, it was
   * read, and they were let in again on the same evidence. Absent when
   * nothing is stored. */
  policy?: unknown;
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
  /** Members, roles, rules and listed Spaces from the members Space. Null
   * when `userDid` cannot read it here. */
  roster(input: {
    userDid?: string;
    group: string;
    /** Most memberships read (default 1000). */
    max?: number;
  }): Promise<GroupRoster | null>;
  /** The group's roles alone, from the members Space: one list, where
   * `roster` reads five. At most 1000. Null when `userDid` cannot read it
   * here. */
  roles(input: { userDid?: string; group: string }): Promise<GroupRole[] | null>;
  /** What the group's takedowns hide in one of its Spaces. Apply it to
   * every list of that Space's records before showing them. */
  takedowns(input: { space: string; now?: number; signedOut?: boolean }): Promise<TakenDown>;
  /** Everything one release to one person needs from a group's stored
   * Spaces, in a fixed number of database calls: who they are in the group,
   * both policies, and bounded pages of one Space with the group's
   * takedowns applied. Decided as `open` decides from what is stored, once
   * before reading and again, from a new snapshot, before returning; a
   * write in between is read again once. Asks no host and writes nothing:
   * on `closed`, run `open` (which may ask the host) and call this again.
   * Never serve a read it did not return some other way. With
   * `delegation`, a visit or refresh of the Space read that is due is done
   * behind the answer, as `open` does it. `upkeep: false` leaves that to
   * the application (`due` in the answer says what is): for a read that
   * must not count as a visit to the Space. */
  read(
    input: GroupReadInput & {
      delegation?: (space: string) => Promise<string>;
      upkeep?: boolean;
    },
  ): Promise<GroupRead>;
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
  const ownTypes = new Set(options.ownTypes ?? []);
  /** Content Spaces being refreshed behind a page, one pass each. */
  const refreshing = new Map<string, Promise<void>>();
  let attached: Spaces<Env> | undefined;

  const authority: NonNullable<SpaceTypeConfig["authority"]> = ({ host, published }) =>
    hosts.has(host) && published?.$type === GROUP_POLICY;

  const trust = {
    authority,
    checkLeases: true,
    allowHost: (group, origin, db) => groupsStore(db).pin(group, origin, hosts.has(origin)),
    // `allowStored` for the group's own read, as one statement of a snapshot.
    storedInSnapshot: {
      statement: (group, db) =>
        db.prepare(`SELECT origin FROM groups_hosts WHERE group_did = ? AND moved = 0`).bind(group),
      allow: (_group, _space, rows) => {
        const origin = (rows[0] as { origin?: unknown } | undefined)?.origin;
        return typeof origin === "string" && hosts.has(origin);
      },
    },
    async allowStored(group, space, db, anonymous) {
      const store = groupsStore(db);
      if (!anonymous) {
        const origin = await store.origin(group);
        return Boolean(origin && hosts.has(origin));
      }
      // Without a person: the pin, and nothing the application wrote since
      // the copy was last brought up to date. One statement for both.
      const { origin, space: row } = await store.pinned(group, space);
      if (!origin || !hosts.has(origin)) return false;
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
    const from = attached;
    let runtime: IntegratedSpacesRuntime | undefined;
    // A decision handed `stored` by Spaces never needs a runtime of its own.
    const made = () => (runtime ??= from.integrated(env, ctx));
    const store: GroupsStore = groupsStore(env[binding] as GroupsDatabase);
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
    const one = async (...args: Parameters<typeof record>) => (await record(...args))?.value ?? null;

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
    const all = (
      userDid: string | undefined,
      space: string,
      collection: string,
      did?: string,
      max?: number,
    ) =>
      pages(
        (input) => made().listSpaceRecords<Row>({ userDid, space, ...input }),
        collection,
        did,
        max,
      );

    /** The lean read where Spaces has it; the whole state otherwise. */
    const freshness = (input: { userDid: string; space: string }) => {
      const spaces = made();
      return spaces.getSpaceFreshness
        ? spaces.getSpaceFreshness(input)
        : spaces.getSpaceState(input);
    };

    /** Several reads of one Space under one authorization, checked again
     * before anything is returned. With a Spaces that has no sessions each
     * read is authorized on its own, as before. */
    const reading = <T>(
      userDid: string | undefined,
      space: string,
      work: (reader: Reads) => Promise<T>,
    ): Promise<T> => {
      const spaces = made();
      if (spaces.readSpace) return spaces.readSpace({ userDid, space }, work);
      return work({
        freshness: () => freshness({ userDid: userDid!, space }),
        listRecords: (input) => spaces.listSpaceRecords({ userDid, space, ...input }),
        getRecords: (input) => spaces.getSpaceRecords({ userDid, space, ...input }),
      });
    };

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

    /** Whether the copy of that time kept here settles it: still fresh,
     * and from after the application's last write to the Space. */
    const current = (row: SpaceRow | null | undefined) => currentRow(row, windows());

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
      known?: SpaceRow | null,
    ) => {
      const members = membersSpaceUri(group);
      let rows: Promise<Map<string, SpaceRow>> | undefined;
      const row = async (target: string) =>
        target === space && known !== undefined
          ? known
          : ((await (rows ??= store.rows([...new Set([space, members])]))).get(target) ?? null);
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
        // The time Spaces has is read only when the copy kept here does not
        // settle it; the rule is `syncedAtOf` either way.
        return syncedAtOf(
          { row: kept, at: kept && current(kept) ? null : await at(target) },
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
    const syncedAt = (space: string, group: string, known?: SpaceRow | null) =>
      facts(group, space, undefined, known).syncedAt(space);

    /** An exchange with the host that began at `since` just returned. The
     * time the group's own repo was read to the end, only if by something
     * that started no earlier; then the copy here is brought up to it. A
     * time from before the exchange says nothing about it, and is null.
     * (Compared to the millisecond: a runtime's clock may not move between
     * the two.) */
    const mark = async (space: string, group: string, since: number): Promise<number | null> => {
      const at = await groupReader(group).syncedAt(space);
      if (at === null || at < since) return null;
      await store.checked(space, at);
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
      if (!group) return false;
      const person = await store.person(userDid, group, space);
      if (person.refused) return false;
      const known = facts(group, space, groupReader(group, stored));
      const snapshot = await evidence(userDid, group, space, known);
      if (!accepted(person, snapshot)) return false;
      // The roster's age is read only where the rule (`reads`) asks for it.
      const needsRoster = snapshot.allowed
        ? person.provenAt !== null && Date.now() - person.provenAt < membersWarmMs
        : hasLease && snapshot.member;
      const read = readsOn({
        person,
        evidence: snapshot,
        hasLease,
        rosterFresh: needsRoster ? await known.rosterFresh() : false,
        windows: windows(),
      });
      if (!read || !stored) return read;
      return { read, evidence: decisionEvidence(person, snapshot) };
    };

    const roleGrants = async (group: string) =>
      (await all(group, membersSpaceUri(group), ROLE_COLLECTION, group)).rows.map(
        (row) => roleGrant(parseSpaceRecordUri(row.uri)?.rkey ?? "", row.value),
      );

    return {
      get spaces() {
        return made();
      },
      store,
      fresh,
      one,
      all,
      pages,
      reading,
      facts,
      syncedAt,
      mark,
      current,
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
    const {
      spaces,
      store,
      current,
      one,
      all,
      pages,
      reading,
      facts,
      syncedAt,
      mark,
      evidence,
    } = core(env, ctx);

    type Access = { read: boolean; grantedAt?: string };
    const access = async (userDid: string | undefined, space: string): Promise<Access> =>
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
      reads: (userDid: undefined, space: string) => Promise<Access>,
      marks: Map<string, number>,
    ): Promise<Opened> => {
      if ((await reads(undefined, space)).read) return { read: true, via: "public" };
      try {
        await spaces.authorizeSpace({ space, wait: true });
        const group = parseSpaceUri(space)!.authority;
        const at = await mark(space, group, 0);
        if (at !== null) marks.set(space, at);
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
        /** Times an exchange with the host left for a Space that had no row
         * yet: a visit makes the row, and then they are written down. */
        const marks = new Map<string, number>();
        const visit = async (targets: string[]) => {
          await store.visit(targets, group, Date.now());
          for (const target of targets) {
            const at = marks.get(target);
            if (at !== undefined) await store.checked(target, at);
          }
        };
        /** The policy read under the authorization that last let them in. */
        let policy: unknown;
        const policyUri = spaceRecordUri(space, group, SPACE_POLICY_COLLECTION, "self");
        /** May they read `target` now? For the Space being opened with
         * `policy: true` the answer and the policy are one authorized read:
         * let in, the record read, let in again on the same evidence. */
        const reads = async (who: string | undefined, target: string): Promise<Access> => {
          if (!input.policy || target !== space) return access(who, target);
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
          const answer: Opened =
            opened.read && policy !== undefined ? { ...opened, policy } : opened;
          const now = Date.now();
          if (!opened.read || (row && now - row.visitedAt < VISIT_STEP)) return answer;
          const published =
            policy !== undefined ? policy : await one(space, group, SPACE_POLICY_COLLECTION, "self");
          if (rulesOf(published) === null) return answer;
          await visit([...new Set([space, members, metaSpaceUri(group)])]);
          return answer;
        };
        if (!userDid) return visited(await anonymous(space, undefined, reads, marks));

        const allowed = await reads(userDid, space);
        if (allowed.read) {
          const opened = await visited({
            read: true,
            as: userDid,
            via: allowed.grantedAt ? "grant" : "roster",
          });
          // Last, so nothing of it runs before the answer is on its way.
          refresh(userDid, space, group, row, delegation);
          return opened;
        }
        if (!delegation) return visited(await anonymous(space, undefined, reads, marks));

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
          const at = await mark(target, group, since);
          if (at !== null) marks.set(target, at);
          const known = facts(group, target);
          const snapshot = await evidence(userDid, group, target, known);
          if (!snapshot) return "unavailable";
          if (target === members) {
            if (!(await known.rosterFresh())) return "unavailable";
            await store.prove(userDid, group, since, epoch);
            await visit([members, metaSpaceUri(group)]);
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
        return visited(
          reason
            ? await anonymous(space, reason, reads, marks)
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
                  return ref
                    ? [{ collection: ref.collection, rkey: ref.rkey, value: row.value }]
                    : [];
                }),
              ),
              confirmations.rows.map((row) => ({ did: row.did, empty: false })),
              lists.some((found) => found.cutOff) || confirmations.cutOff,
            );
          }),
        ),

      roles: ({ userDid, group }) =>
        local(async () =>
          (await all(userDid, membersSpaceUri(group), ROLE_COLLECTION, group)).rows.flatMap(
            (row) => {
              const ref = parseSpaceRecordUri(row.uri);
              const role = ref ? parseRole(ref.rkey, row.value) : null;
              return role ? [role] : [];
            },
          ),
        ),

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

      async read(input) {
        if (!spaces.snapshot)
          return { read: false, reason: "unsupported", cost: { calls: 0, statements: 0 } };
        await store.ready();
        const found = await createGroupReader(spaces, env[binding] as GroupsDatabase, {
          ownTypes,
          rosterMaxAgeMs,
          membersWarmMs,
          visitStepMs: VISIT_STEP,
        })(input);
        // Upkeep stays what `open` does, behind the answer: the visit that
        // keeps the group's Spaces in sync, and a refresh past the window.
        if (found.read && input.upkeep !== false && (found.due.visit || found.due.refresh)) {
          const own = ownTypes.has(parseSpaceUri(input.space)?.type ?? "");
          ctx.waitUntil(
            this.open(
              own
                ? { userDid: input.group, space: input.space }
                : { userDid: input.userDid, space: input.space, delegation: input.delegation },
            ).catch(() => {}),
          );
        }
        return found;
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
            ? core(context.env, noContext).computed(
                input.userDid,
                input.spaceUri,
                input.hasLease,
                context.stored,
              )
            : ((await base.localAccess?.(input, context)) ?? false),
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
