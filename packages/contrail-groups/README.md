# @atmo-dev/contrail-groups

Read `org.atgrp` groups from a private [Contrail Spaces](https://www.npmjs.com/package/@atmo-dev/contrail-spaces) index. Use `@atmo-dev/groups` directly for writes, invitations and join requests.

```sh
pnpm add @atmo-dev/contrail@^0.42 @atmo-dev/contrail-spaces@^0.9 @atmo-dev/contrail-groups@^0.3 @atmo-dev/groups@^0.6
```

Use the Spaces `DB` and `SPACES_CREDENTIAL_ENCRYPTION_KEY` bindings. Replace the host with an approved origin. Pass the group DID and the current visitor's server-side OAuth session with members read permission.

```js
import { createGroupsIndex } from '@atmo-dev/contrail-groups';
import { createSpacesWorker } from '@atmo-dev/contrail-spaces/worker';
import { getDelegationToken } from '@atmo-dev/contrail-spaces/consumer';
import { membersSpaceUri } from '@atmo-dev/groups';

const groups = createGroupsIndex({ hosts: ['https://groups.example'] });
const worker = createSpacesWorker(groups.extend({
  projection: { namespace: 'com.example', profiles: [], collections: {} },
  spaceTypes: {},
}));
groups.attach(worker);

export async function membership(env, ctx, session, group) {
  const index = groups.integrated(env, ctx);
  const userDid = session.did;
  const opened = await index.open({ userDid, space: membersSpaceUri(group),
    delegation: target => getDelegationToken(session, target) });
  if (!opened.read) return null;
  const status = await index.standing({ userDid, group });
  return status?.fresh ? status : null;
}
```

## Content and recovery

- Membership alone never authorizes content. Add your Lexicons, collections and `groups.contentType([collection])` under the Space type. Open the exact Space, then call `index.read({ userDid, group, space, takedowns: true, lists: [{ collection, limit: 20 }] })`. Serve records only if `read` is true. Match revisions before joining pages and check visible citations before serving blobs. [Calendar example](https://github.com/flo-bit/contrail/blob/main/packages/contrail-groups/examples/upcoming.ts).
- The index stores host pins, membership proofs, exact acceptances and refusals. `rosterMaxAgeMs` defaults to one hour from observation, not last use. Access can expire earlier. A sync credential may lapse independently. External removals and moderation changes can lag, even for new content. Known denials take effect immediately.
- To renew prior access to several channels, pass only session-authorized targets in `index.renew({ userDid, group, origin, spaces, getGroupView })`. Return the visitor’s **full, unfiltered** group view from `getGroupView`. Omitting a channel can revoke its cached access.
- Recover on demand with the active visitor only. No session pool or scheduled group renewal. Withhold on outage, stale evidence, host change or `unsupported`. Never fall back to anonymous access on a failed member read.
- After a personal write, `index.changed({ group, space, repo: userDid, delegation })` attempts read-back. Call `index.removed({ userDid, group })` on removal. Block affected reads until invalidation succeeds. `GroupInvalidationError.writeAccepted` means repair local state, **never replay the write**.

## Public directory

List and search the groups anyone can read, without opening each one on every page. Take candidate DIDs from your own index of `org.atgrp.declaration` records (a different database from this private one) and read their public profile on a schedule. Only the meta Space is read, without a person: no member data, no private Space.

```js
const groups = createGroupsIndex({ hosts: ['https://groups.example'], directory: true });
// ...
const index = groups.integrated(env, ctx);
const now = Date.now(); // before reading the app's public index
const dids = await visibleDeclarationDids();
await index.refreshPublic({ groups: dids, now, limit: 1 });  // scheduled
const { groups: found, cursor } = await index.listPublic({ query: 'riders', limit: 20 });
```

- `directory: true` turns it on, in every place the index is made: until then `refreshPublic`, `listPublic`, `unlistPublic` and `updatePublicRanks` throw, no table is made, and `changed` and `open` do no directory work at all. With it on, `changed` on a meta Space and an anonymous `open` of one the host refuses each add one write, so that the directory hears of them.
- `refreshPublic({ groups?, limit?, force?, now? })` opens at most `limit` (default 1) of the groups that are new, marked stale, or read more than half of `directoryMaxAgeMs` ago, and returns `{ listed, closed, failed, reasons, fresh, deferred, backedOff }`. One group's failure never fails the others, and `reasons` says why each in `failed` failed. A failed group keeps what it had, and waits before it is asked again (an hour after the first failure, then longer, up to 25 hours), so that one that keeps failing does not take the place of the rest: `backedOff` lists those that wait, and `force` does not skip the wait. A row that could not be stored is a failure of its group only. Without `groups` it takes previously nominated groups pinned to your approved hosts, not groups merely visited or edited. `force` includes recent profiles too.
- When sharing a store, give each index only the hosts it may contact. Pass candidates for those hosts, not every DID on the firehose. A host outside this set counts as closed for that index without erasing another index's profile or imposing a retry delay. For a combined page, list with the current set of approved hosts.
- Your app decides which declarations are visible, including moderation in the public index. Pass only visible DIDs. Omitting a DID from a batch does not remove it. Call `await index.unlistPublic({ group: did })` when its declaration disappears or is hidden. This clears the profile and blocks automatic refresh, even after `changed`. Supply the DID explicitly in a later refresh if the declaration returns. Capture `now` before reading declarations so a concurrent withdrawal wins. A superseded nomination can appear in `deferred`; fetch fresh declarations before retrying. Reusing an old list with a new timestamp is a new nomination. For small pages without removal notifications, restrict `listPublic` to up to 100 currently visible DIDs.
- `listPublic({ query?, limit?, cursor?, groups?, order? })` is one query by name (or by the application's ranks, below), with name or description containing every word of `query` (at most 8 words and 200 characters; more throws a `TypeError`). The default page size is 20, or all requested `groups` (up to 100 DIDs). Each group has `did`, `name`, `description`, `website`, `avatar` (a blob reference), `joinPolicy`, `space` and `checkedAt`. It always uses the real clock. A listing is not a blob grant: call `open({ space })` anonymously, recheck visibility and moderation, then serve the avatar with the anonymous Spaces blob read.
- **The application's order.** `listPublic({ order: 'rank' })` lists first the groups the application gave a rank, highest first, then the rest; by name, then DID, within one rank and among the rest. Set ranks with `updatePublicRanks([{ did, rank }])`: at most 500 groups per call, each once, in one call to the database. It changes only the groups named; `rank: null` clears one. A rank is any finite number, kept exactly as given (a double; `-0` is stored as `0`); the application decides what it means, for example a score it computes from each group's recent public activity and its size. Anyone can learn a rank: from the order, and from the cursor, which holds the last rank on the page. Put nothing private in it. Ranks live in `groups_directory_rank`. Contrail does not recompute them and there is no read-back: a rank stays until the application changes or clears it, so the order is as fresh as its last call, and a stale rank still sorts where it was. Whenever the application recomputes its ranks, send them again for all its groups and clear (`null`) the ones that dropped out. A rank only orders a group that is listed anyway: one for a group that is not public, unlisted, at another host or unknown lists nothing. Unlisting keeps the rank, unused; clear it with `null` if it should not return with the group. Still one query per page, with a cursor that holds the order (a cursor of one order is refused by the other). Unlike name order, each ranked page reads every listed group that matches and sorts them, so its cost grows with the directory; on a large directory narrow it with `groups` or `query`.
- A group is listed only while its meta Space is verified public, at a host in `hosts`, with a name, and nothing it published for this (its profile, its config or the group's account) is marked by its own `!takedown` or `!hide` labels in that Space (the members Space's labels are not public). `!hide` keeps a group out of the list only; `read` and `open` still serve what it marks, as the group host does. The next refresh without the label can list the group again. A group leaves the list when found otherwise by `refreshPublic`, by an anonymous `open` of its meta Space, when its host changes, while the application's own write to it is unverified, and after `changed` until it is read again. Local paused, hidden or nonpublic Spaces and revoked anonymous grants are also withheld. After an edit, schedule a fresh `refreshPublic` with the still-visible DID to show changes sooner. Anything else leaves it after `directoryMaxAgeMs` (default and maximum one day).
- **Revocation window.** A host-side close that this application never hears about (no `open`, no `refreshPublic` that finds it) leaves the group listed for up to `directoryMaxAgeMs` after the last read that saw it public, and that read may have been served from a public grant the host gave up to `rosterMaxAgeMs` (default one hour) earlier: up to the sum after the host closed it. An outage keeps rows on purpose: a failed read changes nothing. If a closure must show sooner, lower `directoryMaxAgeMs` (and `rosterMaxAgeMs`); `force` does not help while a grant is current.
- Profiles are kept in `groups_directory` (ranks in `groups_directory_rank`), in this private database, created on first use once the directory is on. They are never written to your public index. "Closed" in a result means not publicly readable: closed, or concealed from anyone without an account.
- Cost: `refreshPublic` spends about 11 queries per group (10 if its public grant is current), one to choose and one batch to write (failures and backoff included), plus what Spaces spends syncing the group (23 to 41 queries and 5 or 6 host requests measured); a read the host accepted and the stored copy then refused costs one more. Size `limit` to your plan: on Cloudflare's Free plan (50 queries) use 1. `updatePublicRanks` is one batch: a statement for each 50 ranks set, and one for those cleared. `listPublic` is one query. By name it reads about one page of rows; with `order: 'rank'` it reads and sorts every listed group that matches, so that cost grows with the directory (narrow it with `groups` or `query`).

## Admission checks

Call `await index.ready()` before setting up application tables on the same database. It validates Spaces storage before creating Groups tables, and can be retried after a transient failure. The pin hooks deny access before validation. With Spaces 0.9.1 or later, the hooks also recognize initialization by the attached Spaces worker alone, including standalone sync. With older workers or wrappers without `storageReady`, initialize Groups first on the same binding.

Use `also` and a synchronous `gate` to check those tables in the admission transaction. A closed read with `gateRejected: true` means the gate vetoed it. Keep this signal server-side. Do not repair a veto. Without the flag the gate may never have run: check pending operations and session consent before attempting any repair, then read again.

After asynchronous work, `await index.recheck(snapshot)` repeats admission for the original viewer and Space with the original `also`, `gate` and `cleanMeta`, without fetching payload or label lists. Pass the original successful result to the same runtime; copies and foreign results return `closed`. The opaque revision covers the viewer, projection clocks, decision evidence, lease identities and revocation counters. Even on unchanged content, a replacement grant changes the revision. Only `same` confirms admission on that revision. Discard the old result on `changed`, `closed`, `unavailable`, `unsupported` or error. This does not revalidate the application session or consent.

`open` and `refresh` now report a mint-time 4xx `SpaceNotFound` as `reason: 'unavailable', delegation: 'concealed'` instead of `reauthorize` (408 and 429 remain ordinary outages). Otherwise, structured mint failures take precedence over a generic 4xx: only a `reauthorize` kind or outcome requests sign-in. Check concealment before generic outage handling. It proves neither membership nor refusal and must not trigger sign-in or public fallback. Only a host refusal can invalidate proof or record a refusal during the exchange.

## Upgrade

Use D1 or SQLite for Groups. Spaces 0.8 uses writer format v4. Upgrading to Spaces 0.9 requires a new private v5 database and reauthorization of each Space. Follow the [Spaces cutover and retention rules](https://github.com/flo-bit/contrail/tree/main/packages/contrail-spaces#upgrade-to-09). Replace the old `/client` import with `@atmo-dev/groups`, use `roster()` for roles and `takedowns: true` on `read()` for moderation.
