// Runs before `pnpm pack` and `pnpm publish`, which write the workspace's
// @atmo-dev/contrail version into this package's dependencies as an exact
// version. `namePeople` relies on `resolveProfiles(..., { indexedOnly: true })`.
// An older core ignores that option and writes profile lookups into the public
// index, which would record there who appears in private Spaces. So this
// package must never be packed against a core that lacks it.
import { readFileSync } from "node:fs";

const MINIMUM = [0, 40, 0];
const { version } = JSON.parse(
  readFileSync(new URL("../../contrail/package.json", import.meta.url), "utf8"),
);
const parts = version.split("-")[0].split(".").map(Number);
const older = MINIMUM.some(
  (minimum, index) =>
    parts[index] < minimum &&
    MINIMUM.slice(0, index).every((value, i) => parts[i] === value),
);
if (older || parts.some(Number.isNaN)) {
  console.error(
    `@atmo-dev/contrail is ${version} here; this package needs ${MINIMUM.join(".")} or later ` +
      "(the release with `resolveProfiles` `indexedOnly`). Version the core package first.",
  );
  process.exit(1);
}
