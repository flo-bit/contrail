import { isValidUri } from "@atproto/syntax";

/** Baseline wire policies. The PDS owns defaults, membership and enforcement. */
export interface MemberspacePolicy {
  $type: "com.atproto.memberspace.policy";
  publicRead?: boolean;
  publicWrite?: boolean;
  allowedApps?: string[];
  publishPolicy?: boolean;
  publishMembers?: boolean;
}

export interface ManagedspacePolicy {
  $type: "com.atproto.managedspace.policy";
  managingApp: string;
  publishPolicy?: boolean;
}

export type SyncedSpacePolicy = MemberspacePolicy | ManagedspacePolicy;

/** How one Space's access is decided, chosen when it is first connected from
 * what its authority publishes, and stored with it.
 *
 * - a baseline policy: checked against the Space type's `policy`;
 * - `authority`: the authority's own host decides (a group host's
 *   `org.atgrp.policy`). Only where the Space type's `authority` hook allows
 *   it. The host issuing a credential for a person's delegation is the only
 *   access assertion, and this service is never asked `checkAccess`. */
export type SpacePolicyKind =
  | "com.atproto.memberspace.policy"
  | "com.atproto.managedspace.policy"
  | "authority";

export function isSpacePolicyKind(value: unknown): value is SpacePolicyKind {
  return (
    value === "com.atproto.memberspace.policy" ||
    value === "com.atproto.managedspace.policy" ||
    value === "authority"
  );
}

/** What a Space type's `authority` hook is told about a Space whose
 * authority publishes no baseline policy. */
export interface AuthorityPolicyInput {
  space: string;
  spaceType: string;
  authorityDid: string;
  /** The origin this service sends the authority's requests to (after
   * `protocol.hostFor`). */
  host: string;
  /** The policy in the authority's verified `com.atproto.space.policy/self`
   * record, or null when it publishes none. */
  published: Record<string, unknown> | null;
}

export type SpacePolicy =
  | { $type: "com.atproto.personalspace.policy" }
  | SyncedSpacePolicy;

/** Validate policy shapes at the runtime configuration and record boundaries. */
export function isSyncedSpacePolicy(
  value: unknown,
): value is SyncedSpacePolicy {
  if (!value || typeof value !== "object") return false;
  const policy = value as Record<string, unknown>;
  const boolean = (key: string) =>
    policy[key] === undefined || typeof policy[key] === "boolean";
  if (!boolean("publishPolicy")) return false;
  if (policy.$type === "com.atproto.managedspace.policy") {
    return (
      typeof policy.managingApp === "string" &&
      /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+#[A-Za-z0-9._~!$&'()*+,;=:@/?%-]+$/.test(
        policy.managingApp,
      )
    );
  }
  return (
    policy.$type === "com.atproto.memberspace.policy" &&
    boolean("publicRead") &&
    boolean("publicWrite") &&
    boolean("publishMembers") &&
    (policy.allowedApps === undefined ||
      (Array.isArray(policy.allowedApps) &&
        policy.allowedApps.every(
          (app) => typeof app === "string" && isValidUri(app),
        )))
  );
}
