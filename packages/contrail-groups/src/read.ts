// The bounded reader: everything one release to one person needs from a
// group's stored Spaces, in a fixed number of database calls.
//
//   1. admit   one snapshot: what is known of the members Space and the
//              target, this person's membership, both policies, the role
//              definitions, and what Groups keeps about the person
//   2. read    bounded pages of the target (and the group's labels), each
//              snapshot carrying the same fences again
//   3. admit   again, from a new snapshot and the current time
//
// The decision in 1 and 3 is the index's own (`decision.ts`): the same
// functions `open` decides with, on the same facts, loaded together instead
// of one by one. Nothing is returned unless 3 agrees with 1 on every fence:
// both generations, both writer clocks, both rewrite counts, the evidence of
// both decisions, the person's grants and revocation counts, and the
// application's own gate. A clock that moved (someone wrote in between) is
// worth one fresh start; anything else is not retried.
//
// The reader asks no host, writes nothing and repairs nothing. `closed`
// means it could not prove the read from what is stored: the application
// runs what it ran before (`open`, which may ask the host) and starts over.
// It never serves a `closed` or `unavailable` read some other way.
import type {
  IntegratedSpacesRuntime,
  SnapshotCursor,
  SnapshotRecord,
  SpaceFacts,
  SpaceSnapshot,
  SpaceSnapshotInput,
} from "@atmo-dev/contrail-spaces";
import {
  LABEL_COLLECTION,
  MEMBERSHIP_COLLECTION,
  ROLE_COLLECTION,
  SPACE_POLICY_COLLECTION,
  membersSpaceUri,
  membershipRkey,
  metaSpaceUri,
  parseSpaceUri,
} from "./client/ids.js";
import { parseRole, type GroupRole } from "./client/records.js";
import { decide, freshAt, syncedAtOf, type SpaceTimes, type Windows } from "./decision.js";
import { roleGrant, standingOf, takenDown, type Standing, type TakenDown } from "./rules.js";
import type { GroupsDatabase, PersonRow, SpaceRow } from "./store.js";

/** Role definitions read for one decision. Past this the read is refused,
 * never decided on some of them. */
export const READ_ROLES = 200;
/** Labels read from one Space, as `takedowns` has it. */
export const READ_LABELS = 10_000;
/** Statements one read may run, both admissions included, and for how long. */
export const READ_STATEMENTS = 100;
export const READ_MS = 30_000;
const PAGE = 200;

export type GroupRecord = SnapshotRecord;

export interface GroupReadList {
  collection: string;
  /** Read from the group's members Space instead of the Space asked for
   * (its rules, for example): the person holds both. Takedowns are not
   * applied to such a list. */
  in?: "members";
  /** Only this writer's records. */
  did?: string;
  /** Records per page (default and at most 200). */
  limit?: number;
  /** Most pages to read (default 1). */
  pages?: number;
  /** Asked after each page that has a successor, with everything read of
   * this list so far: whether to read on. Without it, every allowed page is
   * read. Pure and synchronous. */
  more?: (records: readonly GroupRecord[]) => boolean;
  /** Continue a list a previous read left unfinished. */
  after?: SnapshotCursor;
}

/** One stored Space as an admission saw it. */
export interface GroupReadSpace extends SpaceFacts {
  /** Its published policy record as stored, and that record's CID. */
  policy: string | null;
  published: unknown;
  policyCid: string | null;
  /** When it was last known current here; 0 when not since the last write. */
  syncedAt: number;
}

/** What the application's gate is shown: typed facts, never a reader. */
export interface GroupReadView {
  userDid: string;
  group: string;
  space: string;
  now: number;
  /** As `standing()` answers. */
  standing: Standing & { fresh: boolean };
  /** The group's role definitions. */
  roles: GroupRole[];
  members: GroupReadSpace;
  /** The same object as `members` when the members Space is the target. */
  target: GroupReadSpace;
  /** The rows of the application's own statements (`also`), in order. */
  also: unknown[][];
}

