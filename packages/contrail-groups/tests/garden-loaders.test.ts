// With GARDEN_ROOT set, mount Garden's real Kit layout and page loads over
// a disposable copy of the test world. Not the OAuth hook, SSR or a browser.
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { ALICE, GROUP, MEMBERS } from "./support/runtime.js";
import { copy, grow, setup } from "./support/warm-fixture.js";

it.skipIf(!process.env.GARDEN_ROOT || process.env.NO_WORKERD)(
  "Garden Posts shares the same admission in both Kit loads",
  async () => {
    const root = process.env.GARDEN_ROOT!;
    const require = createRequire(join(root, "package.json"));
    const { build } = require("esbuild");
    const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
    const entry = join(root, "scripts/viewer-worker.mjs");
    const bundle = await build({
      absWorkingDir: root,
      entryPoints: ["scripts/bounded-proof.mjs"],
      bundle: true,
      write: false,
      format: "esm",
      target: "es2023",
      alias: { "#lib": join(root, "src/lib") },
      external: ["cloudflare:*", "node:*", "../.svelte-kit/output/server/garden-scheduled.js"],
      plugins: [
        {
          name: "synthetic-host",
          setup(b: { onResolve(options: { filter: RegExp }, fn: () => { path: string }): void }) {
            b.onResolve(
              {
                filter:
                  /^(#lib\/atproto\/index\.js|@svelte-atproto\/oauth\/bsky|(\.\/|#lib\/server\/)(config|group-session|groups-client|listing|group-access|public-index|public-events|chat|forum)\.js)$/,
              },
              () => ({ path: entry }),
            );
          },
        },
      ],
    });
    let outbound = 0;
    const KEY = Buffer.from(randomBytes(32)).toString("base64");
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        workers: ["initial", "fresh"].map((name) => ({
          name,
          modules: true,
          script: bundle.outputFiles[0].text,
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: { DB: "shared", GROUPS_DB: "projection" },
          bindings: { KEY },
          outboundService() {
            outbound++;
            throw Error("network");
          },
        })),
      }),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await setup();
    try {
      await f.w.settled();
      const db = await mf.getD1Database("DB", "initial");
      const projection = await mf.getD1Database("GROUPS_DB", "initial");
      await copy(f, projection);
      for (const file of ["0001_content", "0003_viewer"]) {
        const migration = await readFile(join(root, `migrations/garden/${file}.sql`), "utf8");
        for (const sql of migration.split(";")) if (sql.trim()) await db.prepare(sql).run();
      }
      const read = async (name = "initial", listed = false) => {
        const service = await mf.getWorker(name);
        const start = performance.now();
        const response = await service.fetch("https://fixture.invalid/group/group?tab=posts", {
          headers: listed ? { "x-fixture-already-listed": "1" } : {},
          method: "POST",
          body: JSON.stringify({
            actor: ALICE,
            group: { did: GROUP },
            tabs: ["posts"],
            grant: [
              "atproto",
              ...["org.atgrp.members", "garden.atmo.posts"].map(
                (type) => `space:${type}?authority=${GROUP}&action=read`,
              ),
            ],
          }),
        });
        expect(response.status).toBe(200);
        const result = await response.json();
        console.info("Garden Kit loads", result.stats, result.counts, performance.now() - start);
        return result;
      };
      await read();
      for (const size of [10, 10000]) {
        await projection
          .prepare("DELETE FROM isolated_records_groupMembership WHERE rkey LIKE 'did:example:%'")
          .run();
        await projection
          .prepare(grow)
          .bind(size - 3, ALICE, `${MEMBERS}\x001`)
          .run();
        const result = await read();
        expect(result.shell.standing.state).toBe("member");
        expect(result.view.state).toBe("ok");
        expect(result.view.posts.some((p: { text: string }) => p.text === "a post")).toBe(true);
        // Two directory fence checks plus the shared Posts snapshot.
        expect(result.stats.GROUPS_DB).toMatchObject({ calls: 3, statements: 14, written: 0 });
        expect(result.stats.GROUPS_DB.read).toBeLessThan(160);
        expect(result.counts).toMatchObject({ profiles: 0, membership: 0, policy: 0, lists: 0 });
      }
      const restarted = await read("fresh");
      expect(restarted.view.state).toBe("ok");
      expect(restarted.stats.GROUPS_DB.calls).toBeLessThan(10);
      expect(restarted.stats.GROUPS_DB.written + restarted.stats.DB.written).toBe(0);
      await projection
        .prepare("INSERT INTO garden_group_fences VALUES (?,?,?)")
        .bind(GROUP, "pending", Date.now())
        .run();
      const blocked = await read("initial", true);
      expect(blocked.view.posts).toBeUndefined();
      expect(blocked.counts).toMatchObject({ lists: 0, membership: 0, policy: 0 });
      expect(blocked.stats.GROUPS_DB.calls).toBe(1);
      expect(outbound).toBe(0);
    } finally {
      vi.useRealTimers();
      f.close();
      await mf.dispose();
    }
  },
  60000,
);
