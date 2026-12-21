// The public directory of groups: what a group's meta Space says of it, kept
// for the groups whose meta Space an anonymous read could open, so an
// application can list and search them without opening each one.
//
// Only what anyone could read is kept, and only from a read that named
// nobody. A row is a derived cache of public records, in the private store
// beside the rest of Groups' tables; it is never written into the
// application's public index, and nothing here reads or keeps members.
import {
  isDid,
  metaOf,
  type BlobRef,
  type JoinPolicy,
} from "@atmo-dev/groups";
import { TAKEDOWN, takenDown, type LabelRecord } from "./rules.js";
import type { GroupsDatabase } from "./store.js";

/** A group's public profile, as its meta Space published it. */
export interface PublicGroup {
  /** The group's DID. */
  did: string;
  name: string;
  description?: string;
  website?: string;
  /** The picture's blob. Serve it from the meta Space (`space`) with the
   * Spaces blob read, anonymously, as a public read: it is not stored here. */
  avatar?: BlobRef;
  /** `null` for a config whose policy this package does not know. */
  joinPolicy: JoinPolicy | null;
  /** The group's meta Space. */
  space: string;
  /** When this profile was last read from the group's public Space. */
  checkedAt: number;
}

export interface PublicQuery {
  /** Words that must all appear in the name or description, in any case. */
  query?: string;
  /** Groups per page (default 20, or all requested DIDs, at most 100). */
  limit?: number;
  /** From a previous page: its position, not a grant. */
  cursor?: string;
  /** Only these groups (at most 100 DIDs), for naming the groups an
   * application already holds, such as the authors of a page of events. */
  groups?: readonly string[];
  /** `name` (default): by name, then DID. `rank`: the groups the
   * application gave a rank (`updatePublicRanks`) first, highest first, then
   * the rest; by name, then DID, within one rank and among the rest. A cursor
   * holds its order: one from the other order is refused. */
  order?: "name" | "rank";
}

/** One group's rank for `listPublic({ order: "rank" })`: any finite number,
 * higher first, or `null` to clear it. */
export interface PublicRank {
  did: string;
  rank: number | null;
}

export interface PublicPage {
  /** In the order asked for: by name, then DID, unless `order: "rank"`. */
  groups: PublicGroup[];
  /** Absent on the last page. */
  cursor?: string;
}

export interface PublicRefreshInput {
  /** The groups to look at, as many as a few hundred DIDs: the application
   * takes them from its own index of group declarations. Omitted, the groups
   * already known here that are due. */
  groups?: readonly string[];
  /** Most groups opened in this call (default 1, at most 50). Each costs the
   * database about a dozen queries here, and the group host's sync on top
   * (see the README): size it to your plan's limits. */
  limit?: number;
  /** Open them even if their profile is current. */
  force?: boolean;
  /** Read start time for replays (default now, never in the future). */
  now?: number;
}

export interface PublicRefresh {
  /** Read as public. A concurrent invalidation still wins at list time. */
  listed: string[];
  /** Not publicly readable (closed or concealed from anyone without an
   * account, taken down, a host this application does not ask, or no
   * profile), and now out of the directory. */
  closed: string[];
  /** Could not be told now (an outage, a pass still running, or a profile
   * that could not be stored), or not stored. A listed one stays as it was;
   * `reasons` says why. */
  failed: string[];
  /** Why each group in `failed` failed, in a few words. */
  reasons: Record<string, string>;
  /** Left alone: current. */
  fresh: string[];
  /** Over `limit` or superseded by a newer change: ask again with fresh candidates. */
  deferred: string[];
  /** Due, but failed lately: not asked again until its wait is over (an
   * hour after the first failure, then longer), so that it does not take the
   * place of the others. Always empty without `groups`. */
  backedOff: string[];
}

