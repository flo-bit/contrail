// One consistent read of an authority's own stored Spaces: the facts a
// decision about them rests on, and bounded reads of their records, as one
// transaction. Nothing here decides anything about a person. It answers the
// authority itself, under the checks every other read by the authority
// passes (`activeWatch` and `accessDecision` in worker.ts): a served watch,
// the type's veto on stored copies, the type's collections, and no rewrite
// under way.
import {
  getDialect,
  shortNameForNsid,
  type ContrailConfig,
  type Database,
  type Statement,
} from "@atmo-dev/contrail";
import { isolatedRecordsTableName, safeSuffix } from "./isolated-projection";
import type { SpaceTypeConfig } from "./sync";
import { formatSpaceRecordUri, parseSpaceUri } from "./uri";

export const SNAPSHOT_SPACES = 4;
export const SNAPSHOT_READS = 9;
export const SNAPSHOT_KEYS = 20;
export const SNAPSHOT_PAGE = 200;
export const SNAPSHOT_ALSO = 4;

export interface SnapshotCursor {
  timeUs: number;
  uri: string;
}

export interface SpaceSnapshotInput {
  /** Trusted authority-side reads. Null batches several authorities, each
   * reading only its own Spaces, subject to its own stored-copy veto. */
  authorityDid: string | null;
  /** Report this person's live grant and revocation count for each Space.
   * It decides nothing here. */
  userDid?: string;
  /** Up to four Spaces of that authority. */
  spaces: readonly string[];
  /** The authority's own records, by key. */
  records?: readonly { space: string; collection: string; rkeys: readonly string[]; writer?: string }[];
  /** Pages, newest first, each of at most 200 records. */
  lists?: readonly {
    space: string;
    collection: string;
    /** Only this writer's records. */
    did?: string;
    limit: number;
    /** Continue after the last record of the previous page. */
    after?: SnapshotCursor;
    /** Match up to 80 addresses, or values of an indexed field. */
    filterIn?: { field?: string; values: readonly string[] };
    /** Seek normalized instant keys only, no payload. */
    fromUs?: number;
  }[];
  /** The caller's own statements on the same database, read in the same
   * transaction. Their rows come back as they are. */
  also?: readonly Statement[];
}

/** What is known of one Space at the moment of the snapshot. */
export interface SpaceFacts {
  space: string;
  type: string;
  generation: number;
  status: "active" | "idle";
  /** `watch.policy`: how its access is decided. */
  policy: string | null;
  /** Rotated with every change to any writer's stored copy. Null when the
   * Space has no clock yet: never a value to compare. */
  clock: string | null;
  /** How many multi-transaction rewrites have started. */
  rebuilds: number;
  /** `getSpaceFreshness().authoritySyncedAt`, in milliseconds. */
  authoritySyncedAt: number | null;
  /** Expiry of the current sync credential, if one is unexpired. */
  credentialExpiresAt: number | null;
  /** The authority's own repo has a whole checkpoint here. */
  authorityWriter: boolean;
  /** Some writer's last sync failed, or the watch recorded an error. */
  failing: boolean;
  /** The named person's unexpired grant, and how often the application
   * revoked them. Absent without `userDid`. */
  lease: { evidence: string; expiresAt: number } | null;
  revocations: number;
}

export interface SnapshotRecord {
  uri: string;
  did: string;
  rkey: string;
  cid: string | null;
  value: unknown;
  timeUs: number;
}

export interface SpaceSnapshot {
  /** In input order. Null where the authority is not served the Space here:
   * not synced, paused, hidden, another authority's, turned down by its
   * type, or part-way through a rewrite. Nothing else of that Space is
   * returned. */
  spaces: (SpaceFacts | null)[];
  /** In input order, each in the order of its keys; null for a missing
   * record, and the whole entry null for a Space that is. */
  records: ((SnapshotRecord | null)[] | null)[];
  lists: ({ records: SnapshotRecord[]; after?: SnapshotCursor } | null)[];
  also: unknown[][];
}

export class SnapshotUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotUnsupportedError";
  }
}

/** Run read statements as one transaction and return each one's rows.
 *
 * D1 runs a batch as a transaction and returns rows. Any other database
 * must say it can (`readBatch`, which the SQLite adapter of
 * `@atmo-dev/contrail` 0.42 has): one read transaction on one connection.
 * Statements merely started together are not that, since another connection
 * can commit between two of them, so without it nothing is read. */
