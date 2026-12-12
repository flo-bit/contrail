import assert from 'node:assert/strict';
import { makeRuntime } from './runtime.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.WATCH_GROUPS;
const { account, signIn, signInAsGroup, createGroup, hostUrl, plcUrl, routed, domain, random } =
  await import(pathToFileURL(join(root, 'integration/snowglobe/network.mjs')));
const groups = await import(pathToFileURL(join(root, 'dist/index.js')));
assert.equal(domain, process.env.WATCH_DOMAIN);
const api = groups.createGroups({ fetch: routed, plcUrl, dohUrl: null });
async function main() {
  const founder = await signIn(account('ALICE'));
  const host = await api.hostInfo(hostUrl);
  assert.equal((await (await routed(`${hostUrl}/xrpc/_health`)).json()).version, '0.14.0');
  const { did } = await createGroup(founder, host.did, {
    handle: `watch${random()}.${new URL(hostUrl).hostname}`, displayName: 'Watch', joinPolicy: 'approval',
  });
  const session = await signInAsGroup({
    groupDid: did, member: founder, hostDid: host.did,
    scope: ['atproto', groups.GROUP_META_READ_SCOPE, groups.GROUP_MANAGE_ADMIN_SCOPE,
      groups.GROUP_SPACES_UPDATE_SCOPE, groups.GROUP_SPACES_CREATE_DELETE_SCOPE].join(' '),
  });
  const owner = api.group(session, { origin: hostUrl });
  const meta = await owner.readMeta();
  assert.equal(meta.publicRead, true);
  console.log('Created public group on 0.14.0 with a PDS founder');
  const space = `at:space/${did}/org.atgrp.meta/self`;
  const worker = await makeRuntime({ did, host: hostUrl, plcUrl, routed });
  async function refresh(description, joinPolicy, follow) {
    const snapshot = await worker.run({ refresh: true, follow });
    assert.ok(worker.calls.includes('authorizeSpaceSync'));
    assert.ok(worker.calls.includes('getRecord'));
    assert.ok(worker.calls.includes('listWriters'));
    assert.ok(snapshot);
    const [wrapper, config, about] = snapshot.records.map(row => row.value);
    assert.equal(wrapper.$type, 'com.atproto.space.policy');
    assert.equal(wrapper.policy.$type, 'org.atgrp.policy');
    assert.equal(wrapper.policy.publicRead, true);
    assert.equal(config.$type, 'org.atgrp.config');
    assert.equal(config.joinPolicy, joinPolicy);
    assert.equal(about.$type, 'org.atgrp.about');
    assert.equal(about.displayName, 'Watch');
    assert.equal(about.description, description);
    console.log('Verified policy, config and about', snapshot.checkedAt);
    return snapshot;
  }
  try {
    assert.equal(await worker.run({ follow: 1 }), null);
    const first = await refresh(undefined, 'approval');
    assert.ok(worker.calls.includes('getRepo'));
    await owner.updateAbout({ description: 'Public' });
    await owner.setJoinPolicy('invite');
    const second = await refresh('Public', 'invite');
    assert.ok(second.checkedAt > first.checkedAt);
    assert.ok(worker.calls.includes('listRepoOps'));
    const third = await refresh('Public', 'invite');
    assert.ok(third.checkedAt > second.checkedAt);
    await worker.restart();
    assert.deepEqual(await worker.run(), third);
    assert.deepEqual(worker.calls, []);
    console.log('Restarted workerd; offline snapshot matches');
    worker.online();
    await owner.setSpacePolicy(space, { ...meta.policy, publicRead: false });
    const updated = await owner.updateAbout({ description: 'Private' });
    assert.equal(updated.description, 'Private');
    assert.equal(await api.readPublicMeta(did), null);
    assert.equal(await worker.run({ refresh: true }), null);
    assert.ok(worker.calls.includes('authorizeSpaceSync'));
    assert.equal(await worker.run(), null);
    console.log('Private edition withheld');
    await owner.updateAbout({ description: 'Restored' });
    await owner.setSpacePolicy(space, meta.policy);
    // A changed interval makes the durable watch due without sleeping
    // through the one-minute refusal backoff or manipulating D1 directly.
    await refresh('Restored', 'invite', 2);
    await assert.rejects(owner.deleteSpace(space), error => error.error === 'NotAuthorized');
    console.log('Host refuses deletion of fixed meta space');

    // Hold the real listing until the host has made another commit. No
    // protocol responses, policy records, or signatures are synthesized.
    let changed = false;
    worker.beforeListing(async () => {
      assert.ok(worker.calls.includes('getRecord'));
      await owner.setSpacePolicy(space, { ...meta.policy, publicRead: false });
      const privateMeta = await owner.updateAbout({ description: 'Mid-pass private' });
      assert.equal(privateMeta.description, 'Mid-pass private');
      changed = true;
    });
    const raced = await worker.run({ refresh: true });
    assert.ok(changed);
    const disclosed = raced?.records[2]?.value.description === 'Mid-pass private';
    console.log('Policy changed before listing; new private record visible:', disclosed);
    assert.equal(disclosed, false);
    assert.equal(raced, null);
    assert.equal(await worker.run(), null);
    await owner.updateAbout({ description: 'Public again' });
    await owner.setSpacePolicy(space, meta.policy);
    await refresh('Public again', 'invite', 3);

    // Direct grants cover the approved writer set, not just the snapshot.
    // Advancing a writer in a scheduled pass must not extend an old grant.
    const authorize = async description => {
      assert.deepEqual(await worker.run({ direct: 'authorize' }), {
        read: true, get: description, list: [description],
      });
      assert.ok(worker.calls.includes('authorizeSpaceSync'));
    };
    await authorize('Public again');
    await owner.updateAbout({ description: 'Writer advanced' });
    await refresh('Writer advanced', 'invite');
    assert.deepEqual(await worker.run({ direct: 'read' }), {
      read: false, get: 'Forbidden', list: 'Forbidden',
    });
    assert.deepEqual(worker.calls, []);
    await authorize('Writer advanced');
    console.log('Direct get/list denied after writer advance; reauthorization restored both');
  } finally {
    await worker.dispose();
  }
}
try {
  await main();
  process.exit(0);
} catch (error) {
  for (let e = error; e; e = e.cause) {
    console.log('Fixture failed:', e.name, e.code, e.status, e.error,
      e.stack?.split('\n').filter(line => /(?:exercise|runtime|network)\.mjs:/.test(line)).slice(0, 3));
  }
  process.exit(1);
}