/** What one read of a public meta Space found. */
export interface MetaFound {
  about: { uri: string; did: string; cid: string; value: unknown } | undefined;
  config: { uri: string; did: string; cid: string; value: unknown } | undefined;
  policy: { value: unknown } | undefined;
  labels: readonly (LabelRecord & { uri: string; cid: string })[];
  /** More labels than were read: nothing can be said of what is taken down. */
  cutOff: boolean;
}

/** A directory row: a profile, or the fact that the group is not public. */
export type Entry =
  | { group: string; space: string; checkedAt: number; profile: Omit<PublicGroup, "checkedAt"> }
  | { group: string; space: string; checkedAt: number; profile?: undefined };

export const MAX_CANDIDATES = 500;
const PAGE = 20;
const MOST = 100;
const DEFAULT_REFRESH = 1;
const MOST_REFRESH = 50;
const WORDS = 8;
const QUERY = 200;
/** Most groups one `updatePublicRanks` call may name. */
const MOST_RANKS = 500;
/** Ranks in one statement: 50 rows of two bound parameters (DID, rank) are
 * exactly D1's limit of 100 a statement, so nothing more may be bound in it.
 * 500 ranks are 10 statements of one batch. */
const RANKS_PER_STATEMENT = 50;
/** After a failed read a group is left alone for this long times the square
 * of the failures in a row (up to `MOST_FAILURES`), so that one that keeps
 * failing does not hold the others back. */
const BACKOFF_MS = 60 * 60_000;
const MOST_FAILURES = 5;
/** Labels that keep a group out of the list. `!hide` counts here only: the
 * group host serves what it marks, so reads of records ignore it. */
const UNLISTED = [TAKEDOWN, "!hide"];

/** Public, or not: from the three records and the labels of one read of the
 * meta Space made without a person. A group is listed only if its stored
 * policy lets anyone read, it has a name, and nothing it published for the
 * directory (its profile, its config, or the group itself) is taken down or
 * hidden (`!takedown`, `!hide`) by its own labels in that Space. The members Space's labels are not public,
 * so they are not asked. */
export function entryOf(group: string, space: string, found: MetaFound, now: number): Entry {
  const closed = { group, space, checkedAt: now } as const;
  if (found.cutOff) return closed;
  const meta = metaOf(
    group,
    found.about?.value as Record<string, unknown> | undefined,
    found.config?.value as Record<string, unknown> | undefined,
    found.policy?.value as Record<string, unknown> | undefined,
  );
  const name = meta.name?.trim();
  if (!meta.publicRead || !name) return closed;
  const taken = takenDown(group, found.labels, [], now, UNLISTED);
  if (taken.hidesAccount(group)) return closed;
  for (const record of [found.about, found.config])
    if (record && taken.hides(record.uri, record.did, record.cid)) return closed;
  return {
    group,
    space,
    checkedAt: now,
    profile: {
      did: group,
      name,
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.website ? { website: meta.website } : {}),
      ...(meta.avatar ? { avatar: meta.avatar } : {}),
      joinPolicy: meta.joinPolicy,
      space,
    },
  };
}

const TABLE = [
  `CREATE TABLE IF NOT EXISTS groups_directory (
     group_did TEXT PRIMARY KEY,
     space_uri TEXT NOT NULL,
     public INTEGER NOT NULL,
     name TEXT,
     name_key TEXT,
     search_key TEXT,
     description TEXT,
     website TEXT,
     avatar TEXT,
     join_policy TEXT,
     checked_at BIGINT NOT NULL,
     stale_at BIGINT NOT NULL DEFAULT 0,
     tried_at BIGINT NOT NULL DEFAULT 0,
     failures INTEGER NOT NULL DEFAULT 0,
     retry_scope TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS groups_directory_by_name
     ON groups_directory (public, name_key, group_did)`,
  // The application's order: a rank per group, nothing else. A rank never
  // lists a group; `list` reads it only beside a row it lists anyway.
  `CREATE TABLE IF NOT EXISTS groups_directory_rank (
     group_did TEXT PRIMARY KEY,
     rank REAL NOT NULL
   )`,
];
const ready = new WeakMap<object, Promise<void>>();

