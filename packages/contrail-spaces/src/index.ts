// The package root: what an application embedding the extension needs.
// Storage, the sync engine and the isolated projection are internal. They
// write grants and purge data without any access check, so they are not
// exported. Reads for a person go through `createSpacesWorker(...).integrated`.
export { SpaceSubscriptionHub, SpacesRuntimeError, createSpacesWorker } from "./worker";
export type {
  IntegratedSpacesRuntime,
  LocalAccessAnswer,
  PublicFollow,
  PublicSnapshot,
  SpacesErrorOutcome,
  SpaceAuthorizationInput,
  SpaceListInput,
  SpaceReader,
  SpacesLogger,
  SpacesWorkerEnv,
  SpacesWorkerHandler,
  SpacesWorkerOptions,
  StoredSpaces,
} from "./worker";
export type {
  CredentialRenewal,
  NotificationRegistrationMode,
  PrepareSpaceRecord,
  SpaceTypeConfig,
  SpacesSyncBudgetOptions,
} from "./sync";
export type { SpacePeopleOptions, SpacePerson } from "./people";
export type {
  AuthorityPolicyInput,
  ManagedspacePolicy,
  MemberspacePolicy,
  SpacePolicy,
  SpacePolicyKind,
  SyncedSpacePolicy,
} from "./policy";
export {
  formatSpaceRecordUri,
  formatSpaceUri,
  parseSpaceRecordUri,
  parseSpaceUri,
} from "./uri";
export type { ParsedSpaceRecordUri, ParsedSpaceUri } from "./uri";
export { generateCredentialEncryptionKey } from "./crypto";
// Thrown at initialization for a database in an older, staged layout.
export { SpacesStorageLayoutError } from "./storage";

// Live reads from a PDS with a Space credential, outside the projection. The
// PDS enforces access: a credential is issued only for a person's own
// delegation. Each call verifies what it returns (record MAC, URI, CID).
export {
  SpaceCredentialTransport,
  SpaceIdentityResolver,
  SpaceProtocolError,
  authorizeSpaceSync,
  getPublishedSpacePolicy,
  getSpaceBlob,
  getVerifiedSpaceRecord,
  listWriters,
} from "./protocol";
export type {
  SpaceFailureOutcome,
  ListWritersOutput,
  ListedWriter,
  NotifyRegistration,
  ProtocolOptions,
  StoredSpaceCredential,
} from "./protocol";
export type {
  SnapshotCursor,
  SnapshotRecord,
  SpaceFacts,
  SpaceSnapshot,
  SpaceSnapshotInput,
} from "./snapshot";
