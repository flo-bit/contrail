# Public watches against a real group host

Opt-in local test, not part of Vitest. Requires Node 24, pnpm, local Docker
with Compose, and a **trusted** [atmo-groups](https://github.com/flo-bit/atmo-groups)
checkout at `0a0f04624732369992db2b4abc2dc013e50b5f8b`. It imports that checkout's
built Groups client, `integration/snowglobe/network.mjs` fixture helpers and
Lexicons. Neither its launcher nor an existing network is used.

## Run

Prepare the Groups fixture once. In that checkout run `pnpm install --frozen-lockfile`
and `pnpm build`, then `pnpm install --frozen-lockfile` in `integration/snowglobe`.
Follow its `group-host/build.sh` instructions to build the **local-only** image
`atmo-groups-grouphost:0.14.0-private` from `bluesky-social/group-host` v0.14.0
(`71a4abb`). Its private-network patch adds support for the run's TLS CA and
private addresses, not changes to policy or sync. Also have this PDS image locally:

```sh
docker pull ghcr.io/bluesky-social/pds@sha256:56a265473c54e76aa69902f73a6ec6eb44d90b49a40526a725bcf69ec3e22f93
```

From the Contrail root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @atmo-dev/contrail --filter @atmo-dev/contrail-spaces build
cd packages/contrail-spaces/integration/public-watch
pnpm install --frozen-lockfile
node run.mjs /absolute/path/to/atmo-groups
```

Rebuild after library changes. The test bundles `dist/worker.js` with the
package's locked Wrangler tooling (Miniflare 5.20260811.1-alpha, workerd
1.20260811.1). Snowglobe **0.9.0** is installed separately here. Its own
`well-known` resolver and `INVITE_REQUIRED=false` defaults suffice. The patch
adapts only the Groups fixture's alternate HTTPS port support (port probe,
Compose mapping, bootstrap requests and reachability check). No system DNS,
port 443, permanent trust, Chrome or real account is required.

Each invocation creates a short random Compose project, loopback ports,
private PLC, CA, disposable accounts and temporary D1 state. The Node preload
maps only this globe's names to loopback; the HTTPS proxy keeps the original
hostnames and certificate checks. The Worker can contact only the private PLC
and group host via a Miniflare outbound service. It receives no founder or
admin session. The fixture founder uses a generated PDS session and service
auth to create a group and approve the group's OAuth client. This is not a
browser or person-scoped OAuth test.

`SIGINT`/`SIGTERM` and test failures run `down -v` **only for this generated
project**. A teardown failure leaves the printed private directory for repair;
never upload it or run an unrelated project's cleanup. Docker can take several
minutes to start, especially when images are cold.

## Assertions

- Follow `org.atgrp.meta/self` without a delegation. Require a real authority
  STAR, then incremental updates and an unchanged renewal. Validate projected
  `com.atproto.space.policy/self` (the test schema restricts its open union to
  `org.atgrp.policy`), `org.atgrp.config/self` and `org.atgrp.about/self`.
- Dispose workerd and open the same local D1 in a fresh instance. Require an
  identical snapshot with zero outbound requests.
- Make the Space private, write new content, confirm signed-out denial and an
  empty anonymous snapshot, then restore public access with different content.
  Changing `refreshMs` requeues after backoff without modifying the database.
  The host refuses deletion of the fixed meta Space, so recreation is not tested.
- Repeat the change **after the verified public policy read, before forwarding
  `listWriters`**, using the real host for every response. Neither the new private
  record nor a stale edition may be returned. Restore and refresh again.
- Authorize direct anonymous get/list reads. Advance the authority writer and
  refresh the watch. The new snapshot must be readable, but the prior direct
  grant must now deny both methods locally until a fresh authorization succeeds.

## Local evidence (2026-12-12)

On `24cd66f` with the original Groups Snowglobe 0.8.0 fixture the mid-pass
change exposed the new private about value, despite a correct between-pass
denial. On `c6f45dd` with the 0.9.0 setup above all assertions passed, including
the race returning `null` and the subsequent restore. Same group host and PDS
images in both runs. The pinned PDS image contains `@atproto/pds` 0.6.0;
its `_health` version string is `0.4.6000`.

This covers one authority writer and local D1, not production, deployed Workers,
multi-writer recovery, or confidentiality from the PDS/AppView operators.