const escape = (word: string) => word.replace(/[\\%_]/g, (char) => `\\${char}`);
const base64 = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const unbase64 = (text: string) =>
  new TextDecoder().decode(
    Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0)),
  );

const isRank = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Where a page ends: `[name, did]` by name, `[rank or null, name, did]` by
 * rank, so that a cursor of one order is not one of the other. A rank is a
 * double, written by `JSON.stringify` in the shortest form that reads back
 * as the same double, so the cursor holds exactly the stored value. */
function position(cursor: string, ranked: false): [string, string];
function position(cursor: string, ranked: true): [number | null, string, string];
function position(cursor: string, ranked: boolean): unknown[] {
  try {
    if (cursor.length > 4096) throw new TypeError();
    const value: unknown = JSON.parse(unbase64(cursor));
    if (
      Array.isArray(value) &&
      value.length === (ranked ? 3 : 2) &&
      typeof value.at(-2) === "string" &&
      typeof value.at(-1) === "string" &&
      (!ranked || value[0] === null || isRank(value[0])) &&
      base64(JSON.stringify(value)) === cursor
    )
      return value;
  } catch {
    // Not one of ours.
  }
  throw new TypeError("invalid directory cursor");
}

/** The words of a query, each a lower-case fragment that must occur. */
export function words(query: string | undefined): string[] {
  if (query !== undefined && typeof query !== "string") throw new TypeError("invalid query");
  if ((query ?? "").length > QUERY) throw new TypeError("query too long");
  const found = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (found.length > WORDS) throw new TypeError("too many words in the query");
  return found;
}

/** A group whose read failed: not listed, not changed, and left alone for a
 * while. */
export interface Attempt {
  group: string;
  space: string;
}

const failureOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200) || "failed";

