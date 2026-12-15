// Executable design probe, not a package API. The only two selections are the
// fixture's signed-in Posts tab and Public review (two independent releases).
import { createHash } from "node:crypto";
import {
  mayRead,
  membershipRkey,
  parsePublishedPolicy,
  parseRole,
  spaceRecordUri,
} from "../../src/client/index.js";
import { canRead, roleGrant, rulesOf, standingOf, takenDown } from "../../src/rules.js";
import { GROUP, HOST, MEMBERS, META, MEMBERSHIP, POLICY, ROLE, spaceOf } from "./runtime.js";

export const types = ["garden.atmo.posts", "tools.atmo.moderation.inbox"] as const;
export const POSTS = spaceOf(GROUP, types[0]);
export const INBOX = spaceOf(GROUP, types[1]);
export const collections = {
  gardenPost: "app.bsky.feed.post",
  like: "app.bsky.feed.like",
  report: "tools.atmo.moderation.report",
  appeal: "tools.atmo.moderation.appeal",
  event: "tools.atmo.moderation.event",
};
export const selection = {
  [types[0]]: ["gardenPost", "like"],
  [types[1]]: ["report", "appeal", "event"],
} as const;
export type Query = { sql: string; args: (string | number)[] };
export type Batch = (queries: Query[]) => Promise<unknown[][]>;
export interface Gate {
  human: string;
  // In production: app-owned, current session, scopes, registration, pending
  // invalidations, connection and quarantine. No trusted data from the request.
  current(): boolean;
  epoch: string;
  digest: string;
}
export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
interface Header {
  pos: number;
  generation: number;
  token: string;
  synced_at: number;
  checked_at: number;
  wrote_at: number;
  proven_at: number | null;
  epoch: number;
  accepted_epoch: number;
  evidence: string;
  refused_at: number | null;
  lease: string | null;
  expires_at: number;
  counter: number;
  ready: number;
  credential: number;
}
interface Row {
  uri: string;
  did: string;
  rkey: string;
  cid: string;
  record: string;
  time_us: number;
}
const value = (row: Row) => JSON.parse(row.record);
const scope = `(w.space_uri || char(0) || CAST(w.generation AS TEXT))`;
// Every row in a scope is the one current copy of its record. What is not
// yet whole is not a row property but a Space one: the header leaves out a
// Space with a writer part-way through a rewrite, and that is unavailable.
const whole = `NOT EXISTS (SELECT 1 FROM spaces_repo_state i WHERE i.space_uri=w.space_uri
  AND i.space_generation=w.generation AND i.incomplete=1)`;
