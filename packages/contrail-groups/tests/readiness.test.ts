import { createSqliteDatabase } from "@atmo-dev/contrail/sqlite";
import { describe, expect, it, vi } from "vitest";
import { createGroupsIndex } from "../src/index.js";

// Test the sibling source rather than a potentially stale build, as in support/runtime.
const { createSpacesWorker }: typeof import("@atmo-dev/contrail-spaces/worker") = await import(
  /* @vite-ignore */ new URL("../../contrail-spaces/src/worker.ts", import.meta.url).href
);

const host = "https://groups.example";
const group = "did:plc:gggggggggggggggggggggggg";
const members = `at:space/${group}/org.atgrp.members/self`;

function setup(db = createSqliteDatabase(":memory:")) {
  const index = createGroupsIndex({ hosts: [host] });
  const worker = createSpacesWorker(index.extend({
    projection: { namespace: "com.example", profiles: [], collections: {} },
    spaceTypes: {},
  }));
  index.attach(worker);
  const hooks = index.spaceTypes["org.atgrp.members"];
  const env = { DB: db, SPACES_CREDENTIAL_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" };
  const integrated = () => index.integrated(env, {} as ExecutionContext);
  const tables = async () => (await db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND (name GLOB 'groups_*' OR name GLOB 'spaces_*') ORDER BY rowid",
  ).all<{ name: string }>()).results.map(row => row.name);
  return { db, hooks, integrated, tables, worker, env, index };
}

describe("Groups readiness", () => {
  it("refuses premature hooks and creates the Spaces layout before any Groups tables", async () => {
    const { db, hooks, integrated, tables } = setup();
    expect(await hooks.allowStored!(group, members, db, false)).toBe(false);
    expect(await hooks.allowHost!(group, host, db)).toBe(false);
    expect(await tables()).toEqual([]);
    const runtime = integrated();
    await Promise.all([runtime.ready(), runtime.ready()]);
    const names = await tables();
    expect(names).toContain("spaces_watches");
    expect(names.indexOf("groups_hosts")).toBeGreaterThan(names.indexOf("spaces_watches"));
    expect(await hooks.allowHost!(group, host, db)).toBe(true);
    expect(await hooks.allowStored!(group, members, db, false)).toBe(true);
  });

  it("supports Garden's Spaces-only readiness before the stored pin hook", async () => {
    const { db, env, worker, hooks, tables } = setup();
    await worker.integrated(env, {} as ExecutionContext).ready!();
    expect(await tables()).not.toContain("groups_hosts");
    expect(await hooks.allowStored!(group, members, db, true)).toBe(false);
    expect(await tables()).toContain("groups_hosts");
    expect(await hooks.allowHost!(group, host, db)).toBe(true);
    expect(await hooks.allowStored!(group, members, db, true)).toBe(true);
    const other = createSqliteDatabase(":memory:");
    expect(await hooks.allowHost!(group, host, other)).toBe(false);
    expect(await other.prepare("SELECT name FROM sqlite_master WHERE name='groups_hosts'").first()).toBeNull();
  });

  it("recognizes initialization by a standalone Spaces queue without a Groups runtime", async () => {
    const { db, env, worker, hooks } = setup();
    await worker.queue!({ messages: [] } as never, env, {} as ExecutionContext);
    expect(await hooks.allowHost!(group, host, db)).toBe(true);
  });

  it("uses integrated readiness when an older worker lacks the probe", async () => {
    const { db, worker, index, hooks, integrated } = setup();
    index.attach({ integrated: worker.integrated });
    expect(await hooks.allowHost!(group, host, db)).toBe(false);
    await integrated().ready();
    expect(await hooks.allowHost!(group, host, db)).toBe(true);
    expect(await hooks.allowStored!(group, members, db, false)).toBe(true);
  });

  it("leaves incompatible storage untouched, even after hook calls", async () => {
    const { db, hooks, integrated, tables } = setup();
    await db.prepare("CREATE TABLE spaces_legacy (id INTEGER)").run();
    expect(await hooks.allowHost!(group, host, db)).toBe(false);
    const runtime = integrated();
    await expect(runtime.ready()).rejects.toMatchObject({ outcome: "unavailable" });
    expect(await hooks.allowStored!(group, members, db, false)).toBe(false);
    await expect(runtime.ready()).rejects.toMatchObject({ outcome: "unavailable" });
    expect(await tables()).toEqual(["spaces_legacy"]);
  });

  it("does not reuse cached Groups DDL as validation for another worker", async () => {
    const { db, integrated } = setup();
    await integrated().ready();
    const { results } = await db.prepare(
      "SELECT name FROM sqlite_master WHERE name GLOB 'idx_isolated_writer_v5_*'",
    ).all<{ name: string }>();
    await db.prepare(`DROP INDEX ${results[0].name}`).run();
    const other = setup(db);
    await expect(other.integrated().ready()).rejects.toMatchObject({ outcome: "unavailable" });
    expect(await other.hooks.allowHost!(group, host, db)).toBe(false);
  });

  it("retries transient Groups DDL failure on the same runtime", async () => {
    const { db, worker, env, integrated } = setup();
    await worker.integrated(env, {} as ExecutionContext).ready!();
    const prepare = db.prepare.bind(db);
    const fail = vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (sql.includes("CREATE TABLE IF NOT EXISTS groups_proofs")) throw Error("transient DDL");
      return prepare(sql);
    });
    const runtime = integrated();
    await expect(runtime.ready()).rejects.toThrow("transient DDL");
    fail.mockRestore();
    await runtime.ready();
    expect(await runtime.groups({ userDid: group })).toEqual([]);
  });

  it("retries failed Spaces initialization on the same runtime", async () => {
    const { db, integrated, tables } = setup();
    vi.spyOn(db, "prepare").mockImplementationOnce(() => { throw Error("transient"); });
    const runtime = integrated();
    await expect(runtime.ready()).rejects.toMatchObject({ outcome: "unavailable" });
    expect(await tables()).toEqual([]);
    await runtime.ready();
    expect(await tables()).toContain("groups_hosts");
    expect(await runtime.read({ userDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", group, space: members }))
      .toMatchObject({ read: false, reason: "closed" });
  });
});