export function directory(
  db: GroupsDatabase,
  options: { hosts: readonly string[]; maxAgeMs: number },
) {
  /** The table exists: made on first use, once for this isolate. Only an
   * application that turned the directory on reaches this. */
  const prepared = () => {
    let init = ready.get(db);
    if (!init) {
      init = (async () => {
        try {
          await db.batch(TABLE.map((sql) => db.prepare(sql)));
        } catch {
          for (const sql of TABLE) await db.prepare(sql).run();
        }
      })();
      ready.set(db, init);
      init.catch(() => ready.delete(db));
    }
    return init;
  };
  const hosts = JSON.stringify([...options.hosts].sort());
  const approved = `SELECT group_did FROM groups_hosts
    WHERE moved = 0 AND origin IN (SELECT value FROM json_each(?))`;
  /** Profiles older than this are not listed. Re-reading starts at half. */
  const refreshAfter = Math.floor(options.maxAgeMs / 2);

  const upsert = (entry: Entry) => {
    const profile = entry.profile;
    const text = profile ? `${profile.name}\n${profile.description ?? ""}`.toLowerCase() : null;
    return db
      .prepare(
        `INSERT INTO groups_directory (group_did, space_uri, public, name, name_key, search_key,
           description, website, avatar, join_policy, checked_at, tried_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (group_did) DO UPDATE SET space_uri = excluded.space_uri,
           public = excluded.public, name = excluded.name, name_key = excluded.name_key,
           search_key = excluded.search_key, description = excluded.description,
           website = excluded.website, avatar = excluded.avatar,
           join_policy = excluded.join_policy, checked_at = excluded.checked_at,
           tried_at = excluded.checked_at, failures = 0, retry_scope = NULL
         WHERE (groups_directory.checked_at < excluded.checked_at OR
                (groups_directory.checked_at = excluded.checked_at AND excluded.public <= groups_directory.public))
           AND groups_directory.tried_at <= excluded.checked_at
           AND groups_directory.stale_at < excluded.checked_at`,
      )
      .bind(
        entry.group,
        entry.space,
        profile ? 1 : 0,
        profile?.name ?? null,
        profile ? profile.name.toLowerCase() : null,
        text,
        profile?.description ?? null,
        profile?.website ?? null,
        profile?.avatar ? JSON.stringify(profile.avatar) : null,
        profile?.joinPolicy ?? null,
        entry.checkedAt,
        entry.checkedAt,
      );
  };

  /** A read that failed: when, and how many in a row. Nothing else of the
   * row changes, so what is listed stays as it was, and a group not known
   * yet gets a row that cannot be listed. */
  const attempt = (found: Attempt, now: number) =>
    db
      .prepare(
        `INSERT INTO groups_directory (group_did, space_uri, public, checked_at, tried_at, failures, retry_scope)
         VALUES (?, ?, 0, 0, ?, 1, ?)
         ON CONFLICT (group_did) DO UPDATE SET
           tried_at = excluded.tried_at, retry_scope = excluded.retry_scope,
           failures = CASE WHEN groups_directory.retry_scope = excluded.retry_scope
                           THEN MIN(groups_directory.failures + 1, ${MOST_FAILURES}) ELSE 1 END
         WHERE groups_directory.tried_at < excluded.tried_at
           AND groups_directory.stale_at < excluded.tried_at`,
      )
      .bind(found.group, found.space, now, hosts);

  return {
    /** One query: only groups whose last public read is recent, that nothing
     * has marked stale since, that still sit at a host this application asks,
     * and whose meta Space the application has not written to since it was
     * last brought up to date. `now` is the real clock, unless a test says. */
    async list(input: PublicQuery, now = Date.now()): Promise<PublicPage> {
      await prepared();
      const limit = input.limit ?? (input.groups ? Math.max(input.groups.length, 1) : PAGE);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST) throw new TypeError("invalid limit");
      if (input.order !== undefined && input.order !== "name" && input.order !== "rank")
        throw new TypeError("invalid order");
      const ranked = input.order === "rank";
      // By rank, highest first: a ranked group below the cursor's rank, or at
      // it and after its name, or any unranked one; past the ranked ones, only
      // unranked ones after the cursor's name.
      const [after, from] =
        input.cursor === undefined
          ? [undefined, ""]
          : !ranked
            ? [position(input.cursor, false), "AND (d.name_key, d.group_did) > (?, ?)"]
            : (([rank, name, did]) =>
                rank === null
                  ? [[name, did], "AND r.rank IS NULL AND (d.name_key, d.group_did) > (?, ?)"]
                  : [[rank, rank, name, did],
                     "AND (r.rank IS NULL OR r.rank < ? OR (r.rank = ? AND (d.name_key, d.group_did) > (?, ?)))"])(
                position(input.cursor, true),
              );
      const terms = words(input.query);
      if (input.groups && input.groups.length > MOST) throw new TypeError(`at most ${MOST} groups at a time`);
      if (input.groups && !input.groups.every(isDid))
        throw new TypeError("expected group DIDs");
      const { results } = await db
        .prepare(
          `SELECT d.group_did, d.space_uri, d.name, d.name_key, d.description, d.website, d.avatar,
                  d.join_policy, d.checked_at${ranked ? ", r.rank" : ""}
           FROM groups_directory d
           ${ranked ? "LEFT JOIN groups_directory_rank r ON r.group_did = d.group_did" : ""}
           WHERE d.public = 1 AND d.checked_at > ? AND d.stale_at < d.checked_at
             AND d.group_did IN (${approved})
             AND EXISTS (SELECT 1 FROM spaces_watches w
               JOIN spaces_anonymous a USING (space_uri, generation)
               JOIN spaces_direct_grants g USING (space_uri, generation)
               WHERE w.space_uri = d.space_uri AND w.public_read = 1 AND w.status IN ('active', 'idle')
                 AND g.epoch = a.epoch AND g.policy_cid = a.policy_cid)
             AND NOT EXISTS (SELECT 1 FROM groups_spaces s WHERE s.space_uri = d.space_uri AND s.wrote_at > 0)
             ${input.groups ? "AND d.group_did IN (SELECT value FROM json_each(?))" : ""}
             ${terms.map(() => `AND d.search_key LIKE ? ESCAPE '\\'`).join(" ")}
             ${from}
           ORDER BY ${ranked ? "CASE WHEN r.rank IS NULL THEN 1 ELSE 0 END, r.rank DESC, " : ""}d.name_key, d.group_did LIMIT ?`,
        )
        .bind(now - options.maxAgeMs, hosts, ...(input.groups ? [JSON.stringify([...input.groups])] : []), ...terms.map((word) => `%${escape(word)}%`), ...(after ?? []), limit + 1)
        .all<{
          group_did: string;
          space_uri: string;
          name: string;
          name_key: string;
          description: string | null;
          website: string | null;
          avatar: string | null;
          join_policy: string | null;
          checked_at: number | string;
          rank?: number | null;
        }>();
      const page = results.slice(0, limit);
      const last = page.at(-1);
      // A REAL comes back as the same double it was stored as; -0 reads as 0.
      const end = last && (ranked ? [last.rank == null ? null : Number(last.rank) || 0, last.name_key, last.group_did]
        : [last.name_key, last.group_did]);
      return {
        groups: page.map((row) => ({
          did: row.group_did,
          name: row.name,
          ...(row.description ? { description: row.description } : {}),
          ...(row.website ? { website: row.website } : {}),
          ...(row.avatar ? { avatar: JSON.parse(row.avatar) as BlobRef } : {}),
          joinPolicy: row.join_policy as JoinPolicy | null,
          space: row.space_uri,
          checkedAt: Number(row.checked_at),
        })),
        ...(results.length > limit && end ? { cursor: base64(JSON.stringify(end)) } : {}),
      };
    },

    /** The application's ranks, in one call: set the ranks given, clear
     * those given as `null`, leave every other group's as it is. A rank is
     * kept for any DID: it is read only beside a group `list` lists anyway,
     * so it can never make one appear. Ranks are bound as parameters, never
     * carried in JSON: SQLite reads a JSON number to about 15 digits (and the
     * largest doubles as infinity), a bound double exactly. */
    async ranks(input: readonly PublicRank[]): Promise<void> {
      if (!Array.isArray(input)) throw new TypeError("expected an array of ranks");
      if (input.length > MOST_RANKS) throw new TypeError(`at most ${MOST_RANKS} groups at a time`);
      const seen = new Set<string>();
      for (const item of input as readonly unknown[]) {
        const { did, rank } = (item ?? {}) as { did?: unknown; rank?: unknown };
        if (typeof did !== "string" || !isDid(did)) throw new TypeError("expected group DIDs");
        if (rank !== null && !isRank(rank)) throw new TypeError("invalid rank: a finite number, or null");
        if (seen.has(did)) throw new TypeError("a group may be given once");
        seen.add(did);
      }
      if (!input.length) return;
      await prepared();
      const set = input.filter((item): item is { did: string; rank: number } => item.rank !== null);
      const cleared = input.filter((item) => item.rank === null);
      const statements = [
        ...(cleared.length
          ? [db.prepare(`DELETE FROM groups_directory_rank WHERE group_did IN (SELECT value FROM json_each(?))`)
              .bind(JSON.stringify(cleared.map((item) => item.did)))]
          : []),
        ...Array.from({ length: Math.ceil(set.length / RANKS_PER_STATEMENT) }, (_, chunk) => {
          const rows = set.slice(chunk * RANKS_PER_STATEMENT, (chunk + 1) * RANKS_PER_STATEMENT);
          return db
            .prepare(
              `INSERT INTO groups_directory_rank (group_did, rank)
               VALUES ${rows.map(() => "(?, ?)").join(", ")}
               ON CONFLICT (group_did) DO UPDATE SET rank = excluded.rank`,
            )
            .bind(...rows.flatMap((item) => [item.did, item.rank || 0]));
        }),
      ];
      if (statements.length === 1) await statements[0]!.run();
      else await db.batch(statements);
    },

    /** The groups to open now, one query: those with no row, those marked
     * stale since they were read, and those read longer ago than half the
     * time a profile is listed for, oldest first. A group whose last reads
     * failed waits (`backedOff`) so that it does not stand in the way. */
    async pick(input: { groups?: readonly string[]; limit: number; force: boolean; now: number }) {
      await prepared();
      const { limit, force, now } = input;
      const cutoff = now - refreshAfter;
      if (!input.groups) {
        const { results } = await db
          .prepare(
            `SELECT group_did FROM groups_directory
             WHERE public <> -1 AND group_did IN (${approved})
               AND stale_at < ? AND tried_at <= ?
               AND (? = 1 OR stale_at >= checked_at OR checked_at <= ?)
               AND (failures = 0 OR retry_scope <> ? OR tried_at + ? * failures * failures <= ?)
             ORDER BY tried_at, group_did LIMIT ?`,
          )
          .bind(hosts, now, now, force ? 1 : 0, cutoff, hosts, BACKOFF_MS, now, limit + 1)
          .all<{ group_did: string }>();
        const due = results.map((row) => row.group_did);
        return {
          excluded: [] as string[],
          picked: due.slice(0, limit),
          fresh: [] as string[],
          deferred: due.slice(limit),
          backedOff: [] as string[],
        };
      }
      // Per-host indexes may share one store. Do not ask a different host's
      // group, or turn a local refusal into a closure for the other index.
      const { results } = await db
        .prepare(
          `SELECT w.value AS group_did, h.origin, h.moved, d.public, d.checked_at, d.stale_at,
                  d.tried_at, d.failures, d.retry_scope
           FROM json_each(?) w LEFT JOIN groups_hosts h ON h.group_did = w.value
           LEFT JOIN groups_directory d ON d.group_did = w.value ORDER BY w.key`,
        )
        .bind(JSON.stringify([...new Set(input.groups)]))
        .all<{
          group_did: string;
          origin: string | null;
          moved: number | null;
          public: number | null;
          checked_at: number | string | null;
          stale_at: number | string | null;
          tried_at: number | string | null;
          failures: number | string | null;
          retry_scope: string | null;
        }>();
      const excluded: string[] = [];
      const wanted: string[] = [];
      const superseded: string[] = [];
      for (const row of results) {
        if (row.moved || (row.origin && !options.hosts.includes(row.origin))) excluded.push(row.group_did);
        else if (Number(row.stale_at) >= now || Number(row.tried_at) > now) superseded.push(row.group_did);
        else wanted.push(row.group_did);
      }
      const known = new Map(results.filter((row) => row.checked_at !== null).map((row) => [row.group_did, row]));
      const due = (group: string) => {
        const row = known.get(group);
        return !row || row.public === -1 || force || Number(row.stale_at) >= Number(row.checked_at) || Number(row.checked_at) <= cutoff;
      };
      const waiting = (group: string) => {
        const row = known.get(group);
        const failures = Number(row?.failures ?? 0);
        return row?.retry_scope === hosts && failures > 0 && Number(row.tried_at) + BACKOFF_MS * failures * failures > now;
      };
      const fresh = wanted.filter((group) => !due(group));
      const backedOff = wanted.filter((group) => due(group) && waiting(group));
      const queue = wanted
        .filter((group) => due(group) && !waiting(group))
        .sort(
          (a, b) =>
            Number(known.get(a)?.tried_at ?? -1) - Number(known.get(b)?.tried_at ?? -1),
        );
      return { excluded, picked: queue.slice(0, limit), fresh, deferred: [...queue.slice(limit), ...superseded], backedOff };
    },

    /** What a pass found, and the reads that failed, in one batch. A row is
     * replaced only by a read made no earlier than it, and never by one that
     * began before the application last wrote to the group's meta Space or
     * before the group was found closed. If the batch is refused (one bad
     * row refuses all of it) each statement is tried alone, and what could
     * not be stored is returned with why. */
    async save(
      entries: readonly Entry[],
      failed: readonly Attempt[] = [],
      now = Date.now(),
    ): Promise<Map<string, string>> {
      await prepared();
      const lost = new Map<string, string>();
      const work: Array<{ group: string; stored: boolean; make: () => ReturnType<typeof attempt> }> = [
        ...entries.map((entry) => ({ group: entry.group, stored: true, make: () => upsert(entry) })),
        ...failed.map((found) => ({ group: found.group, stored: false, make: () => attempt(found, now) })),
      ];
      const statements = (): Array<ReturnType<typeof attempt> | Error> =>
        work.map((item) => {
          try {
            return item.make();
          } catch (error) {
            return error instanceof Error ? error : new Error(String(error));
          }
        });
      const made = statements();
      if (!made.length) return lost;
      if (made.every((one): one is ReturnType<typeof attempt> => !(one instanceof Error))) {
        try {
          await db.batch(made);
          return lost;
        } catch {
          // Fall through: find the statement that spoiled it.
        }
      }
      for (const [index, item] of work.entries()) {
        const one = made[index]!;
        try {
          if (one instanceof Error) throw one;
          await one.run();
        } catch (error) {
          if (item.stored) lost.set(item.group, `not stored: ${failureOf(error)}`);
        }
      }
      return lost;
    },

    /** The group's public Space was found closed by the host: out now, and
     * its profile dropped. It makes a row, so that a read that began before
     * cannot list the group afterwards, but only for a group this index has
     * a host for: a read that names any other group makes none.
     * A first close or change is a fence, not a nomination (public = -1).
     * An explicit removal by the application also drops an existing nomination:
     * fence even the first read before a pin exists, and skip automatic
     * refresh until the app explicitly supplies this DID again. */
    async close(group: string, space: string, now: number, reason: "closed" | "removed" = "closed") {
      await prepared();
      const removed = reason === "removed";
      await db
        .prepare(
          `INSERT INTO groups_directory (group_did, space_uri, public, checked_at, tried_at, stale_at)
           SELECT ?, ?, -1, ?, ?, ?
           WHERE ? = 1 OR ? IN (${approved})
           ON CONFLICT (group_did) DO UPDATE SET public = MIN(groups_directory.public, ?), name = NULL, name_key = NULL,
             search_key = NULL, description = NULL, website = NULL, avatar = NULL,
             join_policy = NULL, checked_at = MAX(groups_directory.checked_at, excluded.checked_at),
             tried_at = MAX(groups_directory.tried_at, excluded.tried_at), failures = 0, retry_scope = NULL,
             stale_at = MAX(groups_directory.stale_at, excluded.stale_at)
           WHERE ? = 1 OR groups_directory.checked_at <= excluded.checked_at`,
        )
        .bind(group, space, now, now, removed ? now : 0, removed ? 1 : 0, group, hosts,
          removed ? -1 : 0, removed ? 1 : 0)
        .run();
    },

    /** The application wrote to the group's meta Space: what is kept of it
     * is not listed until it is read again, and no read that began before
     * now can say otherwise, also when none was kept yet. */
    async stale(group: string, space: string, now: number) {
      await prepared();
      await db
        .prepare(
          `INSERT INTO groups_directory (group_did, space_uri, public, checked_at, stale_at)
           VALUES (?, ?, -1, 0, ?)
           ON CONFLICT (group_did) DO UPDATE SET stale_at = excluded.stale_at
           WHERE groups_directory.stale_at < excluded.stale_at`,
        )
        .bind(group, space, now)
        .run();
    },
  };
}

export type GroupDirectory = ReturnType<typeof directory>;
export const refreshLimits = { default: DEFAULT_REFRESH, most: MOST_REFRESH };