export async function readTogether(
  db: Database,
  statements: readonly Statement[],
): Promise<unknown[][]> {
  if (!statements.length) return [];
  let results: { results?: unknown }[];
  if (db.dialect === undefined) results = await db.batch([...statements]);
  else if (typeof db.readBatch === "function") results = await db.readBatch([...statements]);
  else throw new SnapshotUnsupportedError("no snapshot read on this database");
  if (
    Array.isArray(results) &&
    results.length === statements.length &&
    results.every((result) => Array.isArray(result?.results))
  )
    return results.map((result) => result.results as unknown[]);
  throw new SnapshotUnsupportedError("batch returned no rows");
}

const FIELDS = "r.uri, r.did, r.rkey, r.cid, r.record, r.time_us";
// The scope of the watch's current generation, derived in the statement
// itself, so the rows and the facts are of one generation by construction.
// Same bytes as `spaceProjectionKey`.
const SCOPE = "(w.space_uri || char(0) || CAST(w.generation AS TEXT))";

function record(row: Record<string, unknown>): SnapshotRecord {
  const value = row.record;
  return {
    uri: String(row.uri),
    did: String(row.did),
    rkey: String(row.rkey),
    cid: row.cid == null ? null : String(row.cid),
    value: typeof value === "string" ? JSON.parse(value) : value,
    timeUs: Number(row.time_us),
  };
}

import { AUTHORITY_TIME } from "./storage.js";

/** The statements of one snapshot and how to read their rows. Pure apart
 * from preparing statements. Throws `TypeError` for a request it cannot
 * take; the caller turns that into its own error. */
