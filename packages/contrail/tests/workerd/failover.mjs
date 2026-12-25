// Keep this import first, see the file.
import { noDidDocuments } from "./offline.mjs";
import { createWorker } from "../../dist/worker/index.js";
import { jetstreamCheckpointStatements } from "../../src/core/live-ingest.ts";

const config = (env) => ({
  namespace: "com.example",
  profiles: [],
  constellation: false,
  jetstreams: [env.EAST, env.WEST],
  // The author of the stored records is looked up. A local mock answers for the
  // resolver (no identity, whatever its state), and there is no directory.
  networkOverrides: {
    slingshotUrl: `${env.WEST}/xrpc/com.bad-example.identity.resolveMiniDoc`,
    resolver: noDidDocuments,
  },
  orderedSource: { source: "jetstream", epoch: "smoke" },
  collections: { post: { collection: "com.example.post" } },
});
let worker;
const getWorker = (env) =>
  (worker ??= createWorker(config(env), {
    scheduledIngest: { maxDrainMs: 6_000 },
    backfillRetries: false,
    // Start where the mock services do instead of at the current time.
    onInit: (e, db) =>
      db.prepare("INSERT INTO cursor (id, time_us) VALUES (1, ?) ON CONFLICT(id) DO NOTHING")
        .bind(Number(e.START_US)).run(),
  }));

const state = (db) =>
  db.prepare(
    `SELECT c.*, (SELECT COUNT(*) FROM records_post) AS records,
       (SELECT epoch FROM source_position WHERE id = 1) AS epoch,
       (SELECT value FROM _contrail_meta WHERE key = 'jetstream_v2_service') AS service
     FROM cursor c WHERE c.id = 1`,
  ).first();

export default {
  async fetch(request, env, ctx) {
    await getWorker(env).fetch(new Request(new URL("/health", request.url)), env, ctx);
    const { pathname } = new URL(request.url);
    if (pathname === "/age") {
      await env.DB.prepare("UPDATE cursor SET saved_at = saved_at - 300000, failing_since = failing_since - 300000").run();
    }
    if (pathname === "/stale") {
      let error = null;
      try {
        await env.DB.batch([
          env.DB.prepare("INSERT INTO _contrail_meta (key, value) VALUES ('stale-marker', '1')"),
          ...jetstreamCheckpointStatements(env.DB, config(env), 6_000, null, { namespace: null }),
        ]);
      } catch (caught) {
        error = String(caught);
      }
      const marker = await env.DB.prepare("SELECT value FROM _contrail_meta WHERE key = 'stale-marker'").first();
      return Response.json({ error, marker, state: await state(env.DB) });
    }
    return Response.json(await state(env.DB));
  },
  scheduled: (event, env, ctx) => getWorker(env).scheduled(event, env, ctx),
};
