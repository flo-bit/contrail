import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parsePublishedPolicy } from "../src/client/index.js";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { ALICE, BOB, ERIN, GROUP, LABEL, MEMBERS, META, MINUTE, ROLE } from "./support/runtime.js";
import { setup, sqlite, grow, history, type Fixture } from "./support/warm-fixture.js";
import { release, INBOX, POSTS, collections, selection, types, type Batch } from "./support/warm-plan.js";

let f: Fixture;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
  f = await setup();
});
afterEach(() => {
  f?.close();
  vi.useRealTimers();
});

it("matches real Groups standing and Spaces collection pages at both scales", async () => {
  for (const n of [10, 10000]) {
    f.db.prepare("DELETE FROM isolated_records_groupMembership WHERE rkey LIKE ?").run("did:example:%");
    f.db.prepare(grow).run(n - 3, ALICE, `${MEMBERS}\x001`);
    expect(f.db.prepare("SELECT count(*) n FROM isolated_records_groupMembership").get()?.n).toBe(n);
    const standing = await f.w.groups.standing({ userDid: ALICE, group: GROUP });
    const widths: number[] = [];
    const read: Batch = (queries) => {
      widths.push(queries.length);
      return f.read(queries);
    };
    for (const mode of ["posts", "view", "mod"] as const) {
      const answer = await release(read, f.gate, mode);
      expect(answer.retries).toBe(0);
      expect(standing).toEqual({ ...answer.standing, fresh: true });
      if (mode === "view") continue;
      const principal = mode === "mod" ? { space: INBOX, userDid: GROUP } : { space: POSTS, userDid: ALICE };
      const old = await f.w.spaces.readSpace(principal, (reader) =>
        Promise.all(
          selection[types[+(mode === "mod")]].map(async (short) => {
            const page = await reader.listRecords<{ uri: string; did: string; cid: string; value: unknown }>({
              collection: collections[short],
            });
            return page.records.map(({ uri, did, cid, value }) => ({ uri, did, cid, value }));
          }),
        ),
      );
      expect(answer.records).toEqual(old);
    }
    expect(widths).toEqual([4, 2, 2, 4, 4, 4, 4, 3, 4]);
    expect(f.w.calls).toEqual([]);
  }
});

// Optional: run the installed applications' actual pure checks without
// mounting routes, opening sessions or depending on sibling paths in CI.
it.skipIf(!process.env.MOD_ROOT || !process.env.GARDEN_ROOT)(
  "compares consumer admission and record shaping on the same fixtures",
  async () => {
    const load = (root: string, file: string) =>
      import(/* @vite-ignore */ pathToFileURL(`${root}/src/lib/server/${file}.ts`).href);
    const { permitsInbox } = await load(process.env.MOD_ROOT!, "public/grants");
    const { reduceCases } = await load(process.env.MOD_ROOT!, "public/records");
    const { validRecords, readFairly } = await load(process.env.GARDEN_ROOT!, "space-records");
    const { w, gate, read } = f;
    const view = await release(read, gate, "view");
    const roles = await w.groups.roles({ group: GROUP, userDid: ALICE });
    const policy = await w.spaces.listSpaceRecords<{ value: unknown }>({
      userDid: GROUP,
      space: INBOX,
      collection: "com.atproto.space.policy",
    });
    const hostView = {
      did: GROUP,
      viewer: view.standing,
      roles,
      spaces: [{ uri: INBOX, type: types[1], policy: parsePublishedPolicy(policy.records[0].value) }],
    };
    const inbox = { group: GROUP, host: "https://groups.example", skey: "self", policyDigest: gate.digest };
    expect(permitsInbox(inbox, hostView, "reader")).toBe(true);
    expect(permitsInbox({ ...inbox, policyDigest: "wrong" }, hostView, "reader")).toBe(false);
    const panel = await release(read, gate, "mod");
    expect(reduceCases(panel.records.flat())).toMatchObject([
      { subject: ALICE, status: "open", history: [{}, {}] },
    ]);
    const posts = await release(read, gate, "posts");
    for (const [i, short] of selection[types[0]].entries()) {
      const collection = collections[short];
      const rows = posts.records[i].map(({ did, ...row }) => ({ ...row, repo: did }));
      const legacy = await readFairly(async (cursor?: string) => {
        const page = await w.spaces.listSpaceRecords<{
          uri: string;
          did: string;
          cid: string;
          value: unknown;
        }>({ userDid: ALICE, space: POSTS, collection, limit: 100, cursor });
        return {
          cursor: page.cursor,
          records: page.records.map(({ did, uri, cid, value }) => ({ repo: did, uri, cid, value })),
        };
      });
      expect(validRecords(POSTS, collection, rows)).toEqual(legacy);
    }
  },
);

