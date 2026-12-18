import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePublishedPolicy } from "@atmo-dev/groups";
import { ALICE, BOB, GROUP, MEMBERS, POLICY, world } from "./runtime.js";
import { collections, digest, INBOX, POSTS, selection, types, type Batch, type Gate } from "./warm-plan.js";

// A second connection is intentional. The core SQLite adapter runs batch()
// with statement.run(), which does not return SELECT rows. Model D1 read
// batches explicitly and allow a concurrent WAL writer between statements.
export function sqlite(db: DatabaseSync, afterFirst?: () => void): Batch {
  return async (queries) => {
    db.exec("BEGIN");
    try {
      const rows = queries.map(({ sql, args }, i) => {
        const result = db.prepare(sql).all(...args);
        if (i === 0) afterFirst?.();
        return result;
      });
      db.exec("COMMIT");
      return rows;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
}

export async function setup(options: Parameters<typeof world>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "contrail-plan-"));
  const path = join(dir, "test.sqlite");
  const w = await world(
    options,
    {
      path,
      collections,
      types: Object.fromEntries(
        types.map((type) => [type, selection[type].map((short) => collections[short])]),
      ),
    },
  );
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE mod_inbox_verified(space TEXT PRIMARY KEY,epoch TEXT,digest TEXT,generation INTEGER);
    CREATE TABLE garden_group_fences(group_did TEXT,operation TEXT,started INTEGER,PRIMARY KEY(group_did,operation))`);
  const policy = {
    policy: {
      $type: "org.atgrp.policy",
      publicRead: false,
      unlisted: true,
      grants: [{ role: "admin", read: true, write: false }],
    },
  };
  const gate: Gate = {
    human: ALICE,
    epoch: "activation",
    digest: digest(parsePublishedPolicy(policy)),
    current: () => true,
  };
  await w.put(INBOX, GROUP, POLICY, "self", policy);
  await w.synced(INBOX);
  await w.publish(POSTS, ["member"]);
  await w.visit(ALICE, MEMBERS);
  await w.visit(ALICE, POSTS);
  w.host.readers.set(INBOX, ["admin"]);
  await w.visit(ALICE, INBOX);
  const createdAt = new Date().toISOString();
  const post = { text: "a post", createdAt };
  const cid = await w.put(POSTS, BOB, collections.gardenPost, "one", post);
  const subject = { uri: `${POSTS}/${BOB}/${collections.gardenPost}/one`, cid };
  await w.put(POSTS, ALICE, collections.like, "two", { subject, createdAt });
  await w.put(POSTS, ALICE, collections.gardenPost, "three", {
    ...post,
    text: "reply",
    reply: { root: subject, parent: subject },
  });
  await w.put(INBOX, GROUP, collections.report, "r1", {
    actor: BOB,
    subject: ALICE,
    createdAt,
    id: 1,
    reasonType: "com.atproto.moderation.defs#reasonSpam",
  });
  await w.put(INBOX, GROUP, collections.event, "e1", {
    actor: ALICE,
    subject: ALICE,
    createdAt,
    kind: "note",
    text: "review",
    seen: [],
  });
  db.prepare("INSERT INTO mod_inbox_verified VALUES (?,?,?,1)").run(INBOX, gate.epoch, gate.digest);
  db.prepare("INSERT INTO spaces_credentials VALUES (?,1,?,?,?,?)").run(
    INBOX,
    GROUP,
    "unused",
    Date.now() + 600000,
    Date.now(),
  );
  w.calls.length = 0;
  const read = sqlite(db);
  return {
    w,
    db,
    read,
    gate,
    path,
    subject,
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type Fixture = Awaited<ReturnType<typeof setup>>;

// One timestamp is intentional. A recovery can give many records identical
// times, so a page test needs the URI tiebreaker, not just descending time.
export const history = `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
  INSERT INTO isolated_records_report(scope_key,uri,did,rkey,cid,record,time_us,indexed_at)
  SELECT scope_key,uri||i,did,rkey||i,cid,record,time_us,indexed_at
  FROM isolated_records_report CROSS JOIN n WHERE scope_key=? AND rkey='r1'`;

export const grow = `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
  INSERT INTO isolated_records_groupMembership
  (scope_key,uri,did,rkey,cid,record,time_us,indexed_at)
  SELECT scope_key,substr(uri,1,length(uri)-length(rkey))||'did:example:'||i,
     did,'did:example:'||i,'cid-'||i,record,time_us+i,indexed_at
  FROM isolated_records_groupMembership CROSS JOIN n WHERE rkey=? AND scope_key=?`;

// Only copy the disposable fixture, never a developer database. Keep binary
// scope keys intact: node:sqlite string output truncates at embedded NUL.
export async function copy(f: { db: DatabaseSync }, db: D1Database) {
  const schema = f.db
    .prepare(
      `SELECT name,type,sql FROM sqlite_schema WHERE sql IS NOT NULL
    AND type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%fts%'
    ORDER BY type DESC`,
    )
    .all();
  for (const { sql } of schema) await db.prepare(String(sql)).run();
  for (const { name, type } of schema) {
    if (type !== "table" || name === "isolated_record_versions") continue;
    const table = String(name);
    const columns = f.db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => String(row.name));
    const fields = columns.map((c) => (c === "scope_key" ? "CAST(scope_key AS BLOB) AS scope_key" : c));
    const rows = f.db.prepare(`SELECT ${fields} FROM ${table}`).all();
    for (const row of rows) {
      const args = columns.map((c) =>
        c === "scope_key" ? Buffer.from(row[c] as Uint8Array).toString() : row[c],
      );
      await db
        .prepare(`INSERT INTO ${table} VALUES (${columns.map(() => "?")})`)
        .bind(...args)
        .run();
    }
  }
}
