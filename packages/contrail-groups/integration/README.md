# Integration suite

`@atmo-dev/contrail-groups` against a real group host and a real PDS, on a disposable network on this machine. The network setup (Snowglobe definition, its patch, the group host build) is the one from atmo-groups' `integration/snowglobe`, with two more accounts.

Nothing outside the machine is contacted and nothing on it is changed: each run gets a random name, its own certificate authority and state under `.runs/`, takes free ports, and is removed at the end.

```sh
./group-host/build.sh <group-host checkout>   # once, about 25 minutes; skip if the image exists
pnpm install
(cd ../../.. && pnpm build)
node run.mjs            # needs Docker
node run.mjs --keep     # leave the network up; then --reuse <run>, and --remove to end it
```

## Parts

| Part | Version |
| --- | --- |
| Group host | `bluesky-social/group-host` v0.14.0 with `group-host/private-network.patch`, image `atmo-groups-grouphost:0.14.0-private` |
| PDS | `ghcr.io/bluesky-social/pds@sha256:56a2…2f93` (`@atproto/space` 0.1.0) |
| Snowglobe | `@openmeet/snowglobe` 0.8.0 with `patches/` |
| Index | The built `@atmo-dev/contrail-spaces` and `@atmo-dev/contrail-groups`, bundled into `worker/index.mjs` and run in workerd by `wrangler dev --local` with a local D1 |

## How it is arranged

- **The Worker** (`worker/`) is the application under test. It has no sessions. It asks the suite's own small server for delegation tokens, which stands in for an application's session store, and it writes down every request it makes, so the suite can ask what a page cost.
- **The suite** (`suite.test.mjs`) is the people. It signs five accounts in with their passwords, signs in as the group through the host's real OAuth flow (the admin's approval is made with the host's own `approveAuthorization`), writes with the built client, and asks the host itself what it would answer: `getGroup` for standing, `authorizeSpaceSync` with the person's own delegation for read access, and the host's own listing for takedowns.
- Time is moved by editing rows through the Worker's `/sql` route (a credential deleted, a visit or a sync made old). That route exists only in this fixture.

## What it shows

The disposable suite checks:

- A person proves read access to members and then each exact Space. Reuse requires compatible policy and role evidence.
- Standing (member, roles, actions) and read access for four Spaces equal the host's answers for an admin, a moderator, a member, a removed member and someone who never joined. For members the computed answer alone equals the host's and costs no request.
- A warm read after restarting the Worker (a fresh isolate on the same database) makes no request to anything.
- An external removal synced before local lease expiry blocks the removed reader.
- Simulating a move to a second approved origin via `hostFor` during sync quarantines the other Spaces too, across restarts. This is not a real DID migration.
- A roster past the window is refreshed with the visitor's delegation first; without a delegation nothing private is served.
- A role change, a policy switched to public and back, a takedown of a record and of an account and their reversal.
- A Space past its warm limit goes idle, is still served, and wakes behind the next visit.
- A sponsor the host refuses for a Space is no longer served it or asked to pay for it, stays in the group until the roster or the host says otherwise, and the next one pays; the group's own session pays first when there is one.

## What it does not show

One PDS, so no member's records are read from another server. The client's write wrappers (`person`, `group`, `repo`) are not used here: the suite holds the sessions in Node and tells the index with `changed` and `removed`. No browser sign-in with scoped consent (atmo-groups' own suite covers the scopes). No cron trigger: a due sync is run by calling `syncSpace`.
