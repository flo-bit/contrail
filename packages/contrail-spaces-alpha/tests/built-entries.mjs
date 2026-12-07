// Runs against the built package (`pnpm build` first). Every entry point must
// share one copy of each class, so `instanceof` works whichever entry an app
// imports from. With one bundle per entry, the root and `/worker` each had
// their own `SpacesRuntimeError`.
import assert from "node:assert/strict";

const pkg = "@atmo-dev/contrail-spaces-alpha";
const entries = {
  ".": await import(pkg),
  "/worker": await import(`${pkg}/worker`),
  "/consumer": await import(`${pkg}/consumer`),
  "/invitations": await import(`${pkg}/invitations`),
};

let shared = 0;
const names = new Set(Object.values(entries).flatMap((m) => Object.keys(m)));
for (const name of names) {
  const found = Object.entries(entries).filter(([, m]) => name in m);
  if (found.length < 2) continue;
  const [[first, firstModule], ...rest] = found;
  for (const [entry, m] of rest) {
    assert.equal(
      m[name],
      firstModule[name],
      `${name} from "${entry}" is not the one from "${first}"`,
    );
  }
  shared++;
}
assert.ok(
  entries["."].SpacesRuntimeError === entries["/worker"].SpacesRuntimeError,
  "SpacesRuntimeError differs between the root and /worker",
);

for (const internal of ["/storage", "/sync", "/dist/index.js", "/src/index.ts"]) {
  await assert.rejects(
    import(`${pkg}${internal}`),
    { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
    `${internal} should not be importable`,
  );
}

console.log(`built entries: ${shared} shared exports identical, internals blocked`);
