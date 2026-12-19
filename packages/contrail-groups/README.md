# @atmo-dev/contrail-groups

Read `org.atgrp` groups from a private [Contrail Spaces](https://www.npmjs.com/package/@atmo-dev/contrail-spaces) index. Use `@atmo-dev/groups` directly for writes, invitations and join requests.

```sh
pnpm add @atmo-dev/contrail@^0.42 @atmo-dev/contrail-spaces@^0.8 @atmo-dev/contrail-groups@^0.2 @atmo-dev/groups@^0.6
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
const index = groups.integrated(env, ctx);
await index.refreshPublic({ groups: dids, limit: 1 });  // scheduled
const { groups: found, cursor } = await index.listPublic({ query: 'riders', limit: 20 });
```

- `refreshPublic({ groups?, limit?, force?, now? })` opens at most `limit` (default 1) of the groups that are new, marked stale, or read more than half of `directoryMaxAgeMs` ago, and returns `{ listed, closed, failed, fresh, deferred }`. One group's failure never fails the others; a failed group keeps what it had. Without `groups` it takes known groups that are due.
- `listPublic({ query?, limit?, cursor? })` is one query by name, with name or description containing every word of `query`. Each group has `did`, `name`, `description`, `website`, `avatar` (a blob reference: serve it from `space` with the Spaces blob read as a public read), `joinPolicy`, `space` and `checkedAt`.
- A group is listed only while its meta Space is verified public, at a host in `hosts`, with a name, and nothing it published for this is taken down by its own labels in that Space (the members Space's labels are not public). It leaves the list when found otherwise by `refreshPublic`, by an anonymous `open` of its meta Space, when its host changes, while the application's own write to it is unverified, and after `changed` until it is read again. Anything else leaves it after `directoryMaxAgeMs` (default one day).
- Profiles are kept in `groups_directory`, in this private database, created on first use. They are never written to your public index.
- Cost: `refreshPublic` spends about 11 queries per group (10 if its public grant is current), one to choose and one batch to write, plus what Spaces spends syncing the group (23 to 41 queries and 5 or 6 host requests measured). Size `limit` to your plan: on Cloudflare's Free plan (50 queries) use 1. `listPublic` is one query.

## Upgrade

Use Groups 0.2 with Spaces 0.8 and a new private v4 database. Follow the [Spaces cutover and retention rules](https://github.com/flo-bit/contrail/tree/main/packages/contrail-spaces#upgrade-to-08). Replace the old `/client` import with `@atmo-dev/groups`, use `roster()` for roles and `takedowns: true` on `read()` for moderation.
