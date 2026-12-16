// The mirrored host rules, on their own: no database, no network. What the
// host answers for the same records is checked against a real host in
// `integration/`.
import { describe, expect, it } from "vitest";
import {
  actionsFor,
  canRead,
  canWrite,
  roleGrant,
  rolesOf,
  rulesOf,
  standingOf,
  takenDown,
  type LabelRecord,
} from "../src/rules.js";

const GROUP = "did:plc:group";
const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";
const FORUM = `at:space/${GROUP}/com.example.forum/self`;

const grants = [
  roleGrant("member", { default: true }),
  roleGrant("moderator", { permissions: ["include:org.atgrp.authModerate"] }),
  roleGrant("organizer", {
    permissions: ["include:org.atgrp.authManageMembers"],
    canAssign: ["member"],
  }),
  roleGrant("admin", {
    permissions: ["include:org.atgrp.authManageAdmin"],
    canAssign: ["*"],
  }),
];

const published = (policy: Record<string, unknown>) => ({
  $type: "com.atproto.space.policy",
  policy: { $type: "org.atgrp.policy", ...policy },
});
const membersOnly = published({
  grants: [{ role: "member", read: true, write: true }],
});

describe("standing", () => {
  it("counts someone with a role a member, and nobody else", () => {
    expect(standingOf({ roles: ["member"] }, grants)).toEqual({
      member: true,
      roles: ["member"],
      actions: [],
    });
    // Removed: the membership record is gone. Never a member: there never was one.
    expect(standingOf(undefined, grants)).toEqual({
      member: false,
      roles: [],
      actions: [],
    });
    expect(standingOf({ roles: [] }, grants).member).toBe(false);
    expect(standingOf({ roles: "member" }, grants).member).toBe(false);
  });

  it("gives an owner what the admin set lists, and group.configure", () => {
    // The set manages members, moderation and the group itself. Making,
    // changing and ending spaces are permissions of their own.
    expect(standingOf({ roles: ["member", "admin"] }, grants).actions).toEqual([
      "admit",
      "eject",
      "group.configure",
      "invite",
      "mod.read",
      "mod.resolve",
      "role.assign",
    ]);
    const owner = [
      ...grants,
      roleGrant("owner", {
        permissions: [
          "include:org.atgrp.authManageAdmin",
          "space:*?manage=create&manage=update&manage=delete",
          "space:*?collection=com.atproto.label.record",
        ],
      }),
    ];
    expect(actionsFor(owner, ["owner"])).toEqual([
      "admit",
      "eject",
      "group.configure",
      "invite",
      "label",
      "mod.read",
      "mod.resolve",
      "role.assign",
      "space.configure",
      "space.create",
      "space.delete",
    ]);
  });

  it("gives a moderator what the moderation set lists", () => {
    expect(
      standingOf({ roles: ["member", "moderator"] }, grants).actions,
    ).toEqual(["eject", "mod.read", "mod.resolve"]);
  });

  it("unions roles, with no order and no deny", () => {
    expect(actionsFor(grants, ["moderator", "organizer"])).toEqual([
      "admit",
      "eject",
      "invite",
      "mod.read",
      "mod.resolve",
      "role.assign",
    ]);
    expect(actionsFor(grants, ["organizer", "moderator"])).toEqual(
      actionsFor(grants, ["moderator", "organizer"]),
    );
  });

  it("goes by a role's permissions, not its name", () => {
    const renamed = [
      roleGrant("admin", {}),
      roleGrant("stewards", { permissions: ["space:*?manage=update"] }),
    ];
    expect(actionsFor(renamed, ["admin"])).toEqual([]);
    expect(actionsFor(renamed, ["stewards"])).toEqual(["space.configure"]);
  });

  it("gives nothing for a role with no record", () => {
    expect(standingOf({ roles: ["ghost"] }, grants)).toEqual({
      member: true,
      roles: ["ghost"],
      actions: [],
    });
  });

  it("reads roles as the host does: the strings, nothing else", () => {
    expect(rolesOf({ roles: ["member", 7, null, "admin"] })).toEqual([
      "member",
      "admin",
    ]);
    expect(rolesOf(null)).toEqual([]);
  });
});