export interface GroupReadInput {
  /** The person the result is for. Pass only a DID the application
   * authenticated. */
  userDid: string;
  group: string;
  /** The Space to read: one of this group's. */
  space: string;
  lists?: readonly GroupReadList[];
  /** Veto a directory-based read while the group's metadata has unsynced writes. */
  cleanMeta?: boolean;
  /** After asynchronous enrichment, check the exact prior revision in one
   * new admission. Cannot select any records or bypass any gate. */
  confirmRevision?: string;
  /** Leave out what the group took down: its labels in this Space and, for
   * whole accounts, in the members Space. All of them are read, or nothing
   * is returned. */
  takedowns?: boolean;
  /** The application's own statements on the same database, read in the
   * same transaction as each admission. For its gate; nothing else sees
   * their rows. At most three. */
  also?: (db: GroupsDatabase) => readonly unknown[];
  /** The application's own conditions on top of the index's decision,
   * from the facts of one admission. Pure and synchronous. Called for both
   * admissions; the second call is the last thing before the result. */
  gate?: (view: GroupReadView) => boolean;
}

export type GroupRead =
  | {
      read: true;
      /** The facts of the closing admission. */
      view: GroupReadView;
      /** Compare across rounds before joining pages. Not authorization or a reusable grant. */
      revision: string;
      /** In the order asked. `after` where a list has more than was read. */
      lists: { records: GroupRecord[]; after?: SnapshotCursor }[];
      /** What the group took down, with `takedowns`. Already applied to
       * `lists` by address, writer and CID. */
      taken?: TakenDown;
      /** A writer changed something while reading and it was read again. */
      retried: boolean;
      /** Upkeep the reader does not do: the visit is due to be written
       * down, or the target is past its window and due a refresh. `members`
       * says the same of the members Space. */
      due: { visit: boolean; refresh: boolean; members: { visit: boolean; refresh: boolean } };
      cost: { calls: number; statements: number };
    }
  | {
      read: false;
      /** `closed`: not provable from what is stored here. `unavailable`:
       * provable or not, nothing can be released now (writers that would
       * not hold still, too much to read). `unsupported`: this database or
       * one of the Space types cannot be read this way at all; nothing was
       * decided, and the application's other readers are the ones to use. */
      reason: "closed" | "unavailable" | "unsupported";
      cost: { calls: number; statements: number };
    };

export interface ReaderOptions {
  /** A group's own Space types the application may read as the group, once
   * the person holds the members Space and its gate passes. */
  ownTypes: ReadonlySet<string>;
  rosterMaxAgeMs: number;
  membersWarmMs: number;
  visitStepMs: number;
}

type Admission =
  | {
      ok: true;
      view: GroupReadView;
      /** What a later snapshot of the same Spaces must still show. */
      fence: string;
      /** What a later admission must still rest on. */
      evidence: string;
      /** When each Space's last visit was written down; null when never. */
      visitedAt: number | null;
      membersVisitedAt: number | null;
    }
  | { ok: false; reason: "closed" | "unavailable" };

class Stop extends Error {
  constructor(readonly reason: "closed" | "unavailable" | "conflict") {
    super(reason);
  }
}

const fenceOf = (facts: readonly (SpaceFacts | null)[]) => {
  if (facts.some((space) => !space || !space.clock)) return null;
  return JSON.stringify(
    facts.map((space) => [space!.space, space!.generation, space!.rebuilds, space!.clock]),
  );
};

