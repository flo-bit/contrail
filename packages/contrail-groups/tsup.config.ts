import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", client: "src/client/index.ts" },
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // One chunk per shared module, so both entry points throw and check the
  // same error classes (`instanceof` across `.` and `/client`).
  splitting: true,
  clean: true,
  tsconfig: "tsconfig.build.json",
  external: ["@atmo-dev/contrail-spaces", "@atmo-dev/contrail"],
});
