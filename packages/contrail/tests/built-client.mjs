import assert from "node:assert/strict";
import { createPublicServiceClient } from "../dist/public-client.js";
import { moderationOAuthScope } from "../dist/moderation-client.js";

const client = createPublicServiceClient({
  endpoint: "https://api.example.com",
  serviceDid: "did:web:api.example.com",
  serviceAudience: "did:web:api.example.com#contrail",
  scope:
    "rpc?aud=did:web:api.example.com%23contrail&lxm=com.example.getNotes",
  protectedMethods: ["com.example.getNotes"],
  serviceMethods: ["com.example.listRecords", "com.example.getNotes"],
  collections: ["community.example.event"],
  fetch: async () => Response.json({ records: [] }),
});
assert.equal(client.endpoint, "https://api.example.com");
assert.equal(
  client.scope,
  "rpc?aud=did:web:api.example.com%23contrail&lxm=com.example.getNotes",
);
assert.deepEqual(client.collections, ["community.example.event"]);
const response = await client.get("com.example.listRecords");
assert.equal(response.ok, true);
assert.deepEqual(response.data, { records: [] });
assert.equal(
  moderationOAuthScope({
    endpoint: "https://api.example.com",
    audience: "did:web:api.example.com#contrail",
    namespace: "com.example",
  }),
  "rpc?lxm=com.atproto.moderation.createReport&aud=did%3Aweb%3Aapi.example.com%23contrail",
);
console.log("built public client passed");