const fields = "r.uri,r.did,r.rkey,r.cid,r.record,r.time_us";
function context(human: string, mod: boolean): Query[] {
  const target = mod ? INBOX : POSTS;
  // Explicitly keyed joins. The exact full record URI is the whole unique key.
  const exact = (short: "groupPolicy" | "groupMembership") => `SELECT ${fields}
    FROM spaces_watches w JOIN isolated_records_${short} r
    ON r.scope_key=${scope} AND r.uri=? AND r.did=w.authority_did
    WHERE w.space_uri=?`;
  return [
    {
      sql: `WITH wanted(pos,uri,kind) AS (VALUES (0,?,?), (1,?,?))
      SELECT x.pos,w.generation,c.token,s.synced_at,g.checked_at,g.wrote_at,
        p.proven_at,p.epoch,a.epoch accepted_epoch,a.evidence,f.refused_at,
        l.evidence lease,l.expires_at,coalesce(b.counter,0) counter,
        ${
          mod
            ? `d.expires_at credential,m.epoch activation,m.digest,
          (w.last_error IS NULL AND EXISTS (SELECT 1 FROM spaces_repo_state r WHERE r.space_uri=x.uri
           AND r.space_generation=w.generation AND r.repo_did=w.authority_did)
           AND NOT EXISTS (SELECT 1 FROM spaces_repo_failures e WHERE e.space_uri=x.uri
           AND e.space_generation=w.generation)) ready`
            : `NOT EXISTS (SELECT 1 FROM garden_group_fences WHERE group_did=w.authority_did) ready`
        }
      FROM wanted x JOIN spaces_watches w ON w.space_uri=x.uri AND w.space_type=x.kind
      JOIN groups_hosts h ON h.group_did=w.authority_did AND h.origin=? AND h.moved=0
      JOIN spaces_authority_sync s ON s.space_uri=x.uri AND s.space_generation=w.generation
      JOIN spaces_writer_clock c ON c.space_uri=x.uri AND c.generation=w.generation
      JOIN groups_proofs p ON p.group_did=h.group_did AND p.user_did=?
      LEFT JOIN groups_spaces g ON g.space_uri=x.uri
      LEFT JOIN groups_acceptances a ON a.space_uri=x.uri AND a.user_did=p.user_did
      LEFT JOIN groups_refusals f ON f.space_uri=x.uri AND f.user_did=p.user_did
      LEFT JOIN spaces_access_leases l ON l.space_uri=x.uri AND l.user_did=p.user_did AND l.space_generation=w.generation
      LEFT JOIN spaces_access_revocations b ON b.space_uri=x.uri AND b.user_did=p.user_did
      ${
        mod
          ? `LEFT JOIN spaces_credentials d ON d.space_uri=x.uri AND d.space_generation=w.generation
      LEFT JOIN mod_inbox_verified m ON m.space=x.uri AND m.generation=w.generation`
          : `LEFT JOIN groups_spaces meta ON meta.space_uri=?`
      }
      WHERE w.status IN ('active','idle') AND w.policy='authority' AND w.authority_did=? AND ${whole}
      ${mod ? "" : "AND (coalesce(meta.wrote_at,0)=0 OR meta.checked_at>meta.wrote_at)"} ORDER BY x.pos`,
      args: [MEMBERS, "org.atgrp.members", target, types[+mod], HOST, human, ...(mod ? [] : [META]), GROUP],
    },
    {
      sql: exact("groupMembership"),
      args: [spaceRecordUri(MEMBERS, GROUP, MEMBERSHIP, membershipRkey(human)), MEMBERS],
    },
    {
      sql: `${exact("groupPolicy")} UNION ALL ${exact("groupPolicy")}`,
      args: [MEMBERS, target].flatMap((space) => [spaceRecordUri(space, GROUP, POLICY, "self"), space]),
    },
    {
      sql: `SELECT ${fields} FROM spaces_watches w JOIN isolated_records_groupRole r
      ON r.scope_key=${scope} AND r.did=w.authority_did
      WHERE w.space_uri=? ORDER BY r.time_us DESC,r.uri LIMIT 201`,
      args: [MEMBERS],
    },
  ];
}
function requireRead(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable");
}
async function snapshot(read: Batch, gate: Gate, mod: boolean) {
  const human = gate.human;
  requireRead(human !== GROUP && gate.current());
  const [rows, members, published, roles] = (await read(context(human, mod))) as [
    Header[],
    Row[],
    Row[],
    Row[],
  ];
  const now = Date.now();
  const fresh = (at: number) => at > 0 && now - at < 300_000;
  requireRead(rows.length === 2 && members.length === 1 && published.length === 2 && roles.length <= 200);
  const policies = [MEMBERS, mod ? INBOX : POSTS].map((space) => {
    const policy = published.find((r) => r.uri === spaceRecordUri(space, GROUP, POLICY, "self"));
    requireRead(policy);
    return policy;
  });
  const standing = standingOf(
    value(members[0]),
    roles.map((r) => roleGrant(r.rkey, value(r))),
  );
  requireRead(standing.member && roles.every((r) => r.uri === spaceRecordUri(MEMBERS, GROUP, ROLE, r.rkey)));
  const personal = rows.map((r, i) => {
    requireRead(r.pos === i && r.token && r.generation > 0 && r.synced_at > 0 && policies[i].cid);
    const policy = value(policies[i]);
    const rules = rulesOf(policy);
    requireRead(rules);
    if (i === 1 && mod) {
      const verified = r as Header & { activation: string; digest: string };
      const parsed = parsePublishedPolicy(policy);
      requireRead(
        verified.activation === gate.epoch &&
          verified.digest === gate.digest &&
          r.ready &&
          fresh(r.synced_at) &&
          r.credential > now &&
          parsed &&
          !parsed.publicRead &&
          parsed.unlisted &&
          digest(parsed) === gate.digest &&
          policy.policy.publicRead === false &&
          policy.policy.grants.length === parsed.grants.length &&
          mayRead(parsed, standing.roles),
      );
      const definitions = roles.map((r) => parseRole(r.rkey, value(r)));
      for (const [j, grant] of parsed.grants.entries()) {
        const def = definitions.find((d) => d?.id === grant.role);
        requireRead(
          grant.role !== "member" &&
            def &&
            !def.bot &&
            !def.default &&
            grant.read &&
            policy.policy.grants[j].write === false &&
            JSON.stringify(policy.policy.grants[j].permissions ?? []) === JSON.stringify(grant.permissions),
        );
      }
      return [r.generation, policies[i].cid, verified.activation, verified.digest];
    }
    const wrote = r.wrote_at ?? 0;
    const at = r.checked_at > wrote && fresh(r.checked_at) ? r.checked_at : r.synced_at;
    const lease = r.expires_at > now ? r.lease : null;
    const allowed = canRead(rules, standing.roles);
    // Same exact combination as Groups.computed, even for an active lease.
    requireRead(
      r.refused_at === null &&
        r.accepted_epoch === r.epoch &&
        r.evidence === JSON.stringify([rows[0].generation, r.generation, standing.roles, policies[i].cid]) &&
        at > wrote &&
        (i !== 0 || fresh(at)) &&
        !(r.epoch > 0 && r.proven_at === null) &&
        (allowed ? r.proven_at !== null && now - r.proven_at < 604_800_000 : lease),
    );
    if (!mod) {
      requireRead(r.ready);
      if (i === 1) {
        const parsed = parsePublishedPolicy(policy);
        requireRead(parsed && mayRead(parsed, standing.roles));
      }
    }
    return [r.generation, r.epoch, r.evidence, lease, r.counter, allowed];
  });
  requireRead(human === gate.human && gate.current());
  return {
    standing,
    rows,
    access: JSON.stringify([human, personal]),
    clocks: JSON.stringify(rows.map((r) => r.token)),
  };
}

