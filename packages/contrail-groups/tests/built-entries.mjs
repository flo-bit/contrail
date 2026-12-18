import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import * as index from "@atmo-dev/contrail-groups";

for (const name of ["createGroupsIndex", "withoutTakenDown", "canRead", "standingOf", "takenDown"])
  assert.equal(typeof index[name], "function", `index exports ${name}`);
assert.ok(index.groupLexicons.length > 0);
assert.ok(!("createGroups" in index));
await assert.rejects(import("@atmo-dev/contrail-groups/client"), {
  code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
});

// The SDK stays external. Spaces supplies types, not runtime imports.
const dist = new URL("../dist/", import.meta.url);
assert.ok(!(await readdir(dist)).some((name) => name.startsWith("client.")));
const source = await readFile(new URL("index.js", dist), "utf8");
assert.match(source, /from ["']@atmo-dev\/groups["']/);
assert.doesNotMatch(source, /from ["']@atmo-dev\/contrail|GroupsError|src\/client\//);