it("one WAL snapshot per context, fresh close after concurrent revocation", async () => {
  const writer = new DatabaseSync(f.path);
  try {
    let changed = false;
    const read = sqlite(f.db, () => {
      if (changed) return;
      changed = true;
      writer.prepare("DELETE FROM isolated_records_groupMembership WHERE rkey=?").run(ALICE);
    });
    let calls = 0;
    await expect(
      release(
        (q) => {
          calls++;
          return read(q);
        },
        f.gate,
        "posts",
      ),
    ).rejects.toThrow("Unavailable");
    expect(calls).toBe(4);
  } finally {
    writer.close();
  }
});

function during(step: number, mutate: () => unknown): Batch {
  let calls = 0;
  return async (queries) => {
    const result = await f.read(queries);
    if (++calls === step) await mutate();
    return result;
  };
}

it.each([
  "revocation",
  "lease",
  "host",
  "epoch",
  "policy",
  "roles",
  "dirty",
  "freshness",
  "generation",
  "quarantine",
  "pending",
  "refusal",
  "consent",
  "clock",
  "pause",
  "timeout",
])("discards on %s after reading records", async (change) => {
  const { db, w, gate } = f;
  if (change === "revocation") db.exec("DELETE FROM spaces_access_leases");
  const read = during(3, async () => {
    switch (change) {
      case "revocation":
        return w.spaces.revokeAccess({ userDid: ALICE, space: POSTS });
      case "lease":
        return db
          .prepare("UPDATE spaces_access_leases SET evidence='replacement' WHERE space_uri=?")
          .run(POSTS);
      case "host":
        return db.exec("UPDATE groups_hosts SET moved=1");
      case "epoch":
        await w.groups.removed({ userDid: ALICE, group: GROUP });
        return w.visit(ALICE, POSTS);
      case "policy":
        return w.publish(POSTS, ["other"]);
      case "roles":
        return w.member(ALICE, ["admin"]);
      case "dirty":
        return w.store.wrote(POSTS, GROUP, Date.now());
      case "freshness":
        return db.exec("UPDATE groups_spaces SET checked_at=0; UPDATE spaces_authority_sync SET synced_at=1");
      case "generation":
        return db.exec("UPDATE spaces_watches SET generation=2");
      case "quarantine":
        return w.store.wrote(META, GROUP, Date.now());
      case "pending":
        return db.prepare("INSERT INTO garden_group_fences VALUES (?,?,?)").run(GROUP, "write", Date.now());
      case "refusal":
        return w.store.refuse(ALICE, POSTS, Date.now());
      case "consent":
        gate.current = () => false;
        return;
      case "clock":
        return db.exec("DELETE FROM spaces_writer_clock");
      case "pause":
        return db.exec("UPDATE spaces_watches SET status='paused'");
      case "timeout":
        vi.setSystemTime(Date.now() + MINUTE);
        return;
    }
  });
  await expect(release(read, gate, "posts")).rejects.toThrow("Unavailable");
});