// Same order and lookahead as listRecords. Closed selections
// only. Overflow is unavailable, never a successful partial history or label set.
type Short = keyof typeof collections | "groupLabel";
function page(short: Short, key: string, limit: number, cursor?: Row): Query {
  const labels = short === "groupLabel";
  const from = `SELECT ${fields} FROM isolated_records_${short} r WHERE r.scope_key=? ${labels ? "AND r.did=?" : ""}`;
  const scope = [key, ...(labels ? [GROUP] : [])];
  if (!cursor)
    return { sql: `${from} ORDER BY r.time_us DESC,r.uri ASC LIMIT ?`, args: [...scope, limit + 1] };
  // An exact seek: the rest of the cursor's own timestamp by URI, then
  // everything older. Each half is one index range, so a page costs what it
  // returns however many records share a time. "Older or same time and a
  // later URI" in one predicate walks every record of that time instead.
  return {
    sql: `SELECT * FROM (${from} AND r.time_us=? AND r.uri>? ORDER BY r.uri ASC LIMIT ?)
      UNION ALL SELECT * FROM (${from} AND r.time_us<? ORDER BY r.time_us DESC,r.uri ASC LIMIT ?)
      ORDER BY time_us DESC,uri ASC LIMIT ?`,
    args: [...scope, cursor.time_us, cursor.uri, limit + 1, ...scope, cursor.time_us, limit + 1, limit + 1],
  };
}
async function lists(read: Batch, wanted: { short: Short; key: string }[], mode: "labels" | "mod" | "posts") {
  const limit = mode === "posts" ? 100 : 200;
  const result = wanted.map(() => [] as Row[]);
  let pending = wanted.map((_, i) => i);
  for (let wave = 1; pending.length; wave++) {
    requireRead(wave <= (mode === "labels" ? 50 : mode === "mod" ? 30 : 5));
    const pages = (await read(
      pending.map((i) => page(wanted[i].short, wanted[i].key, limit, result[i].at(-1))),
    )) as Row[][];
    requireRead(pages.length === pending.length);
    pending = pending.filter((i, j) => {
      const rows = result[i];
      rows.push(...pages[j].slice(0, limit));
      if (pages[j].length <= limit) return false;
      if (mode !== "posts") return true;
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(row.did, (counts.get(row.did) ?? 0) + 1);
      return wave < 5 && Math.max(...counts.values()) * 2 > rows.length;
    });
  }
  return result;
}
export async function release(batch: Batch, gate: Gate, mode: "view" | "mod" | "posts") {
  const start = Date.now();
  const mod = mode !== "posts";
  let budget = 100;
  const read: Batch = async (queries) => {
    budget -= queries.length;
    requireRead(budget >= 0 && Date.now() - start < 30_000);
    return batch(queries);
  };
  let access: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const open = await snapshot(read, gate, mod);
    access ??= open.access;
    requireRead(open.access === access);
    const key = (space: string, i: number) => `${space}\0${open.rows[i].generation}`;
    const target = mod ? INBOX : POSTS;
    const labels = mod
      ? null
      : await lists(
          read,
          [MEMBERS, POSTS].map((space, i) => ({ short: "groupLabel", key: key(space, i) })),
          "labels",
        );
    const decodeLabels = (rows: Row[]) => rows.map((row) => ({ did: row.did, value: value(row) }));
    const taken = labels && takenDown(GROUP, decodeLabels(labels[1]), decodeLabels(labels[0]));
    const pages =
      mode === "view"
        ? []
        : await lists(
            read,
            selection[types[+mod]].map((short) => ({ short, key: key(target, 1) })),
            mode,
          );
    const records = pages.map((rows, i) =>
      rows
        .filter((r) => !taken?.hides(r.uri, r.did, r.cid))
        .map((row) => {
          const collection = collections[selection[types[+mod]][i]];
          const record = value(row);
          requireRead(
            (!mod || row.did === GROUP) &&
              record.$type === collection &&
              row.uri === spaceRecordUri(target, row.did, collection, row.rkey),
          );
          return { uri: row.uri, cid: row.cid, did: row.did, value: record };
        }),
    );
    const close = await snapshot(read, gate, mod);
    requireRead(close.access === open.access && Date.now() - start < 30_000 && gate.current());
    if (close.clocks === open.clocks) return { records, standing: close.standing, retries: attempt };
    requireRead(attempt === 0);
  }
}
