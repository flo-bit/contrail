import type { IntegratedSpacesRuntime } from "@atmo-dev/contrail-spaces";
import { MEMBERSHIP_COLLECTION, SPACE_POLICY_COLLECTION, membersSpaceUri, membershipRkey, parseSpaceUri, type HostGroupView } from "@atmo-dev/groups";
import { canRead, rolesOf, rulesOf } from "./rules.js";
import type { GroupsDatabase, GroupsStore } from "./store.js";

export interface GroupRenewal {
  userDid: string;
  group: string;
  origin: string;
  /** Only exact targets covered by the current personal session's read scopes. */
  spaces: readonly string[];
  /** Complete, fresh authenticated SDK getGroupView. Never filter to the requested targets:
   * omission from the full list revokes previously accepted channel reads. */
  getGroupView(): Promise<HostGroupView>;
}

// v0.15.0 includes a policy only for readable org.atgrp.policy Spaces.
// This renews an exact prior acceptance, never bootstraps or sponsors a sync.
export async function renewGroup(runtime: IntegratedSpacesRuntime, db: GroupsDatabase, store: GroupsStore,
  maxAge: number, input: GroupRenewal) {
  const { group, userDid, origin } = input;
  const members = membersSpaceUri(group);
  const targets = [...new Set(input.spaces)];
  if (!targets.length || targets.length > 50 || group === userDid ||
      targets.some(uri => uri === members || parseSpaceUri(uri)?.authority !== group) ||
      await store.origin(group) !== origin) throw new TypeError("invalid group renewal");
  const spaces = [members, ...targets];
  const epoch = await store.epoch(userDid, group);
  const before = await runtime.snapshot({ authorityDid: null, spaces, userDid, records: [
    { space: members, collection: MEMBERSHIP_COLLECTION, rkeys: [membershipRkey(userDid)] },
    ...spaces.map(space => ({ space, collection: SPACE_POLICY_COLLECTION, rkeys: ["self"] })),
  ] });
  const skipped = { renewed: [], refused: [] };
  const roster = before.spaces[0];
  if (!roster?.lease || !roster.authoritySyncedAt || Date.now() - roster.authoritySyncedAt >= maxAge) return skipped;
  const at = Date.now();
  const actionable = before.spaces.map(facts => facts && !facts.failing && facts.policy === "authority" &&
    facts.authoritySyncedAt !== null && (at - facts.authoritySyncedAt < maxAge
      ? !facts.lease : (facts.credentialExpiresAt ?? 0) > at));
  if (!actionable.slice(1).some(Boolean)) return skipped;
  const roles = rolesOf(before.records[0]?.[0]?.value);
  const view = await input.getGroupView();
  if (view.did !== group || view.deactivated || !view.viewer?.member || !view.spaces || !view.roles ||
      !roles.length || JSON.stringify([...roles].sort()) !== JSON.stringify([...view.viewer.roles].sort()) ||
      new Set(view.spaces.map(s => s.uri)).size !== view.spaces.length) {
    await store.unprove(userDid, group);
    throw new Error("group standing changed");
  }
  const readable = new Map(view.spaces.filter(s => s.type === parseSpaceUri(s.uri)?.type &&
    s.policy && canRead(s.policy, roles)).map(s => [s.uri, s.policy]));
  if (!readable.has(members) || JSON.stringify(readable.get(members)) !== JSON.stringify(rulesOf(before.records[1]?.[0]?.value))) {
    await store.unprove(userDid, group);
    throw new Error("group policy changed");
  }
  // The host lists the whole group. Unreadable unlisted Spaces disappear entirely.
  // A changed but readable policy needs a fresh exact exchange, not a refusal.
  const denied = await db.prepare(`INSERT INTO groups_refusals (space_uri,user_did,refused_at)
    SELECT space_uri,user_did,? FROM groups_acceptances
    WHERE user_did=? AND space_uri GLOB ? AND space_uri NOT IN (SELECT value FROM json_each(?))
    ON CONFLICT(space_uri,user_did) DO UPDATE SET refused_at=excluded.refused_at
    WHERE groups_refusals.refused_at < excluded.refused_at RETURNING space_uri`)
    .bind(at, userDid, `at:space/${group}/*`, JSON.stringify([...readable.keys()])).all<{space_uri:string}>();
  const refused = denied.results.map(row => row.space_uri);
  const grants = [];
  for (const [i, uri] of spaces.entries()) {
    if (!i || !actionable[i] || !readable.has(uri)) continue;
    const facts = before.spaces[i];
    const published = before.records[1+i]?.[0];
    const policy = rulesOf(published?.value);
    if (!facts || !published?.cid || JSON.stringify(readable.get(uri)) !== JSON.stringify(policy)) continue;
    grants.push({ uri, generation: facts.generation, revocations: facts.revocations,
      evidence: JSON.stringify([roster.generation, facts.generation, roles, published.cid]) });
  }
  if (!grants.length || Date.now() >= Math.min(at + maxAge, roster.lease.expiresAt)) return { renewed: [], refused };
  // One atomic batch grant. As in saveAccessLease, a concurrent revocation wins.
  // Never update credentials or advance the content checkpoint here.
  const saved = await db.prepare(`INSERT INTO spaces_access_leases
    (user_did,space_uri,space_generation,expires_at,evidence,created_at)
    SELECT p.user_did,w.space_uri,w.generation,?,? || w.space_uri,?
    FROM json_each(?) x JOIN spaces_watches w ON w.space_uri=json_extract(x.value,'$.uri')
    JOIN groups_proofs p ON p.user_did=? AND p.group_did=? AND p.epoch=? AND p.proven_at IS NOT NULL
    JOIN groups_acceptances a ON a.user_did=p.user_did AND a.space_uri=w.space_uri AND a.epoch=p.epoch
    LEFT JOIN spaces_access_revocations r ON r.user_did=p.user_did AND r.space_uri=w.space_uri
    WHERE a.evidence=json_extract(x.value,'$.evidence') AND w.generation=json_extract(x.value,'$.generation')
      AND w.status IN ('active','idle') AND COALESCE(r.counter,0)=json_extract(x.value,'$.revocations')
      AND NOT EXISTS (SELECT 1 FROM groups_refusals f WHERE f.user_did=p.user_did AND f.space_uri=w.space_uri)
    ON CONFLICT(user_did,space_uri,space_generation) DO UPDATE SET
      expires_at=excluded.expires_at,evidence=excluded.evidence,created_at=excluded.created_at
    WHERE spaces_access_leases.created_at<=excluded.created_at RETURNING space_uri`)
    .bind(at + maxAge, crypto.randomUUID(), at, JSON.stringify(grants), userDid, group, epoch).all<{space_uri:string}>();
  const renewed = saved.results.map(row => row.space_uri);
  // Content remains a separate, shared checkpoint. Only wake stale targets.
  const stale = renewed.filter(uri => at - before.spaces[spaces.indexOf(uri)]!.authoritySyncedAt! >= maxAge).slice(0, 15);
  for (let i = 0; i < stale.length; i += 2) {
    await Promise.allSettled(stale.slice(i, i + 2).map(space => runtime.syncSpace({ userDid: group, space, wait: true })));
  }
  return { renewed, refused };
}