it.each(["credential", "certification", "activation", "role", "sync", "failure", "writer", "refusal"])(
  "checks Mod %s independently at panel close",
  async (change) => {
    const { db, w, gate } = f;
    await release(f.read, gate, "view");
    const read = during(2, () => {
      switch (change) {
        case "credential":
          return db.exec("UPDATE spaces_credentials SET expires_at=1");
        case "certification":
          return db.exec("DELETE FROM mod_inbox_verified");
        case "activation":
          gate.epoch = "other";
          return;
        case "role":
          return w.put(MEMBERS, GROUP, ROLE, "admin", { default: true });
        case "sync":
          return db.exec("UPDATE spaces_watches SET last_error='unavailable'");
        case "failure":
          return db.prepare("INSERT INTO spaces_repo_failures VALUES (?,1,?,1,1,'error',1)").run(INBOX, BOB);
        case "writer":
          return db.prepare("DELETE FROM spaces_repo_state WHERE space_uri=?").run(INBOX);
        case "refusal":
          return w.store.refuse(ALICE, MEMBERS, Date.now());
      }
    });
    await expect(release(read, gate, "mod")).rejects.toThrow("Unavailable");
  },
);

it("never releases on outsider, missing exact acceptance, failed query or role overflow", async () => {
  for (const human of [ERIN, BOB, GROUP])
    await expect(release(f.read, { ...f.gate, human }, "posts")).rejects.toThrow();
  await expect(
    release(
      during(2, () => {
        throw Error("failed");
      }),
      f.gate,
      "posts",
    ),
  ).rejects.toThrow("failed");
  f.db.prepare("DELETE FROM groups_acceptances WHERE space_uri=?").run(POSTS);
  await expect(release(f.read, f.gate, "posts")).rejects.toThrow();
  await f.w.visit(ALICE, POSTS);
  expect((await release(f.read, f.gate, "posts")).records[0]).toHaveLength(2);
  for (let i = 0; i < 200; i++) await f.w.put(MEMBERS, GROUP, ROLE, `extra${i}`, {});
  await expect(release(f.read, f.gate, "posts")).rejects.toThrow();
});

it("never reads history for a member without the approved role or a target on a members-only proof", async () => {
  const { w, gate } = f;
  await w.visit(BOB, MEMBERS);
  let calls = 0;
  const read: Batch = (queries) => {
    calls++;
    return f.read(queries);
  };
  for (const mode of ["posts", "mod"] as const) {
    await expect(release(read, { ...gate, human: BOB }, mode)).rejects.toThrow();
  }
  expect(calls).toBe(2);
  await w.visit(BOB, POSTS);
  expect((await release(read, { ...gate, human: BOB }, "posts")).records[0]).toHaveLength(2);
});

it("excludes a second Space generation even with the same author and collection", async () => {
  await f.w.put(POSTS, BOB, collections.gardenPost, "other", { text: "not current" }, 2);
  const result = await release(f.read, f.gate, "posts");
  expect(result.records[0]).toHaveLength(2);
  expect(result.records[0].some((r) => r.uri.endsWith("/other"))).toBe(false);
});

it("restarts from scratch once for a concurrent label, account removal or withdrawal", async () => {
  const { w, gate, subject } = f;
  const label = (space: string, uri: string) => w.put(space, GROUP, LABEL, "hide", { uri, val: "!takedown" });
  const hidden = await release(
    during(3, () => label(POSTS, subject.uri)),
    gate,
    "posts",
  );
  expect(hidden.retries).toBe(1);
  expect(hidden.records[0]).toHaveLength(1);
  const restored = await release(
    during(3, () => w.remove(POSTS, GROUP, LABEL, "hide")),
    gate,
    "posts",
  );
  expect(restored.records[0]).toHaveLength(2);
  const account = await release(
    during(3, () => label(MEMBERS, ALICE)),
    gate,
    "posts",
  );
  expect(account.records.map((rows) => rows.length)).toEqual([1, 0]);
});

it("does not release a partial later round or a stale panel after a successful view", async () => {
  const { db, w, read, gate } = f;
  db.prepare(history).run(400, `${INBOX}\x001`);
  const legacy = await w.spaces.readSpace({ userDid: GROUP, space: INBOX }, async (reader) => {
    const uris: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await reader.listRecords<{ uri: string }>({
        collection: collections.report,
        limit: 200,
        cursor,
      });
      cursor = page.cursor;
      uris.push(...page.records.map((r) => r.uri));
    } while (cursor);
    return uris;
  });
  expect(legacy).toHaveLength(401);
  expect((await release(read, gate, "mod")).records[0].map((r) => r.uri)).toEqual(legacy);
  await release(read, gate, "view");
  await expect(
    release(
      during(4, () => {
        gate.current = () => false;
      }),
      gate,
      "mod",
    ),
  ).rejects.toThrow();
  gate.current = () => true;
  await expect(
    release(
      during(3, () => {
        throw Error("later page failed");
      }),
      gate,
      "mod",
    ),
  ).rejects.toThrow("later page failed");
});

