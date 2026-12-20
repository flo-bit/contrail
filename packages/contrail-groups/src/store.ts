// Private group evidence. Keep revocation epochs even after dropping proofs.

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
     proven_at BIGINT,
     epoch BIGINT NOT NULL DEFAULT 0,
     PRIMARY KEY (user_did, group_did)
   )`,
  `CREATE TABLE IF NOT EXISTS groups_hosts (
     group_did TEXT PRIMARY KEY, origin TEXT NOT NULL, moved INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS groups_acceptances (
     user_did TEXT NOT NULL, space_uri TEXT NOT NULL, epoch BIGINT NOT NULL,
     evidence TEXT NOT NULL, PRIMARY KEY (user_did, space_uri)
   )`,
  `CREATE TABLE IF NOT EXISTS groups_spaces (
     space_uri TEXT PRIMARY KEY,
     group_did TEXT NOT NULL,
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

const ready = new WeakMap<object, Promise<void>>();

export interface SpaceRow {
  /** When the application last wrote to it through here: nothing read
   * before then is current. */
  wroteAt: number;
}

/** What is kept here about one person and one Space of a group. */
export interface PersonRow {
  /** The host said no to them for this Space. */
  refused: boolean;
  epoch: number;
  /** When they last proved they may read the group's members Space. */
  provenAt: number | null;
  /** The host's last acceptance of them for this Space. */
  accepted: { epoch: number; evidence: string } | null;
}

export interface GroupsStore {
  /** The tables exist: resolves once this isolate has made sure of it. */
  ready(): Promise<void>;
  /** When this person last proved they may read the group's members Space. */
  proof(userDid: string, group: string): Promise<number | null>;
  epoch(userDid: string, group: string): Promise<number>;
  /** Refusal, epoch, proof and acceptance as of one moment: one statement. */
  person(userDid: string, group: string, spaceUri: string): Promise<PersonRow>;
  prove(userDid: string, group: string, now: number, epoch: number): Promise<void>;
  pin(group: string, origin: string, approved: boolean): Promise<boolean>;
  origin(group: string): Promise<string | null>;
  /** The group's pinned origin with one Space's row, in one statement: what
   * a read of the stored copy without a person is decided on. */
  pinned(group: string, spaceUri: string): Promise<{ origin: string | null; space: SpaceRow | null }>;
  remember(userDid: string, space: string, epoch: number, evidence: string): Promise<void>;
  unprove(userDid: string, group: string): Promise<void>;
  /** Groups a person proved themselves in since `since`, newest first. */
  provenGroups(userDid: string, since: number): Promise<string[]>;
  space(spaceUri: string): Promise<SpaceRow | null>;
  /** The rows of several Spaces in one statement; none for one not registered. */
  rows(spaces: readonly string[]): Promise<Map<string, SpaceRow>>;
  register(space: string, group: string): Promise<void>;
  /** What the host's yes leaves for one Space, as one transaction: their proof of the group
   * (for the members Space), the acceptance, the refusals it supersedes, and the Space's row
   * (when it has none). The same four writes as `prove`, `remember`, `accept` and `register`. */
  grant(input: {
    userDid: string;
    group: string;
    space: string;
    epoch: number;
    evidence: string;
    since: number;
    /** When the person proved the group, if this Space is its members Space. */
    proven?: number;
    register?: boolean;
  }): Promise<void>;
  /** Clear only writes strictly before the verified pass began. */
  settled(spaceUri: string, at: number): Promise<void>;
  wrote(spaceUri: string, group: string, now: number): Promise<void>;
  spacesOf(group: string): Promise<string[]>;
  forgetSpace(spaceUri: string): Promise<void>;
  /** The host said no to this account for this Space. */
  refuse(userDid: string, spaceUri: string, now: number): Promise<void>;
  /** The host said yes again. */
  accept(userDid: string, spaceUri: string, since: number): Promise<void>;
  /** Forget what a person was refused in a group's Spaces. */
  forgetRefusals(userDid: string, group: string): Promise<void>;
}

function schema(db: GroupsDatabase): Promise<void> {
  let init = ready.get(db);
  if (!init) {
    init = (async () => {
      // One call for a new isolate. A batch that fails is run again one
      // statement at a time, so the statement that failed is the error.
      try {
        await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
      } catch {
        for (const sql of SCHEMA) await db.prepare(sql).run();
      }
    })();
    ready.set(db, init);
    init.catch(() => ready.delete(db));
  }
  return init;
}

export function groupsStore(db: GroupsDatabase, beforeCreate?: () => Promise<void> | undefined): GroupsStore {
  // The DDL is shared by database, not the validation of a particular Spaces layout.
  let pending: Promise<void> | undefined;
  const ensure = () => {
    if (!pending) {
      pending = (async () => {
        await beforeCreate?.();
        await schema(db);
      })();
      pending.catch(() => { pending = undefined; });
    }
    return pending;
  };
  ensure();
  const run = async <T>(work: () => Promise<T>) => {
    await ensure();
    return work();
  };
  const spaceRow = (
    row: Record<"wrote_at", number | string>,
  ): SpaceRow => ({
    wroteAt: Number(row.wrote_at),
  });
  const rememberStatement = (userDid: string, space: string, epoch: number, evidence: string) =>
    db.prepare(`INSERT INTO groups_acceptances (user_did, space_uri, epoch, evidence) VALUES (?, ?, ?, ?)
        ON CONFLICT(user_did, space_uri) DO UPDATE SET epoch = excluded.epoch, evidence = excluded.evidence
        WHERE groups_acceptances.epoch < excluded.epoch OR
          (groups_acceptances.epoch = excluded.epoch AND groups_acceptances.evidence <> excluded.evidence)`).bind(userDid, space, epoch, evidence);
  const proveStatement = (userDid: string, group: string, now: number, epoch: number) =>
    db
      .prepare(
        `INSERT INTO groups_proofs (user_did, group_did, proven_at) VALUES (?, ?, ?)
             ON CONFLICT (user_did, group_did) DO UPDATE SET proven_at = excluded.proven_at
             WHERE groups_proofs.epoch = ?`,
      )
      .bind(userDid, group, now, epoch);
  const acceptStatement = (userDid: string, spaceUri: string, since: number) =>
    db
      .prepare(`DELETE FROM groups_refusals WHERE space_uri = ? AND user_did = ? AND refused_at < ?`)
      .bind(spaceUri, userDid, since);
  const registerStatement = (space: string, group: string) =>
    db.prepare(`INSERT INTO groups_spaces (space_uri, group_did) VALUES (?, ?)
        ON CONFLICT(space_uri) DO NOTHING`).bind(space, group);
  return {
    ready: () => run(async () => {}),
    grant: ({ userDid, group, space, epoch, evidence, since, proven, register }) =>
      run(async () => {
        await db.batch([
          ...(proven === undefined ? [] : [proveStatement(userDid, group, proven, epoch)]),
          rememberStatement(userDid, space, epoch, evidence),
          acceptStatement(userDid, space, since),
          ...(register ? [registerStatement(space, group)] : []),
        ]);
      }),
    person: (userDid, group, spaceUri) =>
      run(async () => {
        const row = await db
          .prepare(
            `SELECT
               (SELECT 1 FROM groups_refusals WHERE space_uri = ? AND user_did = ?) AS refused,
               (SELECT epoch FROM groups_proofs WHERE user_did = ? AND group_did = ?) AS epoch,
               (SELECT proven_at FROM groups_proofs WHERE user_did = ? AND group_did = ?) AS proven_at,
               (SELECT epoch FROM groups_acceptances WHERE user_did = ? AND space_uri = ?) AS accepted_epoch,
               (SELECT evidence FROM groups_acceptances WHERE user_did = ? AND space_uri = ?) AS accepted_evidence`,
          )
          .bind(spaceUri, userDid, userDid, group, userDid, group, userDid, spaceUri, userDid, spaceUri)
          .first<{
            refused: number | null;
            epoch: number | string | null;
            proven_at: number | string | null;
            accepted_epoch: number | string | null;
            accepted_evidence: string | null;
          }>();
        return {
          refused: row?.refused != null,
          epoch: Number(row?.epoch ?? 0),
          provenAt: row?.proven_at != null ? Number(row.proven_at) : null,
          accepted:
            row?.accepted_epoch != null && typeof row.accepted_evidence === "string"
              ? { epoch: Number(row.accepted_epoch), evidence: row.accepted_evidence }
              : null,
        };
      }),
    proof: (userDid, group) =>
      run(async () => {
        const row = await db
          .prepare(
            `SELECT proven_at FROM groups_proofs WHERE user_did = ? AND group_did = ?`,
          )
          .bind(userDid, group)
          .first<{ proven_at: number | string }>();
        return row?.proven_at != null ? Number(row.proven_at) : null;
      }),
    pin: (group, origin, approved) => run(async () => {
      if (approved && (await groupsStore(db).origin(group)) === origin) return true;
      if (approved) await db.prepare(`INSERT INTO groups_hosts (group_did, origin) VALUES (?, ?)
        ON CONFLICT(group_did) DO UPDATE SET moved = 1 WHERE groups_hosts.origin <> excluded.origin`)
        .bind(group, origin).run();
      else await db.prepare(`UPDATE groups_hosts SET moved = 1 WHERE group_did = ? AND origin <> ?`)
        .bind(group, origin).run();
      return approved && (await groupsStore(db).origin(group)) === origin;
    }),
    pinned: (group, spaceUri) =>
      run(async () => {
        const row = await db
          .prepare(
            `SELECT
               (SELECT origin FROM groups_hosts WHERE group_did = ? AND moved = 0) AS origin,
               (SELECT wrote_at FROM groups_spaces WHERE space_uri = ?) AS wrote_at`,
          )
          .bind(group, spaceUri)
          .first<
            { origin: string | null } &
              Record<"wrote_at", number | string | null>
          >();
        return {
          origin: row?.origin ?? null,
          space: row?.wrote_at != null ? { wroteAt: Number(row.wrote_at) } : null,
        };
      }),
    origin: group => run(async () => (await db.prepare(
      `SELECT origin FROM groups_hosts WHERE group_did = ? AND moved = 0`,
    ).bind(group).first<{origin: string}>())?.origin ?? null),
    epoch: (userDid, group) => run(async () => Number((await db.prepare(
      `SELECT epoch FROM groups_proofs WHERE user_did = ? AND group_did = ?`,
    ).bind(userDid, group).first<{epoch: number}>())?.epoch ?? 0)),
    remember: (userDid, space, epoch, evidence) => run(async () => {
      await rememberStatement(userDid, space, epoch, evidence).run();
    }),
    prove: (userDid, group, now, epoch) =>
      run(async () => {
        await proveStatement(userDid, group, now, epoch).run();
      }),
    unprove: (userDid, group) =>
      run(async () => {
        await db
          .prepare(
            `INSERT INTO groups_proofs (user_did, group_did, epoch) VALUES (?, ?, 1)
             ON CONFLICT (user_did, group_did) DO UPDATE SET proven_at = NULL, epoch = groups_proofs.epoch + 1`,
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
    space: (spaceUri) =>
      run(async () => {
        const row = await db
          .prepare(
            `SELECT wrote_at FROM groups_spaces WHERE space_uri = ?`,
          )
          .bind(spaceUri)
          .first<Record<"wrote_at", number | string>>();
        return row ? spaceRow(row) : null;
      }),
    rows: (spaces) =>
      run(async () => {
        const { results } = await db
          .prepare(
            `SELECT space_uri, wrote_at FROM groups_spaces
             WHERE space_uri IN (${spaces.map(() => "?").join(", ")})`,
          )
          .bind(...spaces)
          .all<
            { space_uri: string } &
              Record<"wrote_at", number | string>
          >();
        return new Map(results.map((row) => [row.space_uri, spaceRow(row)]));
      }),
    register: (space, group) => run(async () => {
      await registerStatement(space, group).run();
    }),
    settled: (spaceUri, now) =>
      run(async () => {
        await db
          .prepare(
            `UPDATE groups_spaces SET wrote_at = 0 WHERE space_uri = ? AND wrote_at > 0 AND wrote_at < ?`,
          )
          .bind(spaceUri, now)
          .run();
      }),
    wrote: (spaceUri, group, now) =>
      run(async () => {
        await db
          .prepare(`INSERT INTO groups_spaces (space_uri, group_did, wrote_at) VALUES (?, ?, ?)
             ON CONFLICT(space_uri) DO UPDATE SET wrote_at = excluded.wrote_at WHERE groups_spaces.wrote_at < excluded.wrote_at`)
          .bind(spaceUri, group, now)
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
          ["groups_spaces", "groups_refusals", "groups_acceptances"].map((table) =>
            db.prepare(`DELETE FROM ${table} WHERE space_uri = ?`).bind(spaceUri),
          ),
        );
      }),
    refuse: (userDid, spaceUri, now) =>
      run(async () => {
        await db
          .prepare(
            `INSERT INTO groups_refusals (space_uri, user_did, refused_at) VALUES (?, ?, ?)
             ON CONFLICT (space_uri, user_did) DO UPDATE SET refused_at = excluded.refused_at
             WHERE groups_refusals.refused_at < excluded.refused_at`,
          )
          .bind(spaceUri, userDid, now)
          .run();
      }),
    accept: (userDid, spaceUri, since) =>
      run(async () => {
        await acceptStatement(userDid, spaceUri, since).run();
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
  };
}
