# @atmo-dev/contrail-groups

[Atmosphere Groups](https://atgrp.org) (`org.atgrp`) on Contrail Spaces.

**The rule: a group is read from the local index. Its host is asked only to sync and to write.**

A group's roster, roles, rules, Space index, each Space's policy and the group's labels are all records in the group's own Spaces. Contrail Spaces already syncs them. This package reads them where they are stored and decides access from them with the host's own rules, so a normal page makes no request to the group host.

Checked against group host **0.14.0**. Not published yet.

## Two entry points

**`@atmo-dev/contrail-groups/client`** has no index and no database. It is the write side of `@atmo-dev/groups` 0.6.0: joining and leaving, invites, admitting and removing members, roles, rules, the group's about and join policy, creating and changing Spaces, a member's own records in a Space (`createSpaceRepo`), the sign-in scopes, Space addresses, record parsers and the host lookup. Its own Space reader and its live read functions are gone; reads belong to the index. What it still reads from the host is listed under [What stays live](#what-stays-live).

**`@atmo-dev/contrail-groups`** is the index, on top of `@atmo-dev/contrail-spaces`:

- `createGroupsIndex(options)`: the pieces to add to the application's Spaces worker, and the runtime below.
- `open({ userDid, space, delegation })`: may this visitor read this Space now, and as whom.
- `standing`, `info`, `roster`, `groups`: local views.
- `takedowns({ space })` and `withoutTakenDown(records, taken)`: the group's takedowns as a filter.
- `person(client)`, `group(client)`, `repo(client)`: the client's objects, with every write followed by a sync of what it changed. `changed` and `removed` do the same by hand.
- The rules themselves as pure functions: `rolesOf`, `rulesOf`, `canRead`, `canWrite`, `roleGrant`, `actionsFor`, `standingOf`, `takenDown`.

## How read access is decided

1. **One exchange proves a person.** On a person's first visit to a group, `open` exchanges their own delegation for the group's members Space at the host. If the host accepts, that is recorded. The same exchange brings the roster up to date.
2. **After that, access is computed.** For any Space of the group, a proven person may read when the synced roster names them with a role and the Space's synced policy lets one of their roles read (`publicRead` or a grant with `read`). No request is made.
3. **The roster must be fresh.** A computed grant counts only while the members Space was synced within `rosterMaxAgeMs` (default 5 minutes). Past that, `open` refreshes the members Space with the visitor's own delegation before serving anything private. If the host cannot be reached then, nothing private is served.
4. **Content is served as stored.** A content Space older than the window is served from the stored copy and refreshed behind the page.
5. **Everyone else goes to the host.** Someone the roster does not explain (never a member, removed, or holding access the host keeps privately) gets no computed grant. The host is asked with their own delegation, or without one for a public Space.

Only hosts listed in `hosts` take part: a Space of any other host is never accepted by the Space types this package provides.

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
const shown = withoutTakenDown(records, await index.takedowns({ space }));
```

`opened.as` is the person, or undefined for a public read, which names nobody. Pass it to the Spaces runtime and to `info` and `roster`.

`open` does not throw when `delegation` does. A public Space is still served, and a private one comes back with a reason: `reauthorize` when what was thrown carries a 4xx `status` (a missing scope, an expired session), `unavailable` for anything else.

A visit is written down, which is what keeps a group's Spaces in sync for a while, only when someone was let in and the Space's stored policy is a group's. Someone the host refuses does not keep a Space warm, and a Space of the application's own that is passed to `open` stays the application's to renew.

Apply `takedowns` to every list. It reads up to 10,000 of the group's labels per Space; with more than that it hides everything in the Space rather than show something a label it did not read took down.

Writes go through the client. Wrap it once so the index follows:

```ts
const asGroup = index.group(client.group(groupSession));
await asGroup.setMemberRoles(did, ['moderator']); // the roster is synced before this returns
```

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `hosts` | required | Origins of the group hosts the application approved. |
| `rosterMaxAgeMs` | 5 minutes | How old the synced roster may be for a computed grant. Also the default read grant length. |
| `membersWarmMs` | 7 days | How long after the last visit a group's members and meta Spaces are kept in sync with nobody present. Also how long a proof of membership counts without being renewed. |
| `contentWarmMs` | 24 hours | The same for a content Space, from when it was last opened. |
| `delegation` | none | Mints a delegation from a stored session. Without it nothing syncs while nobody is present. |
| `maxSponsors` | 4 | How many people one renewal may try. At most 19. |
| `database` | `DB` | The binding of the database Spaces uses. Three tables are added: `groups_proofs`, `groups_spaces`, `groups_refusals`. |

## Keeping Spaces in sync with nobody present

When a group Space's sync credential runs out, a sponsor's delegation buys the next one. The order is: the group's own session, then admins, then any proven member whose role reads that Space; each only if the application can restore their session. A sponsor the host refuses loses their read grant for the Space and is not computed a grant for it, or asked to pay for it, until the host accepts them there on a visit; the next is tried. Refused for the members Space, they lose their proof for the group. A group session the host refuses for a Space is left alone for 24 hours. Past its warm limit a Space is not renewed: it goes idle, keeps its data, is still served to people the fresh roster lets read it, and wakes on the next visit.

## What stays live

- **Writes.** All of them, through the client.
- **Blobs.** `getSpaceBlob` of the Spaces runtime fetches a file from its writer's host on each call. Nothing is stored. It knows nothing of takedowns: check `takedowns({ space })` for the record a blob belongs to (`hides(uri, repo, cid)`) before serving it, as the host does.
- **Admin views of host-private state.** Join requests and invites are not records in a Space: `listJoinRequests`, `getJoinRequest`, `listInvites`, `listSentInvites`, `getInvites`.
- **Groups a person has not opened here.** `getGroups` (at a host) and `listConfirmedGroups` (from their own PDS). `groups()` of the index only knows groups proven here.
- **`getGroupView`.** The host's own answer about one person, for a first visit before anything is synced.
- **The first visit and every refresh.** One exchange at the host per person per group, then one per roster window while they keep visiting.

## How long something can be shown after access was lost

- **Removed or demoted by this application** (through the wrapped client, or `removed`): at once. `removeMember`, `leaveGroup` and `removed` drop the proof and every grant. `setMemberRoles` syncs the roster and drops the grants the host issued under the old roles, so the new roles decide from the next read. Every write through the wrapped client marks the Space it changed: what was stored before the write does not count as current until a sync that started after it has read the group's own repo to the end. If that sync fails or does not finish, nothing is computed from the old roster and the host is asked instead.
- **Removed or demoted elsewhere:** until the roster syncs, at most `rosterMaxAgeMs` after its last sync. A grant the host issued itself lasts as long (the group Space types' `accessLeaseMs`, capped by the credential's own expiry, 10 minutes at the reference host). The roster's age is measured by one thing only: when Spaces last knew the group's own repo in the members Space read to the end (`getSpaceState().authoritySyncedAt`). A pass that failed, ran out of time, found the repo busy or died does not move that time, however many such passes there are.
- **A Space's policy changed elsewhere** (made private, a role's read taken away): until that Space syncs. For someone the roster still names, that is the content Space's own sync, not the roster window: Spaces syncs it on its schedule, and a visit past the window is still answered from the stored copy while the host is asked behind it. If the host refuses there, or on a visit where it was asked directly, the Space is closed to that person from the next visit until the host accepts them again, whatever is stored, and it is synced at once so no other member is served the old policy. They stay a member of the group here.
- **A record taken down elsewhere:** until the Space holding the label syncs, as above.
- **Records shown are never newer than the last sync.** A page is the stored copy.

## What is not mirrored

The host decides reads from two things that are not records. A group that is switched off serves nothing; here its Spaces are refused at the next sync. And the host keeps read access for single accounts of a Space that was moved to it with its members; those people get no computed grant and are served by the host's own grant instead. In both cases the mirror never says yes where the host says no for longer than a sync.

## Evidence

- Unit tests: the mirrored rules (22), the index against a stand-in runtime (42), the client (227).
- `integration/`: a real group host 0.14.0 and a real PDS on a disposable local network, with the index running in workerd. Standing and read access compared with the host's own answers for an admin, a moderator, a member, a removed member and someone who never joined; role change; policy switch; takedown and reversal; idle and wake; a refused sponsor; the group's own session as sponsor; and a warm read in a fresh isolate that makes no request at all. `pnpm build` at the repository root, then `node run.mjs` there (needs Docker and the host image, see `integration/README.md`).
- Not shown: more than one PDS, a production host, a deployed Worker, Postgres, load, rosters past a few members.