it("withholds a Space being rewritten in place, and restarts once around a rewrite between pages", async () => {
  const { db, read, gate, w } = f;
  const scope = `${POSTS}\x001`;
  const rows = () => db.prepare("SELECT count(*) n FROM isolated_records_gardenPost WHERE scope_key=?").get(scope)?.n;
  expect(rows()).toBe(2);
  // A chunk of Bob's new copy has landed and the worker is gone. Nothing of
  // the Space is released: not the old post, not the new one, not Alice's.
  await w.rewrite.begin(POSTS, BOB);
  const chunk = (cid: string) =>
    db.prepare("UPDATE isolated_records_gardenPost SET cid=? WHERE did=? AND scope_key=?").run(cid, BOB, scope);
  chunk("next");
  let calls = 0;
  const counted: Batch = (queries) => (calls++, read(queries));
  await expect(release(counted, gate, "posts")).rejects.toThrow("Unavailable");
  expect(calls).toBe(1); // decided by the header alone, before any record is read
  await expect(
    w.spaces.readSpace({ userDid: ALICE, space: POSTS }, (reader) => reader.listRecords({ collection: collections.gardenPost })),
  ).rejects.toMatchObject({ outcome: expect.stringMatching(/^(unavailable|refused)$/) });
  // Still one physical row per record: the rewrite did not add a second copy.
  expect(rows()).toBe(2);
  await w.rewrite.finish(POSTS, BOB);
  const after = await release(read, gate, "posts");
  expect(after.retries).toBe(0);
  expect(after.records[0].filter((r) => r.did === BOB).map((r) => r.cid)).toEqual(["next"]);

  // Began and ended between two pages: both ends look whole, the clock moved.
  const around = await release(
    during(3, async () => {
      await w.rewrite.begin(POSTS, BOB);
      chunk("later");
      await w.rewrite.finish(POSTS, BOB);
    }),
    gate,
    "posts",
  );
  expect(around.retries).toBe(1);
  expect(around.records[0].filter((r) => r.did === BOB).map((r) => r.cid)).toEqual(["later"]);
  // Began between two pages and not finished: nothing read before is released.
  await expect(
    release(
      during(3, () => w.rewrite.begin(POSTS, BOB)),
      gate,
      "posts",
    ),
  ).rejects.toThrow("Unavailable");
  await w.rewrite.finish(POSTS, BOB);
  expect((await release(read, gate, "posts")).records[0]).toHaveLength(2);

  // The roster's own repo: no standing, grant or label is taken from half of it.
  await w.rewrite.begin(MEMBERS, GROUP);
  await expect(release(read, gate, "posts")).rejects.toThrow("Unavailable");
  await expect(release(read, gate, "mod")).rejects.toThrow("Unavailable");
  await expect(
    w.spaces.readSpace({ userDid: ALICE, space: POSTS }, (reader) => reader.listRecords({ collection: collections.gardenPost })),
  ).rejects.toMatchObject({ outcome: expect.stringMatching(/^(unavailable|refused)$/) });
  await w.rewrite.finish(MEMBERS, GROUP);
  expect((await release(read, gate, "posts")).records[0]).toHaveLength(2);
  expect((await release(read, gate, "mod")).records[0]).toHaveLength(1);
});

it("rejects repeated writer conflicts instead of starving the caller or returning mixed data", async () => {
  let calls = 0;
  const busy: Batch = async (queries) => {
    const result = await f.read(queries);
    if (++calls % 4 === 3) await f.w.put(POSTS, BOB, collections.gardenPost, "busy", { text: `${calls}` });
    return result;
  };
  await expect(release(busy, f.gate, "posts")).rejects.toThrow("Unavailable");
  expect(calls).toBe(8);
});
