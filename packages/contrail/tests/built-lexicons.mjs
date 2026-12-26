import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(packageRoot, "dist", "cli.js");
const lexCli = join(dirname(require.resolve("@atcute/lex-cli")), "..", "cli.mjs");
const root = mkdtempSync(join(packageRoot, ".built-lexicons-"));

function run(command, args, cwd = packageRoot) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ESBUILD_BINARY_PATH: undefined },
  });
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    throw new Error(`${command} ${args.join(" ")} failed`);
  }
  return result;
}

try {
  const sourcePath = join(
    root,
    "lexicons",
    "pulled",
    "community",
    "example",
    "event.json",
  );
  mkdirSync(dirname(sourcePath), { recursive: true });
  writeFileSync(
    sourcePath,
    `${JSON.stringify(
      {
        lexicon: 1,
        id: "community.example.event",
        defs: {
          main: {
            type: "record",
            key: "tid",
            record: {
              type: "object",
              required: ["name"],
              properties: {
                name: { type: "string" },
              },
            },
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  const configPath = join(root, "contrail.config.mjs");
  writeFileSync(
    configPath,
    `export default {
  namespace: "com.example",
  profiles: [],
  graphs: { bluesky: "app.bsky.graph.follow", watch: "watch.atmo.graph.follow" },
  serviceAuth: { audience: "did:web:api.example.com#contrail", methods: ["syncGraph"] },
  collections: {
    event: {
      collection: "community.example.event",
      queryable: { name: {} },
      pipelineQueries: { named: async () => ({}) },
    },
  },
};
`,
  );
  // A pipeline query's Lexicon is authored by the project. With graphs on it
  // declares the two parameters the route reads, as the docs describe.
  const pipelinePath = join(root, "lexicons", "custom", "com", "example", "event", "named.json");
  mkdirSync(dirname(pipelinePath), { recursive: true });
  writeFileSync(
    pipelinePath,
    `${JSON.stringify(
      {
        lexicon: 1,
        id: "com.example.event.named",
        defs: {
          main: {
            type: "query",
            parameters: {
              type: "params",
              properties: {
                limit: { type: "integer", minimum: 1, maximum: 200 },
                networkOf: { type: "string", format: "did" },
                graph: { type: "array", items: { type: "string", knownValues: ["bluesky", "watch"] } },
              },
            },
            output: {
              encoding: "application/json",
              schema: { type: "object", required: ["records"], properties: { records: { type: "array", items: { type: "unknown" } } } },
            },
            errors: [{ name: "InvalidGraphQuery" }, { name: "GraphNotSynced" }],
          },
        },
      },
      null,
      2,
    )}\n`,
  );

  run(process.execPath, [
    cli,
    "lexicons",
    "generate",
    "--root",
    root,
    "--config",
    configPath,
    "--public",
  ]);
  run(process.execPath, [
    cli,
    "lexicons",
    "check",
    "--root",
    root,
    "--config",
    configPath,
    "--public",
  ]);

  const generated = JSON.parse(
    readFileSync(
      join(
        root,
        "lexicons",
        "generated",
        "com",
        "example",
        "event",
        "listRecords.json",
      ),
      "utf8",
    ),
  );
  if (generated.defs.main.parameters.properties.name?.type !== "string") {
    throw new Error("generated CLI fixture is missing its query parameter");
  }

  writeFileSync(
    join(root, "lex.config.js"),
    `export default {
  generate: {
    files: [
      "lexicons/custom/**/*.json",
      "lexicons/pulled/**/*.json",
      "lexicons/generated/**/*.json",
    ],
    outdir: "src/lexicon-types/",
  },
};
`,
  );
  run(process.execPath, [lexCli, "generate"], root);
  const generatedTypes = join(
    root,
    "src",
    "lexicon-types",
    "types",
    "com",
    "example",
    "event",
    "listRecords.ts",
  );
  const typeSource = readFileSync(generatedTypes, "utf8");
  if (!typeSource.includes("selfLabels")) throw new Error("generated types omit selfLabels");
  // Compile real client usage, not just the generated definitions.
  writeFileSync(join(root, "src", "lexicon-types", "self-labels-smoke.ts"), `
import type { Record } from "./types/com/example/event/listRecords.js";
const record: Record = {
  uri: "at://did:plc:example/community.example.event/abc", cid: "bafyexample",
  did: "did:plc:example", collection: "community.example.event", rkey: "abc", time_us: 1,
  value: { $type: "community.example.event", name: "Sensitive event" },
  selfLabels: [{ val: "nudity" }],
};
const value: string | undefined = record.selfLabels?.[0]?.val;
void value;
`);
  // Graph parameters reach the generated client types: one DID, repeatable aliases.
  writeFileSync(join(root, "src", "lexicon-types", "graphs-smoke.ts"), `
import type { $params } from "./types/com/example/event/listRecords.js";
const params: $params = { networkOf: "did:plc:example", graph: ["bluesky", "watch"], limit: 20 };
// @ts-expect-error networkOf is a DID, not a handle
const handle: $params = { networkOf: "alice.example.com" };
// @ts-expect-error graph is a list
const single: $params = { networkOf: "did:plc:example", graph: 1 };
void [params, handle, single];
`);
  // The same selection on a pipeline method, through the real client call.
  writeFileSync(join(root, "src", "lexicon-types", "graphs-pipeline-smoke.ts"), `
import type {} from "./index.js";
import { Client, simpleFetchHandler } from "@atcute/client";
const client = new Client({ handler: simpleFetchHandler({ service: "https://api.example.com" }) });
export async function run() {
  const sync = await client.post("com.example.syncGraph", {
    input: { actor: "did:plc:example", graphs: ["bluesky", "watch"] },
  });
  if (!sync.ok || sync.data.graphs.some((g) => g.status === "unavailable")) return;
  const res = await client.get("com.example.event.named", {
    params: { networkOf: "did:plc:example", graph: ["bluesky", "watch"], limit: 5 },
  });
  // @ts-expect-error graph is repeatable, not a single string
  await client.get("com.example.event.named", { params: { networkOf: "did:plc:example", graph: "bluesky" } });
  return res.ok ? res.data.records.length : res.data.error;
}
`);

  writeFileSync(
    join(root, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          resolveJsonModule: true,
        },
        include: ["src/lexicon-types/**/*.ts"],
      },
      null,
      2,
    )}\n`,
  );
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath) {
    run(process.execPath, [
      npmExecPath,
      "exec",
      "tsc",
      "--project",
      join(root, "tsconfig.json"),
    ]);
  } else {
    run("pnpm", ["exec", "tsc", "--project", join(root, "tsconfig.json")]);
  }

  console.log("built Lexicon CLI and Atcute type generation passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
