// The two built entry points, as an application gets them. The client must
// stand alone: no index, no database, no Contrail package.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";

const dist = resolve(import.meta.dirname, "../dist");
const client = await import(resolve(dist, "client.js"));
const index = await import(resolve(dist, "index.js"));

for (const name of ["createGroups", "createSpaceRepo", "membersSpaceUri", "rosterOf", "metaOf"])
  assert.equal(typeof client[name], "function", `client exports ${name}`);
for (const name of ["createGroupsIndex", "withoutTakenDown", "canRead", "standingOf", "takenDown"])
  assert.equal(typeof index[name], "function", `index exports ${name}`);
assert.ok(Array.isArray(index.groupLexicons) && index.groupLexicons.length > 0);

// What the client entry loads, followed through its chunks.
const seen = new Set();
const external = new Set();
async function walk(file) {
  if (seen.has(file)) return;
  seen.add(file);
  const source = await readFile(resolve(dist, file), "utf8");
  for (const [, target] of source.matchAll(/from\s*["']([^"']+)["']/g)) {
    if (target.startsWith(".")) await walk(target.replace(/^\.\//, ""));
    else external.add(target.split("/").slice(0, target.startsWith("@") ? 2 : 1).join("/"));
  }
}
await walk("client.js");
assert.deepEqual([...external].sort(), ["@atcute/cbor", "@atcute/cid"]);
for (const file of seen) {
  const source = await readFile(resolve(dist, file), "utf8");
  assert.ok(!/groups_proofs|createGroupsIndex/.test(source), `${file} carries index code`);
}
// The index entry imports nothing from Spaces at run time: types only.
const indexSource = await readFile(resolve(dist, "index.js"), "utf8");
assert.ok(!/from\s*["']@atmo-dev\//.test(indexSource));
console.log(`built entries ok (${(await readdir(dist)).filter((f) => f.endsWith(".js")).length} files)`);
