// The public directory of groups: what a group's meta Space says of it, kept
// for the groups whose meta Space an anonymous read could open, so an
// application can list and search them without opening each one.
//
// Only what anyone could read is kept, and only from a read that named
// nobody. A row is a derived cache of public records, in the private store
// beside the rest of Groups' tables; it is never written into the
// application's public index, and nothing here reads or keeps members.
import {
  metaOf,
  type BlobRef,
  type JoinPolicy,
} from "@atmo-dev/groups";
import { takenDown, type LabelRecord } from "./rules.js";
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
  /** Groups per page (default 20, at most 100). */
  limit?: number;
  /** From a previous page: its position, not a grant. */
  cursor?: string;
  /** The clock, for tests and replays (default now). */
  now?: number;
}

export interface PublicPage {
  /** By name, then DID. */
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
  /** The clock, for tests and replays (default now). */
  now?: number;
}

export interface PublicRefresh {
  /** Public, and now in the directory. */
  listed: string[];
  /** Not public (closed, concealed, taken down, a host this application does
   * not ask, or no profile), and now out of the directory. */
  closed: string[];
  /** Could not be told now: an outage, or a pass still running. Left as it was. */
  failed: string[];
  /** Left alone: current. */
  fresh: string[];
  /** Due, but over `limit`: ask again. */
  deferred: string[];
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

/** Public, or not: from the three records and the labels of one read of the
 * meta Space made without a person. A group is listed only if its stored
 * policy lets anyone read, it has a name, and nothing it published for the
 * directory (its profile, its config, or the group itself) is taken down by
 * its own labels in that Space. The members Space's labels are not public,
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
  const taken = takenDown(group, found.labels, [], now);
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
     stale_at BIGINT NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS groups_directory_by_name
     ON groups_directory (public, name_key, group_did)`,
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

function position(cursor: string): [string, string] {
  try {
    if (cursor.length > 1024) throw new TypeError();
    const value: unknown = JSON.parse(unbase64(cursor));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      typeof value[1] === "string" &&
      base64(JSON.stringify(value)) === cursor
    )
      return [value[0], value[1]];
  } catch {
    // Not one of ours.
  }
  throw new TypeError("invalid directory cursor");
}

/** The words of a query, each a lower-case fragment that must occur. */
export function words(query: string | undefined): string[] {
  const found = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (found.length > WORDS) throw new TypeError("too many words in the query");
  return found;
}

export function directory(
  db: GroupsDatabase,
  options: { hosts: readonly string[]; maxAgeMs: number },
) {
  /** The table exists: made on first use, once for this isolate, so an
   * application that never lists groups never pays for it. */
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
  const hosts = JSON.stringify([...options.hosts]);
  /** Profiles older than this are not listed. Re-reading starts at half. */
  const refreshAfter = Math.floor(options.maxAgeMs / 2);

  return {
    /** One query: only groups whose last public read is recent, that nothing
     * has marked stale since, that still sit at a host this application asks,
     * and whose meta Space the application has not written to since it was
     * last brought up to date. */
    async list(input: PublicQuery): Promise<PublicPage> {
      await prepared();
      const limit = input.limit ?? PAGE;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST) throw new TypeError("invalid limit");
      const now = input.now ?? Date.now();
      const after = input.cursor === undefined ? undefined : position(input.cursor);
      const terms = words(input.query);
      const { results } = await db
        .prepare(
          `SELECT d.group_did, d.space_uri, d.name, d.name_key, d.description, d.website, d.avatar,
                  d.join_policy, d.checked_at
           FROM groups_directory d
           WHERE d.public = 1 AND d.checked_at > ? AND d.stale_at < d.checked_at
             AND d.group_did IN (SELECT h.group_did FROM groups_hosts h
               WHERE h.moved = 0 AND h.origin IN (SELECT value FROM json_each(?)))
             AND NOT EXISTS (SELECT 1 FROM groups_spaces s WHERE s.space_uri = d.space_uri AND s.wrote_at > 0)
             ${terms.map(() => `AND d.search_key LIKE ? ESCAPE '\\'`).join(" ")}
             ${after ? "AND (d.name_key, d.group_did) > (?, ?)" : ""}
           ORDER BY d.name_key, d.group_did LIMIT ?`,
        )
        .bind(now - options.maxAgeMs, hosts, ...terms.map((word) => `%${escape(word)}%`), ...(after ?? []), limit + 1)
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
        }>();
      const page = results.slice(0, limit);
      const last = page.at(-1);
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
        ...(results.length > limit && last
          ? { cursor: base64(JSON.stringify([last.name_key, last.group_did])) }
          : {}),
      };
    },

    /** The groups to open now, one query: those with no row, those marked
     * stale since they were read, and those read longer ago than half the
     * time a profile is listed for, oldest first. */
    async pick(input: { groups?: readonly string[]; limit: number; force: boolean; now: number }) {
      await prepared();
      const { limit, force, now } = input;
      const cutoff = now - refreshAfter;
      if (!input.groups) {
        const { results } = await db
          .prepare(
            `SELECT group_did FROM groups_directory
             WHERE stale_at >= checked_at OR checked_at <= ?
             ORDER BY checked_at LIMIT ?`,
          )
          .bind(cutoff, limit + 1)
          .all<{ group_did: string }>();
        const due = results.map((row) => row.group_did);
        return { picked: due.slice(0, limit), fresh: [] as string[], deferred: due.slice(limit) };
      }
      const wanted = [...new Set(input.groups)];
      const { results } = await db
        .prepare(
          `SELECT group_did, checked_at, stale_at FROM groups_directory
           WHERE group_did IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(wanted))
        .all<{ group_did: string; checked_at: number | string; stale_at: number | string }>();
      const known = new Map(results.map((row) => [row.group_did, row]));
      const due = (group: string) => {
        const row = known.get(group);
        return !row || force || Number(row.stale_at) >= Number(row.checked_at) || Number(row.checked_at) <= cutoff;
      };
      const fresh = wanted.filter((group) => !due(group));
      const queue = wanted
        .filter(due)
        .sort(
          (a, b) =>
            Number(known.get(a)?.checked_at ?? -1) - Number(known.get(b)?.checked_at ?? -1),
        );
      return { picked: queue.slice(0, limit), fresh, deferred: queue.slice(limit) };
    },

    /** What a pass found, in one batch. A row is replaced only by a read made
     * no earlier than it, and never by one that began before the application
     * last wrote to the group's meta Space. */
    async save(entries: readonly Entry[]) {
      await prepared();
      if (!entries.length) return;
      await db.batch(
        entries.map((entry) => {
          const profile = entry.profile;
          const text = profile ? `${profile.name}\n${profile.description ?? ""}`.toLowerCase() : null;
          return db
            .prepare(
              `INSERT INTO groups_directory (group_did, space_uri, public, name, name_key, search_key,
                 description, website, avatar, join_policy, checked_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (group_did) DO UPDATE SET space_uri = excluded.space_uri,
                 public = excluded.public, name = excluded.name, name_key = excluded.name_key,
                 search_key = excluded.search_key, description = excluded.description,
                 website = excluded.website, avatar = excluded.avatar,
                 join_policy = excluded.join_policy, checked_at = excluded.checked_at
               WHERE groups_directory.checked_at <= excluded.checked_at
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
            );
        }),
      );
    },

    /** The group's public Space was found closed: out now, and its profile
     * dropped. Only a group already here: a read that names a group never
     * listed makes no row. */
    async close(group: string, now: number) {
      await prepared();
      await db
        .prepare(
          `UPDATE groups_directory SET public = 0, name = NULL, name_key = NULL, search_key = NULL,
             description = NULL, website = NULL, avatar = NULL, join_policy = NULL, checked_at = ?
           WHERE group_did = ? AND checked_at <= ?`,
        )
        .bind(now, group, now)
        .run();
    },

    /** The application wrote to the group's meta Space: what is kept of it
     * is not listed until it is read again. */
    async stale(group: string, now: number) {
      await prepared();
      await db
        .prepare(`UPDATE groups_directory SET stale_at = ? WHERE group_did = ? AND stale_at < ?`)
        .bind(now, group, now)
        .run();
    },

  };
}

export type GroupDirectory = ReturnType<typeof directory>;
export const refreshLimits = { default: DEFAULT_REFRESH, most: MOST_REFRESH };
