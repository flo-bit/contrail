// What Contrail Spaces must project for a group to be read locally: the
// record schemas, the collections and the two Space types every group has.
import about from "../lexicons/org/atgrp/about.json";
import config from "../lexicons/org/atgrp/config.json";
import confirmation from "../lexicons/org/atgrp/confirmation.json";
import defs from "../lexicons/org/atgrp/defs.json";
import labeler from "../lexicons/org/atgrp/labeler.json";
import membership from "../lexicons/org/atgrp/membership.json";
import groupPolicy from "../lexicons/org/atgrp/policy.json";
import role from "../lexicons/org/atgrp/role.json";
import rule from "../lexicons/org/atgrp/rule.json";
import spaceIndex from "../lexicons/org/atgrp/space.json";
import label from "../lexicons/com/atproto/label/record.json";
import managed from "../lexicons/com/atproto/managedspace/policy.json";
import memberspace from "../lexicons/com/atproto/memberspace/policy.json";
import personal from "../lexicons/com/atproto/personalspace/policy.json";
import policy from "../lexicons/com/atproto/space/policy.json";
import {
  ABOUT_COLLECTION,
  CONFIG_COLLECTION,
  CONFIRMATION_COLLECTION,
  LABELER_COLLECTION,
  LABEL_COLLECTION,
  MEMBERSHIP_COLLECTION,
  MEMBERS_SPACE_TYPE,
  META_SPACE_TYPE,
  ROLE_COLLECTION,
  RULE_COLLECTION,
  SPACE_INDEX_COLLECTION,
  SPACE_POLICY_COLLECTION,
} from "./client/ids.js";

/** The record schemas of a group's own records, with what they refer to. */
export const groupLexicons: readonly object[] = [
  about,
  config,
  confirmation,
  defs,
  labeler,
  membership,
  groupPolicy,
  role,
  rule,
  spaceIndex,
  label,
  policy,
  personal,
  memberspace,
  managed,
];

const plain = (collection: string) =>
  ({ collection, validate: true, timeField: false }) as const;

/** Projection collections for a group's own records. Merge them into the
 * application's Contrail config; the names are prefixed so they do not meet
 * the application's own. */
export const groupCollections = {
  groupAbout: plain(ABOUT_COLLECTION),
  groupConfig: plain(CONFIG_COLLECTION),
  groupRole: plain(ROLE_COLLECTION),
  groupMembership: plain(MEMBERSHIP_COLLECTION),
  groupConfirmation: plain(CONFIRMATION_COLLECTION),
  groupRule: plain(RULE_COLLECTION),
  groupLabeler: plain(LABELER_COLLECTION),
  groupSpace: plain(SPACE_INDEX_COLLECTION),
  groupPolicy: plain(SPACE_POLICY_COLLECTION),
  groupLabel: { ...plain(LABEL_COLLECTION), queryable: { uri: {} } },
} as const;

/** In every group Space: its published policy, which read access is computed
 * from, and the group's labels, which takedowns are. */
export const EVERY_SPACE = [SPACE_POLICY_COLLECTION, LABEL_COLLECTION] as const;

export const META_COLLECTIONS = [
  ABOUT_COLLECTION,
  CONFIG_COLLECTION,
  ...EVERY_SPACE,
] as const;

export const MEMBERS_COLLECTIONS = [
  ROLE_COLLECTION,
  MEMBERSHIP_COLLECTION,
  CONFIRMATION_COLLECTION,
  RULE_COLLECTION,
  LABELER_COLLECTION,
  SPACE_INDEX_COLLECTION,
  ...EVERY_SPACE,
] as const;

export { MEMBERS_SPACE_TYPE, META_SPACE_TYPE };