export function planSnapshot(
  db: Database,
  projection: ContrailConfig,
  spaceTypes: Record<string, SpaceTypeConfig>,
  input: SpaceSnapshotInput,
  now: number,
  orders: import("./isolated-projection").SpaceOrders = {},
) {
  const many = input.authorityDid === null;
  const spaces = [...input.spaces];
  const records = input.records ?? [];
  const lists = input.lists ?? [];
  const also = input.also ?? [];
  if (
    !spaces.length ||
    spaces.length > (many ? 100 : SNAPSHOT_SPACES) ||
    new Set(spaces).size !== spaces.length ||
    records.length > (many ? 170 : SNAPSHOT_READS) ||
    lists.length > (many ? 150 : SNAPSHOT_READS) ||
    also.length > SNAPSHOT_ALSO
  )
    throw new TypeError("snapshot out of bounds");
  const types = spaces.map((space) => {
    const parsed = parseSpaceUri(space);
    const type = spaceTypes[parsed.type];
    if ((!many && parsed.authorityDid !== input.authorityDid) || parsed.uri !== space)
      throw new TypeError("not a Space of this authority");
    if (!type?.storedInSnapshot)
      throw new SnapshotUnsupportedError("Space type has no snapshot rule");
    return { owner: parsed.authorityDid, name: parsed.type, type, rule: type.storedInSnapshot };
  });
  const table = (space: string, collection: string) => {
    const index = spaces.indexOf(space);
    const short = shortNameForNsid(projection, collection);
    if (index < 0 || !short || !types[index].type.collections.includes(collection))
      throw new TypeError("collection is not read from this Space");
    return isolatedRecordsTableName(short);
  };

  const statements: Statement[] = [];
  const person = input.userDid ?? "";
  statements.push(
    db
      .prepare(
        `SELECT w.space_uri, w.authority_did, w.space_type, w.generation, w.status,
           w.policy, w.rebuilds, w.last_error,
           EXISTS (SELECT 1 FROM spaces_repo_state i WHERE i.space_uri = w.space_uri
             AND i.space_generation = w.generation AND i.incomplete = 1) AS rebuilding,
           (SELECT c.token FROM spaces_writer_clock c
             WHERE c.space_uri = w.space_uri AND c.generation = w.generation) AS clock,
           ${AUTHORITY_TIME} AS synced_at,
           (SELECT d.expires_at FROM spaces_credentials d WHERE d.space_uri = w.space_uri
             AND d.space_generation = w.generation AND d.expires_at > ?) AS credential_expires_at,
           EXISTS (SELECT 1 FROM spaces_repo_state a WHERE a.space_uri = w.space_uri
             AND a.space_generation = w.generation AND a.repo_did = w.authority_did
             AND a.incomplete = 0) AS authority_writer,
           EXISTS (SELECT 1 FROM spaces_repo_failures f WHERE f.space_uri = w.space_uri
             AND f.space_generation = w.generation) AS failed_writers,
           (SELECT l.evidence FROM spaces_access_leases l WHERE l.user_did = ?
             AND l.space_uri = w.space_uri AND l.space_generation = w.generation
             AND l.expires_at > ?) AS lease_evidence,
           (SELECT l.expires_at FROM spaces_access_leases l WHERE l.user_did = ?
             AND l.space_uri = w.space_uri AND l.space_generation = w.generation
             AND l.expires_at > ?) AS lease_expires_at,
           (SELECT b.counter FROM spaces_access_revocations b
             WHERE b.user_did = ? AND b.space_uri = w.space_uri) AS revocations
         FROM spaces_watches w WHERE w.space_uri IN (${many ? "SELECT value FROM json_each(?)" : spaces.map(() => "?").join(", ")})`,
      )
      .bind(now, person, now, person, now, person, ...(many ? [JSON.stringify(spaces)] : spaces)),
  );
  // What `allowStored` answers, once per distinct rule.
  const rules = [...new Set(types.map(({ rule }) => rule))];
  const owners = [...new Set(types.map(t => t.owner))];
  for (const rule of rules) {
    if (!many) statements.push(rule.statement(input.authorityDid!, db));
    else if (rule.many) statements.push(rule.many(owners, db));
    else throw new SnapshotUnsupportedError("no set read for this authority rule");
  }

  // One indexed lookup per exact address, one statement per collection.
  const lookups = new Map<string, [string, string, string][]>();
  const requested = records.map(({ space, collection, rkeys, writer }) => {
    const name = table(space, collection);
    const did = writer ?? types[spaces.indexOf(space)].owner;
    if (writer && !many) throw new TypeError("writer lookup needs a set read");
    if (!rkeys.length || rkeys.length > SNAPSHOT_KEYS)
      throw new TypeError("snapshot out of bounds");
    const entries = lookups.get(name) ?? [];
    lookups.set(name, entries);
    return rkeys.map(rkey => {
      const uri = formatSpaceRecordUri({ spaceUri: space, writerDid: did, collection, rkey });
      entries.push([space, did, uri]);
      return uri;
    });
  });
  for (const [name, entries] of lookups) {
    statements.push(db.prepare(`SELECT ${FIELDS} FROM json_each(?) x
      CROSS JOIN spaces_watches w ON w.space_uri = json_extract(x.value,'$[0]')
      CROSS JOIN ${name} r ON r.scope_key = ${SCOPE}
        AND r.uri = json_extract(x.value,'$[2]') AND r.did = json_extract(x.value,'$[1]')`)
      .bind(JSON.stringify(entries)));
  }
  for (const { space, collection, did, limit, after, fromUs, filterIn } of lists) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SNAPSHOT_PAGE)
      throw new TypeError("snapshot out of bounds");
    const name = table(space, collection);
    const scope = [...(did ? [did] : []), space];
    let hint = "", match = "";
    if (filterIn !== undefined) {
      const { field, values } = filterIn;
      const config = projection.collections[shortNameForNsid(projection, collection)!];
      if (fromUs !== undefined || !Array.isArray(values) || !values.length || values.length > 80 ||
          values.some(value => typeof value !== "string" || value.length > 8192) ||
          (field !== undefined && (typeof field !== "string" || !/^[a-zA-Z0-9_.]+$/.test(field) ||
            !Object.hasOwn(config.queryable ?? {}, field)))) throw new TypeError("invalid snapshot filter");
      const expr = field ? getDialect(db).jsonExtract("r.record", field) : "r.uri";
      hint = ` INDEXED BY ${field ? `idx_${name}_${safeSuffix(field)}` : `idx_exact_${name}`}`;
      // The seek repeats this predicate twice. Bind the set once per arm, not once per value.
      match = ` AND ${expr} IN (SELECT value FROM json_each(?))`;
      scope.push(JSON.stringify(values));
    }
    const from = `SELECT ${FIELDS} FROM spaces_watches w JOIN ${name} r${hint}
      ON r.scope_key = ${SCOPE}${did ? " AND r.did = ?" : ""} WHERE w.space_uri = ?${match}`;
    // One more than asked: whether there is a next page, without a count.
    const most = limit + 1;
    if (fromUs !== undefined) {
      if (!orders[collection] || !Number.isSafeInteger(fromUs) || did ||
          (after && (!Number.isSafeInteger(after.timeUs) || typeof after.uri !== "string")))
        throw new TypeError("invalid instant seek");
      statements.push(db.prepare(`SELECT r.uri,r.did,r.rkey,r.cid,r.instant_us AS time_us
        FROM spaces_watches w CROSS JOIN ${table(space, collection)} r ON r.scope_key = ${SCOPE}
        WHERE w.space_uri = ? AND r.instant_us >= ?
          ${after ? "AND (r.instant_us,r.uri) > (?,?)" : ""}
        ORDER BY r.instant_us, r.uri LIMIT ?`)
        .bind(space, fromUs, ...(after ? [after.timeUs, after.uri] : []), most));
      continue;
    }
    if (!after) {
      statements.push(
        db.prepare(`${from} ORDER BY r.time_us DESC, r.uri ASC LIMIT ?`).bind(...scope, most),
      );
      continue;
    }
    if (!Number.isSafeInteger(after.timeUs) || typeof after.uri !== "string")
      throw new TypeError("invalid snapshot cursor");
    // An exact seek. The rest of the cursor's own time by address, then
    // everything older: each half is one range of the (scope, time, uri)
    // index, so a page reads what it returns however many records share a
    // time. One predicate for both walks every record of that time.
    statements.push(
      db
        .prepare(
          `SELECT * FROM (${from} AND r.time_us = ? AND r.uri > ? ORDER BY r.uri ASC LIMIT ?)
           UNION ALL
           SELECT * FROM (${from} AND r.time_us < ? ORDER BY r.time_us DESC, r.uri ASC LIMIT ?)
           ORDER BY time_us DESC, uri ASC LIMIT ?`,
        )
        .bind(...scope, after.timeUs, after.uri, most, ...scope, after.timeUs, most, most),
    );
  }
  statements.push(...also);

  return {
    statements,
    /** `readAt`: the time once the rows were in hand. A grant or credential
     * that ran out while they were read is not reported as live. */
    read(rows: unknown[][], readAt = now): SpaceSnapshot {
      let at = 0;
      const header = rows[at++] as Record<string, unknown>[];
      const verdicts = new Map(rules.map((rule) => [rule, rows[at++]]));
      const facts = spaces.map((space, index): SpaceFacts | null => {
        const row = header.find((candidate) => candidate.space_uri === space);
        const { name, rule, owner } = types[index];
        const answers = verdicts.get(rule) ?? [];
        if (
          !row ||
          row.authority_did !== owner ||
          row.space_type !== name ||
          (row.status !== "active" && row.status !== "idle") ||
          Number(row.rebuilding) === 1 ||
          row.rebuilding === true ||
          rule.allow(owner, space, many ? answers.filter(r => (r as { authority: string }).authority === owner) : answers) !== true
        )
          return null;
        const lease =
          typeof row.lease_evidence === "string" && Number(row.lease_expires_at) > readAt
            ? { evidence: row.lease_evidence, expiresAt: Number(row.lease_expires_at) }
            : null;
        return {
          space,
          type: name,
          generation: Number(row.generation),
          status: row.status,
          policy: row.policy == null ? null : String(row.policy),
          clock: typeof row.clock === "string" && row.clock ? row.clock : null,
          rebuilds: Number(row.rebuilds ?? 0),
          authoritySyncedAt: row.synced_at == null ? null : Number(row.synced_at),
          credentialExpiresAt:
            row.credential_expires_at != null && Number(row.credential_expires_at) > readAt
              ? Number(row.credential_expires_at)
              : null,
          authorityWriter: Number(row.authority_writer) === 1 || row.authority_writer === true,
          failing:
            row.last_error != null ||
            Number(row.failed_writers) === 1 ||
            row.failed_writers === true,
          lease,
          revocations: Number(row.revocations ?? 0),
        };
      });
      const served = (space: string) => facts[spaces.indexOf(space)] !== null;
      const exactRows = new Map<string, SnapshotRecord>();
      for (let i = 0; i < lookups.size; i++) {
        for (const row of rows[at++] as Record<string, unknown>[]) exactRows.set(String(row.uri), record(row));
      }
      const exact = records.map(({ space }, i) => served(space)
        ? requested[i].map(uri => exactRows.get(uri) ?? null) : null);
      const pages = lists.map(({ space, limit }) => {
        const found = (rows[at++] as Record<string, unknown>[]).map(record);
        if (!served(space)) return null;
        const page = found.slice(0, limit);
        const last = page.at(-1);
        return {
          records: page,
          ...(found.length > limit && last
            ? { after: { timeUs: last.timeUs, uri: last.uri } }
            : {}),
        };
      });
      return { spaces: facts, records: exact, lists: pages, also: rows.slice(at) };
    },
  };
}
