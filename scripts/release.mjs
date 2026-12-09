// Publishes every public package under packages/ whose version is not on npm yet; run by CI
// (`pnpm release`, after the build), never by hand. Replaces `changeset publish`, which sends
// the first releases of a package that has only prereleases on npm to `latest`.
//
// A stable version goes to `latest`. A prerelease goes to the tag in `.changeset/pre.json` in
// changesets' pre mode, else to its prerelease id (`0.1.0-alpha.3` -> `alpha`), so a package can
// carry a prerelease version (set by hand in its package.json) while the others release normally.
// `--dry-run` prints what would be published and does nothing.
//
// For each publish it creates the git tag `<name>@<version>` and prints "New tag:", which tells
// changesets/action to push the tag and write a GitHub release, as `changeset publish` does.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const pre = existsSync(".changeset/pre.json")
  ? JSON.parse(readFileSync(".changeset/pre.json", "utf8"))
  : undefined;

const packages = readdirSync("packages", { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join("packages", entry.name))
  .filter((dir) => existsSync(join(dir, "package.json")))
  .map((dir) => ({
    dir,
    ...JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
  }))
  .filter((pkg) => !pkg.private)
  // Core first: the others take it as a peer.
  .sort((a, b) => a.name.length - b.name.length);

const dryRun = process.argv.includes("--dry-run");

function distTag(version) {
  const id = version.split("+")[0].split("-")[1]?.split(".")[0];
  if (id === undefined) return "latest";
  if (pre?.mode === "pre") return pre.tag;
  if (!/^[a-z][a-z0-9-]*$/i.test(id)) {
    throw new Error(`no dist-tag for prerelease ${version}; use e.g. -alpha.1`);
  }
  return id;
}

async function publishedVersions(name) {
  const answer = await fetch(
    `https://registry.npmjs.org/${name.replace("/", "%2f")}`,
  );
  if (answer.status === 404) return [];
  if (!answer.ok) throw new Error(`npm answered ${answer.status} for ${name}`);
  return Object.keys((await answer.json()).versions ?? {});
}

for (const { dir, name, version } of packages) {
  if ((await publishedVersions(name)).includes(version)) {
    console.log(`${name}@${version} is already on npm`);
    continue;
  }
  const tag = distTag(version);
  console.log(`Publishing ${name}@${version} with dist-tag ${tag}`);
  if (dryRun) continue;
  // NPM_CONFIG_PROVENANCE from the workflow applies to pnpm publish too.
  execFileSync(
    "pnpm",
    ["publish", "--tag", tag, "--access", "public", "--no-git-checks"],
    { cwd: dir, stdio: "inherit" },
  );
  execFileSync("git", ["tag", `${name}@${version}`], { stdio: "inherit" });
  console.log(`New tag: ${name}@${version}`);
}
