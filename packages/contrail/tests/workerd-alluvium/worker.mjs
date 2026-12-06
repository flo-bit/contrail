// Loads an Alluvium export into D1 inside workerd with the built adapter.
import { loadAlluviumExport } from "../../dist/adapters/alluvium.js";
import { initSchema, resolveConfig } from "../../dist/index.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const endpoint = url.searchParams.get("endpoint");
    const config = resolveConfig({
      namespace: "com.example",
      profiles: [],
      constellation: false,
      orderedSource: { source: "jetstream", epoch: "workerd-alluvium" },
      collections: { event: { collection: "community.lexicon.calendar.event" } },
    });
    const db = env[url.searchParams.get("db") ?? "DB"];
    await initSchema(db, config);
    const accepts = [];
    const watching = (input, init) => {
      accepts.push(new Headers(init?.headers).get("accept"));
      return fetch(input, init);
    };
    const zstd = url.searchParams.get("zstd") === "off" ? false : undefined;
    const result = await loadAlluviumExport(db, config, {
      endpoint,
      fetch: watching,
      zstd,
      transport: { batchSize: 250 },
    });
    const row = await db.prepare("SELECT COUNT(*) AS n FROM records_event").first();
    return Response.json({ recordsLoaded: result.recordsLoaded, count: row.n, accepts });
  },
};