export function createGroupReader(
  spaces: Pick<IntegratedSpacesRuntime, "snapshot">,
  db: GroupsDatabase,
  options: ReaderOptions,
) {
  /** What Groups keeps about one person and each Space, as `store.person`
   * and `store.rows` read it, in one statement. Read only: no schema is
   * made here, and a database without it fails the read. */
  const kept = (userDid: string, group: string, targets: readonly string[]) =>
    db
      .prepare(
        `WITH wanted(space_uri) AS (VALUES ${targets.map(() => "(?)").join(", ")})
         SELECT x.space_uri,
           (SELECT 1 FROM groups_refusals f
             WHERE f.space_uri = x.space_uri AND f.user_did = ?) AS refused,
           (SELECT p.epoch FROM groups_proofs p
             WHERE p.user_did = ? AND p.group_did = ?) AS epoch,
           (SELECT p.proven_at FROM groups_proofs p
             WHERE p.user_did = ? AND p.group_did = ?) AS proven_at,
           (SELECT a.epoch FROM groups_acceptances a
             WHERE a.user_did = ? AND a.space_uri = x.space_uri) AS accepted_epoch,
           (SELECT a.evidence FROM groups_acceptances a
             WHERE a.user_did = ? AND a.space_uri = x.space_uri) AS accepted_evidence,
           g.visited_at, g.checked_at, g.wrote_at
         FROM wanted x LEFT JOIN groups_spaces g ON g.space_uri = x.space_uri`,
      )
      .bind(...targets, userDid, userDid, group, userDid, group, userDid, userDid);

  return async function read(input: GroupReadInput): Promise<GroupRead> {
    try {
      return await bounded(input);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "SnapshotUnsupported")
        return { read: false, reason: "unsupported", cost: { calls: 0, statements: 0 } };
      throw error;
    }
  };

  async function bounded(input: GroupReadInput): Promise<GroupRead> {
    const { userDid, group, space } = input;
    const ref = parseSpaceUri(space);
    if (!ref || ref.authority !== group) throw new TypeError("not a Space of this group");
    if (userDid === group) throw new TypeError("a group does not read as a person");
    const members = membersSpaceUri(group);
    const targets = space === members ? [members] : [members, space];
    const own = space !== members && options.ownTypes.has(ref.type);
    const meta = metaSpaceUri(group);
    const keys = input.cleanMeta && !targets.includes(meta) ? [...targets, meta] : targets;
    const lists = input.lists ?? [];
    if (lists.length > 6) throw new TypeError("too many lists");
    const confirming = input.confirmRevision !== undefined;
    if (confirming && (lists.length || input.takedowns)) throw new TypeError("confirmation cannot read pages");
    // Read as the group, the target has no decision of the index's own:
    // the application's rule is the only one, and leaving it out is not one.
    if (own && typeof input.gate !== "function")
      throw new TypeError("a read as the group needs a gate");
    const started = Date.now();
    const cost = { calls: 0, statements: 0 };

    const snapshot = async (request: Omit<SpaceSnapshotInput, "authorityDid" | "spaces">) => {
      const statements =
        2 + (request.records?.length ?? 0) + (request.lists?.length ?? 0) + (request.also?.length ?? 0);
      if (
        cost.statements + statements > READ_STATEMENTS ||
        Date.now() - started > READ_MS
      )
        throw new Stop("unavailable");
      cost.calls++;
      cost.statements += statements;
      return spaces.snapshot({ ...request, authorityDid: group, spaces: targets });
    };

    const admit = async (): Promise<Admission> => {
      const extra = (input.also?.(db) ?? []) as never[];
      if (extra.length > 3) throw new TypeError("too many statements");
      const found = await snapshot({
        userDid,
        records: [
          { space: members, collection: MEMBERSHIP_COLLECTION, rkeys: [membershipRkey(userDid)] },
          ...targets.map((target) => ({
            space: target,
            collection: SPACE_POLICY_COLLECTION,
            rkeys: ["self"],
          })),
        ],
        lists: [{ space: members, collection: ROLE_COLLECTION, did: group, limit: READ_ROLES }],
        also: [kept(userDid, group, keys) as never, ...extra],
      });
      const now = Date.now();
      const windows: Windows = {
        now,
        rosterMaxAgeMs: options.rosterMaxAgeMs,
        membersWarmMs: options.membersWarmMs,
      };
      // The snapshot took time. A grant or credential that ran out while it
      // was read is not live at `now`, whatever the snapshot said of it.
      const seen = found.spaces.map(
        (facts) =>
          facts && {
            ...facts,
            lease: facts.lease && facts.lease.expiresAt > now ? facts.lease : null,
            credentialExpiresAt:
              facts.credentialExpiresAt !== null && facts.credentialExpiresAt > now
                ? facts.credentialExpiresAt
                : null,
          },
      );
      const fence = fenceOf(seen);
      // Not served here, or never written to: nothing to decide on.
      if (!fence || seen.some((facts) => facts!.policy !== "authority"))
        return { ok: false, reason: "closed" };
      const roleList = found.lists[0]!;
      // More roles than are read: no decision on some of them.
      if (roleList.after) return { ok: false, reason: "unavailable" };
      const rows = found.also[0] as Record<string, unknown>[];
      const person = (target: string): PersonRow & { row: SpaceRow | null } => {
        const row = rows.find((candidate) => candidate.space_uri === target);
        return {
          refused: row?.refused != null,
          epoch: Number(row?.epoch ?? 0),
          provenAt: row?.proven_at != null ? Number(row.proven_at) : null,
          accepted:
            row?.accepted_epoch != null && typeof row.accepted_evidence === "string"
              ? { epoch: Number(row.accepted_epoch), evidence: row.accepted_evidence }
              : null,
          row:
            row?.visited_at != null
              ? {
                  visitedAt: Number(row.visited_at),
                  checkedAt: Number(row.checked_at ?? 0),
                  wroteAt: Number(row.wrote_at ?? 0),
                }
              : null,
        };
      };
      if (input.cleanMeta) {
        const row = person(meta).row;
        if (row?.wroteAt && row.checkedAt <= row.wroteAt) return { ok: false, reason: "unavailable" };
      }
      const membership = found.records[0]?.[0]?.value ?? null;
      const describe = (target: string, index: number): GroupReadSpace & { times: SpaceTimes } => {
        const facts = seen[index]!;
        const policy = found.records[1 + index]?.[0] ?? null;
        const times = { row: person(target).row, at: facts.authoritySyncedAt };
        return {
          ...facts,
          published: policy?.value ?? null,
          policyCid: policy?.cid ?? null,
          syncedAt: syncedAtOf(times, windows),
          times,
        };
      };
      const described = targets.map(describe);
      const decisions = targets.map((target, index) => {
        // Read as the group: the person is decided for the members Space
        // alone, and the application's gate answers for the target.
        if (own && target === space) return null;
        return decide({
          person: person(target),
          roster: seen[0]!.generation,
          target: seen[index]!.generation,
          times: described[index].times,
          members: described[0].times,
          membership,
          policy: { cid: described[index].policyCid, value: described[index].published },
          hasLease: seen[index]!.lease !== null,
          windows,
        });
      });
      if (decisions.some((decision) => decision && !decision.read))
        return { ok: false, reason: "closed" };
      const grants = roleList.records.map((row) => roleGrant(row.rkey, row.value));
      const standing = standingOf(membership, grants);
      const about = person(members);
      const revoked = standing.member && about.epoch > 0 && about.provenAt === null;
      const strip = ({ times: _times, ...rest }: GroupReadSpace & { times: SpaceTimes }) =>
        rest as GroupReadSpace;
      const view: GroupReadView = {
        userDid,
        group,
        space,
        now,
        standing: {
          ...standing,
          fresh: !revoked && freshAt(described[0].syncedAt, windows),
        },
        roles: roleList.records.flatMap((row) => parseRole(row.rkey, row.value) ?? []),
        members: strip(described[0]),
        target: strip(described.at(-1)!),
        also: found.also.slice(1),
      };
      if (own && (!view.standing.fresh || !view.standing.member || !view.target.policyCid))
        return { ok: false, reason: "closed" };
      if (input.gate && input.gate(view) !== true) return { ok: false, reason: "closed" };
      return {
        ok: true,
        view,
        fence,
        visitedAt: person(space).row?.visitedAt ?? null,
        membersVisitedAt: person(members).row?.visitedAt ?? null,
        evidence: JSON.stringify([
          decisions.map((decision) => decision?.evidence ?? null),
          seen.map((facts) => [facts!.lease?.evidence ?? null, facts!.revocations]),
          view.target.policyCid,
        ]),
      };
    };

    /** One snapshot of pages, which must be of the copy that was admitted. */
    const pages = async (wanted: NonNullable<SpaceSnapshotInput["lists"]>, fence: string) => {
      const found: SpaceSnapshot = await snapshot({ lists: wanted });
      const now = fenceOf(found.spaces);
      // No longer served here: for `open` to say why, not for a retry.
      if (!now) throw new Stop("closed");
      if (now !== fence) throw new Stop("conflict");
      return found.lists.map((list) => {
        if (!list) throw new Stop("closed");
        return list;
      });
    };

    const attempt = async (retried: boolean): Promise<GroupRead> => {
      const opened = await admit();
      if (!opened.ok) return { read: false, reason: opened.reason, cost };

      let taken: TakenDown | undefined;
      if (input.takedowns) {
        const labels = targets.map(() => [] as GroupRecord[]);
        let pending = targets.map((_, index) => index);
        let cursors: (SnapshotCursor | undefined)[] = targets.map(() => undefined);
        while (pending.length) {
          const found = await pages(
            pending.map((index) => ({
              space: targets[index],
              collection: LABEL_COLLECTION,
              did: group,
              limit: PAGE,
              ...(cursors[index] ? { after: cursors[index] } : {}),
            })),
            opened.fence,
          );
          pending = pending.filter((index, position) => {
            labels[index].push(...found[position].records);
            cursors[index] = found[position].after;
            // Past the limit nothing of the Space is shown, rather than
            // something a label beyond it took down.
            if (labels[index].length > READ_LABELS) throw new Stop("unavailable");
            return Boolean(cursors[index]);
          });
        }
        taken = takenDown(group, labels.at(-1)!, space === members ? [] : labels[0], opened.view.now);
      }

      const results = lists.map(() => [] as GroupRecord[]);
      const cursors: (SnapshotCursor | undefined)[] = lists.map((list) => list.after);
      const read = lists.map(() => 0);
      let pending = lists.map((_, index) => index);
      while (pending.length) {
        const found = await pages(
          pending.map((index) => ({
            space: lists[index].in === "members" ? members : space,
            collection: lists[index].collection,
            ...(lists[index].did ? { did: lists[index].did } : {}),
            limit: Math.min(lists[index].limit ?? PAGE, PAGE),
            ...(cursors[index] ? { after: cursors[index] } : {}),
          })),
          opened.fence,
        );
        pending = pending.filter((index, position) => {
          results[index].push(...found[position].records);
          cursors[index] = found[position].after;
          read[index]++;
          return (
            Boolean(cursors[index]) &&
            read[index] < (lists[index].pages ?? 1) &&
            (lists[index].more?.(results[index]) ?? true)
          );
        });
      }

      // A confirmation is itself the fresh closing snapshot of a previous
      // read. It selects no pages and still checks every grant and app gate.
      const closed = confirming ? opened : await admit();
      if (Date.now() - started > READ_MS) throw new Stop("unavailable");
      if (!closed.ok) return { read: false, reason: closed.reason, cost };
      if (closed.fence !== opened.fence) throw new Stop("conflict");
      if (closed.evidence !== opened.evidence) return { read: false, reason: "closed", cost };
      const revision = JSON.stringify([userDid, closed.fence, closed.evidence]);
      if (confirming && input.confirmRevision !== revision) throw new Stop("unavailable");
      const { view } = closed;
      const windows: Windows = {
        now: view.now,
        rosterMaxAgeMs: options.rosterMaxAgeMs,
        membersWarmMs: options.membersWarmMs,
      };
      return {
        read: true,
        view,
        revision,
        lists: results.map((records, index) => ({
          records:
            taken && lists[index].in !== "members"
              ? records.filter((row) => !taken!.hides(row.uri, row.did, row.cid ?? ""))
              : records,
          ...(cursors[index] ? { after: cursors[index] } : {}),
        })),
        ...(taken ? { taken } : {}),
        retried,
        due: {
          visit: closed.visitedAt === null || view.now - closed.visitedAt >= options.visitStepMs,
          refresh: !freshAt(view.target.syncedAt, windows),
          members: {
            visit:
              closed.membersVisitedAt === null ||
              view.now - closed.membersVisitedAt >= options.visitStepMs,
            refresh: !freshAt(view.members.syncedAt, windows),
          },
        },
        cost,
      };
    };

    for (let again = 0; ; again++) {
      try {
        return await attempt(again > 0);
      } catch (error) {
        if (!(error instanceof Stop)) throw error;
        if (error.reason !== "conflict") return { read: false, reason: error.reason, cost };
        // A writer changed something in between. Once more from scratch;
        // a second time the caller is told, not kept waiting.
        if (again) return { read: false, reason: "unavailable", cost };
      }
    }
  }
}
