# @atmo-dev/contrail-groups

Read `org.atgrp` groups from a private [Contrail Spaces](https://www.npmjs.com/package/@atmo-dev/contrail-spaces) index. Use `@atmo-dev/groups` directly for writes, invitations and join requests.

```sh
pnpm add @atmo-dev/contrail@^0.42 @atmo-dev/contrail-spaces@^0.9 @atmo-dev/contrail-groups@^0.2 @atmo-dev/groups@^0.6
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

## Upgrade

Use D1 or SQLite for Groups. Spaces 0.8 uses writer format v4. Upgrading to Spaces 0.9 requires a new private v5 database and reauthorization of each Space. Follow the [Spaces cutover and retention rules](https://github.com/flo-bit/contrail/tree/main/packages/contrail-spaces#upgrade-to-09). Replace the old `/client` import with `@atmo-dev/groups`, use `roster()` for roles and `takedowns: true` on `read()` for moderation.
