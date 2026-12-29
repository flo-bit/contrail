import { cac } from "cac";
import { expect, it, vi } from "vitest";
import * as sqlite from "../src/adapters/sqlite";
import * as shared from "../src/cli/shared";
import { registerBackfill } from "../src/cli/commands/backfill";
import { initSchema, resolveConfig } from "../src/index";

it("exits nonzero on incomplete account checks and repairs only the requested work", async () => {
  const src = "did:plc:labels";
  const did = "did:plc:author";
  const config = resolveConfig({ namespace: "ex", profiles: [], collections: { event: { collection: "com.example.event" } },
    labels: { sources: [{ did: src, endpoint: "https://labels.example", enforce: true,
      scope: "accounts", subjects: "known", backfill: false }] } });
  const db = sqlite.createSqliteDatabase(":memory:");
  await initSchema(db, config);
  await db.prepare("INSERT INTO identities (did, resolved_at) VALUES (?, 0)").bind(did).run();
  await db.prepare("INSERT INTO labeler_cursors (did, cursor) VALUES (?, 7)").bind(src).run();
  const exitCode = process.exitCode;
  vi.spyOn(shared, "resolveAndLoadConfig").mockResolvedValue(config);
  vi.spyOn(sqlite, "createSqliteDatabase").mockReturnValue(db);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const fetcher = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(async () => Response.json({ labels: [{ src, uri: did, val: "!hide", cts: new Date().toISOString() }] }));
  const sockets: string[] = [];
  vi.stubGlobal("WebSocket", class extends EventTarget {
    constructor(url: string) {
      super();
      sockets.push(url);
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    }
    close() {}
  });
  async function run(only: string) {
    process.exitCode = 0;
    const cli = cac("contrail");
    registerBackfill(cli);
    cli.parse(["node", "contrail", "backfill", "--sqlite", "test.sqlite", "--only", only], { run: false });
    await cli.runMatchedCommand();
    return process.exitCode;
  }
  try {
    expect(await run("labels")).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("0 checked, 0 hidden, 1 pending (1 failed)"));
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("Account moderation incomplete"));
    expect(await run("labels")).toBe(1); // does not sleep for the retry deadline
    await db.prepare("UPDATE label_backfill_queue SET next_attempt_at = 0").run();
    expect(await run("profiles")).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);
    expect(await run("labels")).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("1 checked, 1 hidden, 0 pending (0 failed)"));
  } finally {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
