import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/worker.ts",
    "src/consumer.ts",
    "src/invitations.ts",
  ],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // One chunk per shared module, so every entry point throws and checks the
  // same error classes (`instanceof` across `.`, `/worker`, `/consumer`).
  splitting: true,
  clean: true,
  tsconfig: "tsconfig.build.json",
  external: ["node:sqlite", "pg", "wrangler"],
  removeNodeProtocol: false,
});