describe("reading a space", () => {
  it("lets in the roles the policy grants read", () => {
    const rules = rulesOf(membersOnly);
    expect(canRead(rules, ["member"])).toBe(true);
    expect(canRead(rules, ["member", "admin"])).toBe(true);
    // A role the policy does not name reads nothing, whatever it may do elsewhere.
    expect(canRead(rules, ["admin"])).toBe(false);
  });

  it("lets a removed member and a never-member read nothing private", () => {
    const rules = rulesOf(membersOnly);
    expect(canRead(rules, rolesOf(undefined))).toBe(false);
    expect(canRead(rules, [])).toBe(false);
  });

  it("switches with publicRead", () => {
    const open = published({
      publicRead: true,
      grants: [{ role: "member", read: true }],
    });
    expect(canRead(rulesOf(open), [])).toBe(true);
    expect(canRead(rulesOf(membersOnly), [])).toBe(false);
    // Public is about reading only.
    expect(canWrite(rulesOf(open), [])).toBe(false);
  });

  it("follows a change of a role's grant", () => {
    const before = published({
      grants: [
        { role: "member", read: true, write: true },
        { role: "moderator", read: true },
      ],
    });
    const after = published({
      grants: [
        { role: "member", read: false, write: false },
        { role: "moderator", read: true },
      ],
    });
    expect(canRead(rulesOf(before), ["member"])).toBe(true);
    expect(canRead(rulesOf(after), ["member"])).toBe(false);
    expect(canRead(rulesOf(after), ["member", "moderator"])).toBe(true);
    expect(canWrite(rulesOf(after), ["member", "moderator"])).toBe(false);
  });

  it("takes true only: a grant that says anything else grants nothing", () => {
    const loose = published({
      publicRead: "true",
      grants: [{ role: "member", read: 1, write: "yes" }, "member", null],
    });
    expect(canRead(rulesOf(loose), ["member"])).toBe(false);
    expect(canWrite(rulesOf(loose), ["member"])).toBe(false);
  });

  it("decides nothing for a policy that is not a group's", () => {
    for (const policy of [
      { $type: "com.atproto.memberspace.policy", publicRead: true },
      { $type: "com.atproto.managedspace.policy", managingApp: "did:web:a#b" },
      { $type: "com.atproto.personalspace.policy" },
    ]) {
      const rules = rulesOf({ $type: "com.atproto.space.policy", policy });
      expect(rules).toBeNull();
      expect(canRead(rules, ["member", "admin"])).toBe(false);
    }
    expect(rulesOf(undefined)).toBeNull();
    expect(rulesOf({ $type: "com.atproto.space.policy" })).toBeNull();
  });

  it("takes the policy object itself as well as the published record", () => {
    expect(
      rulesOf({ $type: "org.atgrp.policy", publicRead: true, grants: [] }),
    ).toEqual({ publicRead: true, unlisted: false, grants: [] });
  });
});

describe("takedowns", () => {
  const post = `${FORUM}/${BOB}/com.example.post/3aaaaaaaaaaaa`;
  const other = `${FORUM}/${BOB}/com.example.post/3bbbbbbbbbbbb`;
  const NOW = Date.parse("2026-12-14T12:00:00Z");
  const label = (value: Record<string, unknown>, did = GROUP): LabelRecord => ({
    did,
    value: {
      $type: "com.atproto.label.record",
      val: "!takedown",
      cts: "2026-12-14T10:00:00Z",
      ...value,
    },
  });

  it("takes out the record a label in the space names", () => {
    const down = takenDown(GROUP, [label({ uri: post })], [], NOW);
    expect(down.hides(post, BOB, "cid1")).toBe(true);
    expect(down.hides(other, BOB, "cid1")).toBe(false);
    expect(down.empty).toBe(false);
  });

  it("takes out only the version a label names, when it names one", () => {
    const down = takenDown(GROUP, [label({ uri: post, cid: "cid1" })], [], NOW);
    expect(down.hides(post, BOB, "cid1")).toBe(true);
    expect(down.hides(post, BOB, "cid2")).toBe(false);
  });

  it("takes out all an account wrote, in the space the label is in", () => {
    const down = takenDown(GROUP, [label({ uri: BOB })], [], NOW);
    expect(down.hides(post, BOB, "cid1")).toBe(true);
    expect(down.hides(other, BOB, "cid9")).toBe(true);
    expect(down.hides(`${FORUM}/${ALICE}/c/r`, ALICE, "cid1")).toBe(false);
    expect(down.hidesAccount(BOB)).toBe(true);
  });

  it("takes an account labelled in the members space out of every space", () => {
    const down = takenDown(GROUP, [], [label({ uri: BOB })], NOW);
    expect(down.hides(post, BOB, "cid1")).toBe(true);
  });

  it("puts everything back when the label is deleted", () => {
    const down = takenDown(GROUP, [], [], NOW);
    expect(down.hides(post, BOB, "cid1")).toBe(false);
    expect(down.empty).toBe(true);
  });

  it("puts everything back when the label lapses", () => {
    const lapsed = label({ uri: post, exp: "2026-12-14T11:59:59Z" });
    const running = label({ uri: other, exp: "2026-12-14T13:00:00+01:00" });
    const later = label({ uri: BOB, exp: "2026-12-15T00:00:00.000Z" });
    const down = takenDown(GROUP, [lapsed, running], [], NOW);
    expect(down.hides(post, BOB, "cid1")).toBe(false);
    // 13:00+01:00 is 12:00Z: lapsed at exactly its time.
    expect(down.hides(other, BOB, "cid1")).toBe(false);
    expect(takenDown(GROUP, [later], [], NOW).hides(post, BOB, "c")).toBe(true);
  });

  it("keeps a label whose exp is no date in force, as the host does", () => {
    const down = takenDown(GROUP, [label({ uri: post, exp: "soon" })], [], NOW);
    expect(down.hides(post, BOB, "cid1")).toBe(true);
  });

  it("counts only the group's own labels, and only !takedown", () => {
    const down = takenDown(
      GROUP,
      [label({ uri: post }, ALICE), label({ uri: other, val: "!hide" })],
      [label({ uri: BOB }, BOB)],
      NOW,
    );
    expect(down.empty).toBe(true);
    expect(down.hides(post, BOB, "cid1")).toBe(false);
  });
});
