// The three things the groups index keeps of its own, beside what Spaces
// stores: who proved to a group's host that they may read its members Space,
// when each group Space was last visited and last checked with its host, and
// who a host refused for a Space the stored roster and policy let them read.

/** The part of Contrail's `Database` used here (D1, SQLite, Postgres). */
export interface GroupsDatabase {
  prepare(sql: string): GroupsStatement;
  batch(statements: GroupsStatement[]): Promise<unknown[]>;
}
interface GroupsStatement {
  bind(...values: unknown[]): GroupsStatement;
  run(): Promise<unknown>;
  all<T>(): Promise<{ results: T[] }>;
  first<T>(): Promise<T | null>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS groups_proofs (
     user_did TEXT NOT NULL,
     group_did TEXT NOT NULL,
     proven_at BIGINT NOT NULL,
     PRIMARY KEY (user_did, group_did)
   )`,
  `CREATE INDEX IF NOT EXISTS groups_proofs_by_group
     ON groups_proofs (group_did, proven_at)`,
  `CREATE TABLE IF NOT EXISTS groups_spaces (
     space_uri TEXT PRIMARY KEY,
     group_did TEXT NOT NULL,
     visited_at BIGINT NOT NULL,
     checked_at BIGINT NOT NULL DEFAULT 0,
     wrote_at BIGINT NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS groups_spaces_by_group
     ON groups_spaces (group_did)`,
  `CREATE TABLE IF NOT EXISTS groups_refusals (
     space_uri TEXT NOT NULL,
     user_did TEXT NOT NULL,
     refused_at BIGINT NOT NULL,
     PRIMARY KEY (space_uri, user_did)
   )`,
];

/** Columns added since the tables were first made; an error means it is
 * already there. */
const ADDED = [
  `ALTER TABLE groups_spaces ADD COLUMN wrote_at BIGINT NOT NULL DEFAULT 0`,
];

const ready = new WeakMap<object, Promise<void>>();

export interface SpaceRow {
  /** When someone last opened it here. */
  visitedAt: number;
  /** A copy of when Spaces last knew the group's own repo in it read to the
   * end, taken after an exchange with its host that brought it there. */
  checkedAt: number;
  /** When the application last wrote to it through here: nothing read
   * before then is current. */
  wroteAt: number;
}

export interface GroupsStore {
  /** When this person last proved they may read the group's members Space. */
  proof(userDid: string, group: string): Promise<number | null>;
  prove(userDid: string, group: string, now: number): Promise<void>;
  unprove(userDid: string, group: string): Promise<void>;
  /** Groups a person proved themselves in since `since`, newest first. */
  provenGroups(userDid: string, since: number): Promise<string[]>;
  /** People who proved themselves in a group since `since`, newest first. */
  provenPeople(group: string, since: number, limit: number): Promise<string[]>;
  space(spaceUri: string): Promise<SpaceRow | null>;
  visit(spaces: readonly string[], group: string, now: number): Promise<void>;
  /** Only for a Space already visited: this never adds one. */
  checked(spaceUri: string, now: number): Promise<void>;
  /** Likewise only for a Space already visited. */
  wrote(spaceUri: string, now: number): Promise<void>;
  spacesOf(group: string): Promise<string[]>;
  forgetSpace(spaceUri: string): Promise<void>;
  /** The host said no to this account for this Space. */
  refuse(userDid: string, spaceUri: string, now: number): Promise<void>;
  /** The host said yes again. */
  accept(userDid: string, spaceUri: string): Promise<void>;
  refused(userDid: string, spaceUri: string): Promise<boolean>;
  /** Forget what a person was refused in a group's Spaces. */
  forgetRefusals(userDid: string, group: string): Promise<void>;
  /** Everyone refused for a Space, with when. */
  refusals(spaceUri: string): Promise<Map<string, number>>;
}

export function groupsStore(db: GroupsDatabase): GroupsStore {
  let init = ready.get(db);
  if (!init) {
    init = (async () => {
      for (const sql of SCHEMA) await db.prepare(sql).run();
      for (const sql of ADDED) await db.prepare(sql).run().catch(() => {});
    })();
    ready.set(db, init);
    init.catch(() => ready.delete(db));
  }
  const run = async <T>(work: () => Promise<T>) => {
    await init;
    return work();
  };
  return {
    proof: (userDid, group) =>
      run(async () => {
        const row = await db
          .prepare(
            `SELECT proven_at FROM groups_proofs WHERE user_did = ? AND group_did = ?`,
          )
          .bind(userDid, group)
          .first<{ proven_at: number | string }>();
        return row ? Number(row.proven_at) : null;
      }),
    prove: (userDid, group, now) =>
      run(async () => {
        await db
          .prepare(
            `INSERT INTO groups_proofs (user_did, group_did, proven_at) VALUES (?, ?, ?)
             ON CONFLICT (user_did, group_did) DO UPDATE SET proven_at = excluded.proven_at`,
          )
          .bind(userDid, group, now)
          .run();
      }),
    unprove: (userDid, group) =>
      run(async () => {
        await db
          .prepare(
            `DELETE FROM groups_proofs WHERE user_did = ? AND group_did = ?`,
          )
          .bind(userDid, group)
          .run();
      }),
    provenGroups: (userDid, since) =>
      run(async () => {
        const { results } = await db
          .prepare(
            `SELECT group_did FROM groups_proofs
             WHERE user_did = ? AND proven_at > ? ORDER BY proven_at DESC`,
          )
          .bind(userDid, since)
          .all<{ group_did: string }>();
        return results.map((row) => row.group_did);
      }),
    provenPeople: (group, since, limit) =>
      run(async () => {
        const { results } = await db
          .prepare(
            `SELECT user_did FROM groups_proofs
             WHERE group_did = ? AND proven_at > ? ORDER BY proven_at DESC LIMIT ?`,
          )
          .bind(group, since, limit)
          .all<{ user_did: string }>();
        return results.map((row) => row.user_did);
      }),
    space: (spaceUri) =>
      run(async () => {
        const row = await db
          .prepare(
            `SELECT visited_at, checked_at, wrote_at FROM groups_spaces WHERE space_uri = ?`,
          )
          .bind(spaceUri)
          .first<Record<"visited_at" | "checked_at" | "wrote_at", number | string>>();
        return row
          ? {
              visitedAt: Number(row.visited_at),
              checkedAt: Number(row.checked_at),
              wroteAt: Number(row.wrote_at),
            }
          : null;
      }),
    visit: (spaces, group, now) =>
      run(async () => {
        await db.batch(
          spaces.map((spaceUri) =>
            db
              .prepare(
                `INSERT INTO groups_spaces (space_uri, group_did, visited_at) VALUES (?, ?, ?)
                 ON CONFLICT (space_uri) DO UPDATE SET visited_at = excluded.visited_at`,
              )
              .bind(spaceUri, group, now),
          ),
        );
      }),
    checked: (spaceUri, now) =>
      run(async () => {
        await db
          .prepare(`UPDATE groups_spaces SET checked_at = ? WHERE space_uri = ?`)
          .bind(now, spaceUri)
          .run();
      }),
    wrote: (spaceUri, now) =>
      run(async () => {
        await db
          .prepare(`UPDATE groups_spaces SET wrote_at = ? WHERE space_uri = ?`)
          .bind(now, spaceUri)
          .run();
      }),
    spacesOf: (group) =>
      run(async () => {
        const { results } = await db
          .prepare(`SELECT space_uri FROM groups_spaces WHERE group_did = ?`)
          .bind(group)
          .all<{ space_uri: string }>();
        return results.map((row) => row.space_uri);
      }),
    forgetSpace: (spaceUri) =>
      run(async () => {
        await db.batch(
          ["groups_spaces", "groups_refusals"].map((table) =>
            db.prepare(`DELETE FROM ${table} WHERE space_uri = ?`).bind(spaceUri),
          ),
        );
      }),
    refuse: (userDid, spaceUri, now) =>
      run(async () => {
        await db
          .prepare(
            `INSERT INTO groups_refusals (space_uri, user_did, refused_at) VALUES (?, ?, ?)
             ON CONFLICT (space_uri, user_did) DO UPDATE SET refused_at = excluded.refused_at`,
          )
          .bind(spaceUri, userDid, now)
          .run();
      }),
    accept: (userDid, spaceUri) =>
      run(async () => {
        await db
          .prepare(
            `DELETE FROM groups_refusals WHERE space_uri = ? AND user_did = ?`,
          )
          .bind(spaceUri, userDid)
          .run();
      }),
    forgetRefusals: (userDid, group) =>
      run(async () => {
        const prefix = `at:space/${group}/`;
        await db
          .prepare(
            `DELETE FROM groups_refusals
             WHERE user_did = ? AND substr(space_uri, 1, ?) = ?`,
          )
          .bind(userDid, prefix.length, prefix)
          .run();
      }),
    refused: (userDid, spaceUri) =>
      run(async () =>
        Boolean(
          await db
            .prepare(
              `SELECT 1 AS found FROM groups_refusals WHERE space_uri = ? AND user_did = ?`,
            )
            .bind(spaceUri, userDid)
            .first<{ found: number }>(),
        ),
      ),
    refusals: (spaceUri) =>
      run(async () => {
        const { results } = await db
          .prepare(
            `SELECT user_did, refused_at FROM groups_refusals WHERE space_uri = ?`,
          )
          .bind(spaceUri)
          .all<{ user_did: string; refused_at: number | string }>();
        return new Map(
          results.map((row) => [row.user_did, Number(row.refused_at)]),
        );
      }),
  };
}
