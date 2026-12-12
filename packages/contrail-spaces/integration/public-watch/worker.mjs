import { createSpacesWorker } from '../../dist/worker.js';

// Narrow test schema for the open policy union; require the host-specific
// branch and validate it against the real org.atgrp.policy lexicon.
const wrapper = {
  lexicon: 1, id: 'com.atproto.space.policy', defs: {
    main: {
      type: 'record', key: 'literal:self', record: {
        type: 'object', required: ['policy'], properties: {
          policy: { type: 'union', closed: true, refs: ['org.atgrp.policy'] },
        },
      },
    },
  },
};
const collections = [wrapper.id, 'org.atgrp.config', 'org.atgrp.about'];
export default {
  async fetch(request, env, ctx) {
    const { did, host, plcUrl, schemas } = env.FIXTURE;
    const space = `at:space/${did}/org.atgrp.meta/self`;
    const uris = collections.map(collection => `${space}/${did}/${collection}/self`);
    const provider = createSpacesWorker({
      projection: {
        namespace: 'watch.example.meta', profiles: [],
        collections: Object.fromEntries(collections.map(collection => [
          collection.split('.').at(-1), { collection, validate: true },
        ])),
      },
      lexicons: [wrapper, ...schemas],
      spaceTypes: {
        'org.atgrp.meta': {
          collections, skey: 'self',
          authority: input => input.host === host && input.authorityDid === did &&
            input.published?.$type === 'org.atgrp.policy',
        },
      },
      service: { endpoint: 'https://watch.example', audience: 'did:web:watch.example#spaces' },
      protocol: { plcUrl, hostFor: (id, origin) => id === did && origin === host ? host : null },
    });
    const runtime = provider.integrated(env, ctx);
    const { follow, refresh, direct } = await request.json();
    if (direct) {
      if (direct === 'authorize') await runtime.authorizeSpace({ space, wait: true });
      const { read } = await runtime.getAccess({ space });
      const collection = 'org.atgrp.about';
      const uri = `${space}/${did}/${collection}/self`;
      const denied = error => {
        if (error.code !== 'Forbidden') throw error;
        return 'Forbidden';
      };
      const get = await runtime.getSpaceRecord({ space, collection, uri })
        .then(({ record }) => record.value.description, denied);
      const list = await runtime.listSpaceRecords({ space, collection })
        .then(({ records }) => records.map(record => record.value.description), denied);
      return Response.json({ read, get, list });
    }
    if (follow) await runtime.follow({ space, mode: 'public', refreshMs: follow, maxAgeMs: 300000 });
    if (refresh) {
      const tasks = [];
      await provider.scheduled({}, env, { waitUntil: task => tasks.push(task) });
      await Promise.all(tasks);
    }
    return Response.json(await runtime.getPublicSnapshot({ space, uris }));
  },
};
