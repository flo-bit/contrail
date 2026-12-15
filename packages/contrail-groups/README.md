# @atmo-dev/contrail-groups

[Atmosphere Groups](https://atgrp.org) (`org.atgrp`) on Contrail Spaces.

**The rule: a group is read from the local index. Its host is asked only to sync and to write.**

A group's roster, roles, rules, Space index, each Space's policy and the group's labels are all records in the group's own Spaces. Contrail Spaces already syncs them. This package reads them where they are stored and decides access from them with the host's own rules, so a normal page makes no request to the group host.

Checked against group host **0.14.0**. Needs `@atmo-dev/contrail-spaces` 0.7.0 or later (an optional peer: the `/client` entry works without it).

## Two entry points

**`@atmo-dev/contrail-groups/client`** has no index and no database. It is the write side of `@atmo-dev/groups` 0.6.0: joining and leaving, invites, admitting and removing members, roles, rules, the group's about and join policy, creating and changing Spaces, a member's own records in a Space (`createSpaceRepo`), the sign-in scopes, Space addresses, record parsers and the host lookup. Its own Space reader and its live read functions are gone; reads belong to the index. What it still reads from the host is listed under [What stays live](#what-stays-live).

**`@atmo-dev/contrail-groups`** is the index, on top of `@atmo-dev/contrail-spaces`:

- `createGroupsIndex(options)`: the pieces to add to the application's Spaces worker, and the runtime below.
- `open({ userDid, space, delegation })`: may this visitor read this Space now, and as whom. With `policy: true` also the Space's published policy record.
- `standing`, `info`, `roster`, `roles`, `groups`: local views.
- `takedowns({ space })` and `withoutTakenDown(records, taken)`: the group's takedowns as a filter.
- `person(client)`, `group(client)`, `repo(client)`: the client's objects, with every write followed by a sync of what it changed. `changed` and `removed` do the same by hand.
- The rules themselves as pure functions: `rolesOf`, `rulesOf`, `canRead`, `canWrite`, `roleGrant`, `actionsFor`, `standingOf`, `takenDown`.

## How read access is decided

1. **Prove the exact Space.** On a person's first visit, `open` asks the approved host for the members Space, then for the requested Space if different. Supply the visitor's delegation for both. Another member's successful sync proves nothing about this visitor. Use `open`, not a bare `spaces.authorizeSpace`, to establish a Groups reader.
2. **Reuse only compatible evidence.** A warm read needs the same person's exact acceptance, the same members and target Space generations, roles and policy CID, and a fresh roster that still permits the read. A new combination needs host acceptance even when both copies are recent. A live lease cannot override a changed roster, dirty policy, refusal or removal. Only a personal, exact, live host grant can support an imported exception not explained by the roster.
3. **The roster must be fresh.** A computed grant counts only while the members Space was synced within `rosterMaxAgeMs` (default 5 minutes). Past that, `open` refreshes the members Space with the visitor's own delegation before serving anything private. If the host cannot be reached then, nothing private is served.
4. **Content is served as stored.** A content Space older than the window is served from the stored copy and refreshed behind the page.
5. **Everyone else goes to the host.** Someone the roster does not explain (never a member, removed, or holding access the host keeps privately) gets no computed grant. The host is asked with their own delegation, or without one for a public Space.

Only origins in `hosts` take part. The first approved origin resolved for a group is pinned in the private database. Observing another origin during sync or authorization quarantines the entire group, including owner and anonymous reads, across restarts. Revalidate the group and provision a fresh projection to move it. This is not a migration mechanism. Keep the known group Space types on the hooks supplied by `extend` and `contentType`; the app's own `localAccess` cannot override those decisions.

## Wiring

```ts
import { createSpacesWorker } from '@atmo-dev/contrail-spaces/worker';
import { getDelegationToken } from '@atmo-dev/contrail-spaces/consumer';
import { createGroupsIndex, withoutTakenDown } from '@atmo-dev/contrail-groups';

const groups = createGroupsIndex({
  hosts: ['https://groups.example'],
  // A delegation from a session the application can restore, for a member
  // or for the group itself (did === group). Null when it holds none.
  delegation: async ({ did, space }, { env }) => {
    const session = await restoreSession(env, did).catch(() => null);
    return session ? getDelegationToken(session, space) : null;
  },
});

const spaces = createSpacesWorker(
  groups.extend({
    projection: { namespace: 'app.example', collections: { post: { collection: POST, validate: true } } },
    lexicons: [postLexicon],
    service: { endpoint: 'https://app.example', audience: 'did:web:app.example#spaces' },
    // The application's own kind of group Space: its collections, plus the
    // policy and labels every group Space carries.
    spaceTypes: { 'app.example.forum': groups.contentType([POST]) },
  }),
);
groups.attach(spaces);
```

`extend` adds the group collections and schemas, the `org.atgrp.meta` and `org.atgrp.members` Space types, computed read access (`localAccess`), and, when `delegation` is set, credential renewal (`renewCredential`, `renewCredentialAttempts`). The group Space types, `contentType(...)` included, carry their own `accessLeaseMs` equal to the roster window; the application's `accessLeaseMs` is not touched and keeps applying to its other Spaces. An application's own `localAccess` and `renewCredential` still run for Spaces that are not a group's.

On a page:

```ts
const index = groups.integrated(env, ctx);
const opened = await index.open({
  userDid: session?.did,
  space,
  delegation: session ? (target) => getDelegationToken(session, target) : undefined,
});
if (!opened.read) return notAllowed(opened.reason); // refused, reauthorize, unavailable

const runtime = spaces.integrated(env, ctx);
const { records } = await runtime.listSpaceRecords({ userDid: opened.as, space, collection: POST });
const shown = withoutTakenDown(records, await index.takedowns({ space, signedOut: !session }));
```

`opened.as` is the person, or undefined for a public read, which names nobody. Pass it to the Spaces runtime and to `info` and `roster`.

`open` does not throw when `delegation` does. A public Space is still served, and a private one comes back with a reason: `reauthorize` when what was thrown carries a 4xx `status` (a missing scope, an expired session), `unavailable` for anything else.

A visit is written down, which is what keeps a group's Spaces in sync for a while, only when someone was let in and the Space's stored policy is a group's. Someone the host refuses does not keep a Space warm, and a Space of the application's own that is passed to `open` stays the application's to renew.

A page that reads the Space more than once should do it in one `runtime.readSpace({ userDid: opened.as, space }, async (reader) => ...)`: the person is authorized once before the reads and once after them, instead of once per list, and nothing is returned if the answer changed in between. `roster` and `info` are each one such session.

`open({ ..., policy: true })` also returns `opened.policy`, the Space's stored `com.atproto.space.policy` record, read between the two authorizations of one session. An application that checks the policy itself (which role reads, which writes) should take it from there rather than read the record again as the person. `roles({ userDid, group })` returns the group's role records alone, as one authorized list; use it instead of `roster` when the members are not needed.

Apply `takedowns` to every list. It reads up to 10,000 labels per Space. An incomplete list or failed read hides everything or fails the request. Only set `signedOut: true` for anonymous visitors when deliberately skipping members-Space account labels; Space labels still apply.

Writes go through the client. Wrap it once so the index follows:

```ts
const asGroup = index.group(client.group(groupSession));
await asGroup.setMemberRoles(did, ['moderator']); // the roster is synced before this returns
```

## What a read costs the database

Counted over the real Spaces runtime in `tests/call-ceilings.test.ts`, as executed calls (statements are the same number: reads are not batched). "Copy unused" is a Space whose freshness copy in `groups_spaces` is absent or stale.

| Call, for a member | Copy current | Copy unused |
| --- | ---: | ---: |
| `spaces.getAccess`, `open` of the members Space | 9, 10 | 9, 10 |
| `spaces.getAccess`, `open` of a content Space | 11, 12 | 12, 16 |
| `spaces.listSpaceRecords`, one page | 13 | 14 |
| `spaces.getSpaceRecords` (authorized twice) | 23 | 25 |
| `spaces.readSpace` with n reads | 22 + n | 24 + n |
| `open` with `policy: true` | 24 | 29 |
| `standing`, `roles` | 8, 11 | 9, 11 |
| `roster`, `info` | 23, 25 | 23, 27 |
| The same reads as the group itself | 3 to 6 | 3 to 6 |
| Without a person, a public Space: `getAccess`, one list page, a session of n reads | 3, 7, 6 + n | 3, 7, 6 + n |

A new isolate adds two calls (one existence check by Spaces, one batch of seven `IF NOT EXISTS` statements here). The numbers are ceilings in that test, with the checks they pay for in `tests/read-sessions.test.ts`; lower them only with a measurement, never by dropping a check. Each decision made from stored records includes one statement that no Space it read from was rewritten meanwhile (two for a read that authorizes twice).

## One release in a fixed number of calls (`read`)

The calls above decide one thing each, so a page that needs standing, a policy, takedowns and two lists pays for each of them again. `read` loads what one release to one person needs together and decides once before reading and once, from a new snapshot, before returning:

```ts
const found = await groups.read({
  userDid, group, space,
  lists: [{ collection: POST, limit: 100 }, { collection: LIKE, limit: 100 }],
  takedowns: true,
  gate: (view) => view.standing.fresh && view.standing.member,
  delegation, // optional: for upkeep behind the answer, as `open` takes it
});
if (found.read) show(found.view.standing, found.lists);
```

- **Three database calls, four with `takedowns`**, whatever the roster's size, plus one for each further wave of pages. Each call is one `spaces.snapshot`: on D1 a single batch of 3 to 8 statements, on the SQLite adapter one read transaction (`readBatch`, `@atmo-dev/contrail` 0.42.0 or later; with an older core the answer there is `unsupported`). Measured on the local workerd D1 binding in `tests/bounded-read-d1.test.ts`: a Posts page (two lists, takedowns) is 4 calls, 22 statements and 93 rows read at 10 and at 10,000 members, where the calls above take 86; a review of a group-owned store (a view, then three lists) is 5 calls where they take 49.
- **The decision is `open`'s own.** `src/decision.ts` holds the rule as pure functions (the evidence, the acceptance, the proof and roster windows); `open` and `read` both call them, on facts loaded one by one and all at once. The person must hold the members Space and the target. The gate is the application's own rule on top, from typed facts (`view.standing`, `view.roles`, both stored policies, freshness, credential and writer health, and the rows of its own `also` statements); it is called for both admissions, the second time as the last thing before the result.
- **Nothing read under one set of facts is released under another.** The closing admission must show the same generations, writer clocks and rewrite counts for both Spaces, the same decision evidence, the same personal grants and revocation counts, and pass the gate. Each admission is decided at the time its snapshot came back, not when it was asked for: a personal grant or credential that ran out in between is absent from the decision, the fences and the gate's `view` (`lease: null`, `credentialExpiresAt: null`). A host's own exception, which rests on that grant alone, is therefore `closed` from the moment the grant ends, in a closing admission and in a `confirmRevision` too. A member with a proof of their own does not need the grant, but a grant that ends between two admissions is a change like any other and costs them that one read. Every snapshot of pages carries the fences too. A writer clock that moved (someone posted, a label, a role) is read again from scratch, once; a second time the answer is `unavailable`.
- Compare `revision` before combining continuation rounds. After asynchronous enrichment, pass the same person, Space, gate, `also` statements and `cleanMeta` setting with `confirmRevision: result.revision`, no lists and no takedowns. This checks the current authorization and the exact prior revision in one new snapshot. Discard the buffered response on any failure. A revision is server-only and grants nothing.
- **It asks no host, writes nothing and repairs nothing.** `{ read: false, reason: "closed" }` means the read is not provable from what is stored: run `open` (which may ask the host) and call `read` again. `unavailable` means nothing can be released now. `unsupported` means the database or a Space type cannot be read this way and nothing was decided; only then are the other readers the ones to use. Never serve a `closed` or `unavailable` read some other way.
- **Upkeep is `open`'s, behind the answer**: when the visit is due to be written down (once a minute) or the target is past its window, `read` hands `open` to `waitUntil` after answering. With `upkeep: false` it does not, and `due` (for the Space read and for the members Space) tells the application what is: for a read that must not count as a visit to the Space.
- **A store only the group reads** (`ownTypes` in `createGroupsIndex`, for example a report inbox): the person is decided for the members Space alone, must be a member with fresh standing, and the application's gate answers for the rest; the pages are then read as the group. A type not registered there is never read as the group. **`gate` is required for these reads**, a `confirmRevision` included: the index decides nothing about the target itself, so a call without one throws a `TypeError` before reading anything, instead of serving the store to every member. An application that does mean every member with fresh standing passes `gate: () => true`.
- Lists page by an exact seek, so a page costs what it returns however many records share a time. At most 200 role definitions are decided on and at most 10,000 labels per Space read; past either the answer is `unavailable`, never a decision on part of them. One read runs at most 100 statements in 30 seconds.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `hosts` | required | Origins of the group hosts the application approved. |
| `rosterMaxAgeMs` | 5 minutes | How old the synced roster may be for a computed grant. Also the default read grant length. |
| `membersWarmMs` | 7 days | How long after the last visit a group's members and meta Spaces are kept in sync with nobody present. Also how long a proof of membership counts without being renewed. |
| `contentWarmMs` | 24 hours | The same for a content Space, from when it was last opened. |
| `delegation` | none | Mints a delegation from a stored session. Without it nothing syncs while nobody is present. |
| `maxSponsors` | 4 | How many people one renewal may try. At most 19. |
| `database` | `DB` | The shared private binding. Groups adds `groups_proofs`, `groups_acceptances`, `groups_hosts`, `groups_spaces`, `groups_refusals`. |

## Keeping Spaces in sync with nobody present

When a group Space's sync credential runs out, a sponsor's delegation buys the next one. The order is: the group's own session, then admins, then any proven member whose role reads that Space; each only if the application can restore their session. A sponsor the host refuses loses their read grant for the Space and is not computed a grant for it, or asked to pay for it, until the host accepts them there on a visit; the next is tried. Refused for the members Space, they lose their proof for the group. A group session the host refuses for a Space is left alone for 24 hours. Past its warm limit a Space is not renewed: it goes idle, keeps its data, is still served to people the fresh roster lets read it, and wakes on the next visit.

## What stays live

- **Writes.** All of them, through the client.
- **Blobs.** `getSpaceBlob` of the Spaces runtime fetches a file from its writer's host on each call. Nothing is stored. It knows nothing of takedowns: check `takedowns({ space })` for the record a blob belongs to (`hides(uri, repo, cid)`) before serving it, as the host does.
- **Admin views of host-private state.** Join requests and invites are not records in a Space: `listJoinRequests`, `getJoinRequest`, `listInvites`, `listSentInvites`, `getInvites`.
- **Groups a person has not opened here.** `getGroups` (at a host) and `listConfirmedGroups` (from their own PDS). `groups()` of the index only knows groups proven here.
- **`getGroupView`.** The host's own answer about one person, for a first visit before anything is synced.
- **The first visit and every refresh.** One exact acceptance per person and Space, again on incompatible changes, plus roster and content refreshes as needed.

## How long something can be shown after access was lost

- **Removed or demoted by this application:** `removeMember`, `leaveGroup` and `removed` fence old and in-flight proofs before revoking leases. `removed` rejects on invalidation failure. A wrapped write that succeeded at the host but failed its local hook throws `GroupInvalidationError` (`writeAccepted: true`): retry invalidation, not the write. If the private database cannot persist the fence, stop serving affected reads until repaired. Roster and policy writes through the wrapper mark the Space dirty. Until a certified sync started strictly after the write, the old copy cannot grant a read, even at a millisecond tie. Content-only repo nudges remain best effort.
- **Removed or demoted elsewhere:** until the roster syncs, at most `rosterMaxAgeMs` after its last sync. A grant the host issued itself lasts as long (the group Space types' `accessLeaseMs`, capped by the credential's own expiry, 10 minutes at the reference host). The roster's age is measured by one thing only: when Spaces last knew the group's own repo in the members Space read to the end (`getSpaceState().authoritySyncedAt`). A pass that failed, ran out of time, found the repo busy or died does not move that time, however many such passes there are.
- **A Space's policy changed elsewhere** (made private, a role's read taken away): until that Space syncs. For someone the roster still names, that is the content Space's own sync, not the roster window: Spaces syncs it on its schedule, and a visit past the window is still answered from the stored copy while the host is asked behind it. If the host refuses there, or on a visit where it was asked directly, the Space is closed to that person from the next visit until the host accepts them again, whatever is stored, and it is synced at once so no other member is served the old policy. They stay a member of the group here.
- **A record taken down elsewhere:** until the Space holding the label syncs, as above.
- **Records shown are never newer than the last sync.** A page is the stored copy.

## What is not mirrored

The host decides reads from two things that are not records. A group that is switched off serves nothing; here its Spaces are refused at the next sync. And the host keeps read access for single accounts of a Space that was moved to it with its members; those people get no computed grant and are served by the host's own grant instead. In both cases the mirror never says yes where the host says no for longer than a sync.

## Versions and upgrading

The index needs `@atmo-dev/contrail-spaces` 0.7.0 or later. Spaces 0.6.0 and earlier lack the hooks this package uses and keep a different storage layout; never combine them with it. On D1, `@atmo-dev/contrail` 0.40.1 or later is enough. On the SQLite adapter (Node, tests) `read` needs core 0.42.0 for `readBatch`; with an older core it answers `unsupported` and decides nothing.

Use a new private projection database for Spaces and Groups together. Old timestamps, proofs, leases and cursors are not convertible to positive evidence. Reconnect and verify cold access before serving. Keep login/session storage, keys and delivery ledgers separate and intact. Retention and deletion of old copies, proofs and denials remain application responsibilities. There is no new inactivity purge or 30-day scheduler cutoff here.

To try a build before it is released, pack the three packages together from the Contrail root, core first, into an empty folder:

```sh
out=$(mktemp -d)
for pkg in contrail contrail-spaces contrail-groups; do
  pnpm --dir "packages/$pkg" build && pnpm --dir "packages/$pkg" pack --pack-destination "$out" || exit 1
done
ls "$out"
```

In the consumer replace all three archives together, regenerate the lockfile with its own pinned pnpm and existing lexicon constraints, and verify a frozen install resolves to these exact builds. Recheck both package entries, a cold denial, a warm read with the network blocked and removal before rollout. Select such builds by hash, never by version string: a local pack can carry a version number that is also on the registry with different code.

## Evidence

- Unit tests: mirrored rules, index against a stand-in runtime, and client. `tests/read-sessions.test.ts` and `tests/call-ceilings.test.ts` run the index over the real Spaces runtime and a real SQLite database, with only the host stood in: changes landing in the middle of a read, and what each read executes.
- `integration/`: a real group host 0.14.0 and a real PDS on a disposable local network, with the index running in workerd. Standing and read access compared with the host's own answers for an admin, a moderator, a member, a removed member and someone who never joined; role change; policy switch; takedown and reversal; idle and wake; a refused sponsor; the group's own session as sponsor; and a warm read in a fresh isolate that makes no request at all. `pnpm build` at the repository root, then `node run.mjs` there (needs Docker and the host image, see `integration/README.md`).
- Not shown: more than one PDS, a production host, a deployed Worker, Postgres, load, rosters past a few members.
