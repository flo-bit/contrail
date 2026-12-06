import { describe, expect, it } from "vitest";
import {
  createSpace,
  createSpaceRecord,
  deleteSpace,
  deleteSpaceRecord,
  formatSpacePermissionScope,
  getSpace,
  listSpaceMembers,
  putSpaceMember,
  putSpaceMembers,
  putSpaceRecord,
  removeSpaceMember,
  removeSpaceMembers,
  removeSpaceWriter,
  spacesConsumerOAuthScopes,
  spacesIntegratedOAuthScopes,
  updateSpacePolicy,
  type AuthenticatedPdsSession,
  type SpacePolicy,
} from "../src/consumer";

const space = "at:space/did:plc:alice/garden.atmo.circle/self";

describe("consumer scopes", () => {
  it("requests Space writes and only exact provider methods", () => {
    const permission = formatSpacePermissionScope({
      type: "garden.atmo.circle",
      skey: "self",
      collections: ["garden.atmo.circle.note"],
    });
    expect(permission).toContain("space:garden.atmo.circle?");
    expect(permission).toContain("collection=garden.atmo.circle.note");
    const scopes = spacesConsumerOAuthScopes({
      audience: "did:web:spaces.atmo.garden#spaces",
      namespace: "garden.atmo.circle",
      collections: ["garden.atmo.circle.note"],
      spaceType: "garden.atmo.circle",
      skey: "self",
    });
    expect(scopes[2]).toContain("aud=did:web:spaces.atmo.garden%23spaces");
    expect(scopes[2]).toContain("garden.atmo.circle.note.listSpaceRecords");
    expect(scopes[2]).toContain("garden.atmo.circle.listSpaces");
    expect(scopes[2]).toContain("garden.atmo.circle.subscribeSpace");
    expect(scopes[2]).not.toContain("notifySpaceUpdate");
    const integrated = spacesIntegratedOAuthScopes({
      collections: ["garden.atmo.circle.note"],
      spaceType: "garden.atmo.circle",
      skey: "self",
    });
    expect(integrated).toHaveLength(2);
    expect(integrated.some((scope) => scope.startsWith("rpc?"))).toBe(false);
  });
});

describe("owner OAuth helpers", () => {
  it.each<SpacePolicy>([
    { $type: "com.atproto.personalspace.policy" },
    {
      $type: "com.atproto.memberspace.policy",
      publicRead: false,
      publicWrite: true,
      publishPolicy: true,
    },
    {
      $type: "com.atproto.managedspace.policy",
      managingApp: "did:web:app.example#spaces",
      publishPolicy: true,
    },
  ])(
    "sends complete $type policies and batched member/lifecycle methods: $type",
    async (policy) => {
      const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
      const session: AuthenticatedPdsSession = {
        did: "did:plc:alice",
        async handle(path, init) {
          calls.push({
            path,
            body:
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined,
          });
          if (path.includes("getSpace"))
            return Response.json({ space, policy });
          if (path.includes("listMembers"))
            return Response.json({
              members: [{ did: "did:plc:bob", read: true, write: false }],
            });
          return Response.json(
            path.includes("createSpace") ? { space } : {},
          );
        },
      };
      expect(
        await createSpace(session, {
          spaceType: "garden.atmo.circle",
          skey: "self",
          policy,
        }),
      ).toEqual({ space });
      expect(calls[0].body).toEqual({
        spaceType: "garden.atmo.circle",
        skey: "self",
        policy,
      });
      // A field change is an explicit read/merge/full replacement, not a patch.
      const current = await getSpace(session, space);
      expect(current.space).toBe(space);
      await updateSpacePolicy(session, space, current.policy);
      expect(calls[2].body).toEqual({ space, policy });
      await putSpaceMember(session, space, "did:plc:bob", {
        read: true,
        write: false,
      });
      expect((await listSpaceMembers(session, { space })).members).toEqual([
        { did: "did:plc:bob", read: true, write: false },
      ]);
      await removeSpaceMember(session, space, "did:plc:bob");
      await putSpaceMembers(session, space, [
        { did: "did:plc:bob", read: true, write: true },
        { did: "did:plc:carol", read: true, write: false },
      ]);
      await removeSpaceMembers(session, space, [
        "did:plc:bob",
        "did:plc:carol",
      ]);
      await removeSpaceWriter(session, space, "did:plc:bob");
      await deleteSpace(session, space);
      expect(calls.map((call) => call.path)).toEqual([
        "/xrpc/com.atproto.space.createSpace",
        `/xrpc/com.atproto.space.getSpace?space=${encodeURIComponent(space)}`,
        "/xrpc/com.atproto.space.updateSpace",
        "/xrpc/com.atproto.memberspace.putMembers",
        `/xrpc/com.atproto.memberspace.listMembers?space=${encodeURIComponent(space)}`,
        "/xrpc/com.atproto.memberspace.removeMembers",
        "/xrpc/com.atproto.memberspace.putMembers",
        "/xrpc/com.atproto.memberspace.removeMembers",
        "/xrpc/com.atproto.space.removeWriter",
        "/xrpc/com.atproto.space.deleteSpace",
      ]);
      expect(calls[3].body).toEqual({
        space,
        members: [{ did: "did:plc:bob", read: true, write: false }],
      });
      expect(calls[5].body).toEqual({ space, dids: ["did:plc:bob"] });
      expect(calls[8].body).toEqual({ space, repo: "did:plc:bob" });
      expect(calls[9].body).toEqual({ space });
    },
  );

  it("validates Space URIs on record helpers and preserves optional validate", async () => {
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    const session: AuthenticatedPdsSession = {
      did: "did:plc:alice",
      async handle(path, init) {
        calls.push({
          path,
          body:
            typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return Response.json({ uri: `${space}/did:plc:alice/col.a/1`, cid: "cid" });
      },
    };
    await createSpaceRecord(session, {
      space,
      collection: "garden.atmo.circle.note",
      record: { text: "hi" },
    });
    expect(calls[0].body).not.toHaveProperty("validate");
    await putSpaceRecord(session, {
      space,
      collection: "garden.atmo.circle.note",
      rkey: "one",
      record: { text: "hi" },
      validate: true,
    });
    expect(calls[1].body).toMatchObject({
      space,
      rkey: "one",
      validate: true,
    });
    await deleteSpaceRecord(session, {
      space,
      collection: "garden.atmo.circle.note",
      rkey: "one",
    });
    expect(() =>
      deleteSpaceRecord(session, {
        space: "at://did:plc:alice/space/legacy/self",
        collection: "garden.atmo.circle.note",
        rkey: "one",
      }),
    ).toThrow();
  });

  it("preserves PolicyMismatch for callers without retrying or changing policy", async () => {
    let calls = 0;
    const session: AuthenticatedPdsSession = {
      did: "did:plc:alice",
      async handle() {
        calls++;
        return Response.json({ error: "PolicyMismatch" }, { status: 400 });
      },
    };
    await expect(
      putSpaceMember(session, space, "did:plc:bob", {
        read: true,
        write: true,
      }),
    ).rejects.toMatchObject({ code: "PolicyMismatch", status: 400 });
    expect(calls).toBe(1);
  });
});
