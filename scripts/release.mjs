// Publishes every public package under packages/ whose version is not on npm yet, to the
// `latest` dist-tag; run by CI (`pnpm release`, after the build), never by hand. Used instead of
// `changeset publish` so the dist-tag is never guessed: unpublished prerelease versions are refused, as all
// packages release regular versions.
// `--dry-run` prints what would be published and does nothing.
//
// For each publish it creates the git tag `<name>@<version>` and prints "New tag:", which tells
// changesets/action to push the tag and write a GitHub release, as `changeset publish` does.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dryRun = process.argv.includes("--dry-run");

// A package is published after what it takes as a peer: core, then Spaces
// (peer: core), then Groups (peer: Spaces). If a publish fails, nothing that
// needs it is already out. A package not named here goes after these, by
// name; give it a place here if something must follow it.
const ORDER = [
  "@atmo-dev/contrail",
  "@atmo-dev/contrail-spaces",
  "@atmo-dev/contrail-groups",
];
const rank = (name) => {
  const at = ORDER.indexOf(name);
  return at < 0 ? ORDER.length : at;
};

const packages = readdirSync("packages", { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join("packages", entry.name))
  .filter((dir) => existsSync(join(dir, "package.json")))
  .map((dir) => ({
    dir,
    ...JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
  }))
  .filter((pkg) => !pkg.private)
  .sort(
    (a, b) =>
      rank(a.name) - rank(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );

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
  if (version.includes("-")) {
    throw new Error(`${name}@${version} is a prerelease; release a regular version`);
  }
  console.log(`Publishing ${name}@${version} with dist-tag latest`);
  if (dryRun) continue;
  // NPM_CONFIG_PROVENANCE from the workflow applies to pnpm publish too.
  execFileSync(
    "pnpm",
    ["publish", "--tag", "latest", "--access", "public", "--no-git-checks"],
    { cwd: dir, stdio: "inherit" },
  );
  execFileSync("git", ["tag", `${name}@${version}`], { stdio: "inherit" });
  console.log(`New tag: ${name}@${version}`);
}
