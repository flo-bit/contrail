import { parseCid } from "@atproto/lex-data";
import { lexToJson } from "@atproto/lex-json";
import {
  RepoCommit,
  serializeRecord,
  SpaceError,
  verifyCommit,
  verifyRepoStarFull,
  type SpaceCommit,
} from "@atproto/space";
import { isValidTid, type DidString, type SpaceRefString } from "@atproto/syntax";
import {
  createIngestEvent,
  ingestRecords,
  recordTimeUs,
  validateCanonicalRecord,
  type ContrailConfig,
  type Database,
  type IngestEvent,
  type Statement,
} from "@atmo-dev/contrail";
import {
  createIsolatedProjection,
  deleteIsolatedWriterStatements,
  listIsolatedWriterRecords,
  type SpaceOrders,
} from "./isolated-projection";
import { delegationFailure } from "./crypto";
import { anonymousFence, approveDirect, checkpointPolicy, denyPublic, policyCheckpoint, POLICY_COLLECTION, writerChanged, writerClock, type DirectAttempt } from "./anonymous";
import { claimPublic, connectPublic, duePublic, failPublic, finishPublic, type DuePublicWatch } from "./public-watch";
import {
  authorizeSpaceSync,
  describeFailure,
  getPublishedPolicyRecord,
  getRepoStar,
  getSpaceBlob,
  listRepoOps,
  listWriters,
  SpaceCredentialMissingError,
  SpaceCredentialTransport,
  SpaceIdentityResolver,
  SpaceProtocolError,
  SpaceVerificationError,
  type ListRepoOpsOutput,
  type NotifyRegistration,
  type ProtocolOptions,
  type RepoOp,
} from "./protocol";
import {
  acquireSyncLease,
  advanceSpaceRev,
  beginRepoRebuildStatements,
  dropCredential,
  clearRepoFailure,
  clearRepoFailureStatement,
  deleteRepoStateStatement,
  getRepoState,
  getSpaceWatch,
  hideDeletedSpace,
  invalidateRevokedCredential,
  listDueWatches,
  listRepoFailures,
  markAuthoritySynced,
  certifiedAuthority,
  renewableAuthority,
  listRepoStates,
  loadCredential,
  purgeSpaceGeneration,
  recordRepoFailure,
  releaseSyncLease,
  revokeAccessLeases,
  renewSyncLease,
  REPO_FAILURE_MAX_BACKOFF_MS,
  revBefore,
  saveCredential,
  saveRepoStateStatement,
  spaceNotifyToken,
  syncLeaseFenceStatements,
  updateWatch,
  type SpaceRepoState,
  type SpaceWatch,
  type WatchStatus,
} from "./storage";
import { formatSpaceRecordUri, parseSpaceUri, spaceProjectionKey } from "./uri";
import {
  isSyncedSpacePolicy,
  type AuthorityPolicyInput,
  type SpacePolicyKind,
  type SyncedSpacePolicy,
} from "./policy";

export interface SpaceTypeConfig {
  collections: readonly string[];
  skey?: string;
  /** The baseline policies a Space of this type may publish, checked against
   * the authority's authenticated `com.atproto.space.policy/self` record. The
   * owner must enable publishPolicy on the PDS. */
  policy?: SyncedSpacePolicy | readonly SyncedSpacePolicy[];
  /** Opt in to Spaces whose authority's own host decides access, such as a
   * group host's `org.atgrp.policy`. Asked only for a Space that publishes a
   * verified policy that is not a baseline one; never for a memberspace,
   * managedspace or personalspace, and never when nothing is published.
   * Return true only for hosts and policies the application trusts to
   * enforce their own rules. */
  authority?: (input: AuthorityPolicyInput) => boolean | Promise<boolean>;
  /** Optional application trust boundary, including before exchanging delegations. */
  allowHost?: (authority: string, origin: string, db: Database) => Promise<boolean>;
  /** Veto stored reads, including owner and anonymous reads. */
  allowStored?: (authority: string, space: string, db: Database, anonymous: boolean) => Promise<boolean>;
  /** `allowStored` for a snapshot (`IntegratedSpacesRuntime.snapshot`), which
   * may not read on its own: the one statement that answers it for an
   * authority, run inside the snapshot's transaction, and the verdict on its
   * rows. It must refuse whatever `allowStored` refuses for the authority's
   * own read. A type without it has no Space in a snapshot. Types that share
   * one rule object share one statement. */
  storedInSnapshot?: {
    statement(authority: string, db: Database): Statement;
    /** Same rows, with an `authority` column for partitioning. */
    many?(authorities: string[], db: Database): Statement;
    allow(authority: string, space: string, rows: readonly unknown[]): boolean;
  };
  /** Require localAccess even with a live personal lease (authority policies only). */
  checkLeases?: boolean;
  /** How long a read grant for a Space of this type lasts, in place of the
   * application's `accessLeaseMs`. Never past the credential's own expiry. */
  accessLeaseMs?: number;
}

/** How a Space's access was decided, from its verified published policy. */
export interface SpaceDecision {
  policy: SpacePolicyKind;
  /** The published policy lets anyone read. */
  publicRead: boolean;
}

export function spaceTypePolicies(
  type: SpaceTypeConfig | undefined,
): readonly SyncedSpacePolicy[] {
  if (!type?.policy) return [];
  return Array.isArray(type.policy)
    ? type.policy
    : [type.policy as SyncedSpacePolicy];
}

export interface SpacesSyncBudget {
  /** Maximum whole-repo operations verified from one incremental checkpoint.
   * Operations from excluded collections still consume this bound. */
  maxIncrementalOperations: number;
  /** Maximum record writes and removals in one recovery transaction. A
   * recovery that changes no more than this commits once, with its
   * checkpoint. A larger one is not served until its last chunk is in. */
  recoveryBatchSize: number;
}

export type SpacesSyncBudgetOptions = Partial<SpacesSyncBudget>;

export const DEFAULT_SPACES_SYNC_BUDGET = Object.freeze({
  maxIncrementalOperations: 50,
  recoveryBatchSize: 50,
}) satisfies SpacesSyncBudget;

/** Incremental operations are projected in one atomic batch with their
 * checkpoint, so runtimes with small transaction limits should stay near the
 * default. Past the bound a writer is recovered from its full archive. */
const MAX_INCREMENTAL_OPERATIONS = 1000;
const MAX_RECOVERY_BATCH_SIZE = 50;

function boundedSyncInteger(
  value: number,
  label: string,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TypeError(
      `${label} must be an integer from 1 through ${maximum}`,
    );
  }
  return value;
}

export function resolveSpacesSyncBudget(
  value: SpacesSyncBudgetOptions = {},
): SpacesSyncBudget {
  return {
    maxIncrementalOperations: boundedSyncInteger(
      value.maxIncrementalOperations ??
        DEFAULT_SPACES_SYNC_BUDGET.maxIncrementalOperations,
      "syncBudget.maxIncrementalOperations",
      MAX_INCREMENTAL_OPERATIONS,
    ),
    recoveryBatchSize: boundedSyncInteger(
      value.recoveryBatchSize ?? DEFAULT_SPACES_SYNC_BUDGET.recoveryBatchSize,
      "syncBudget.recoveryBatchSize",
      MAX_RECOVERY_BATCH_SIZE,
    ),
  };
}

export type NotificationRegistrationMode = "enabled" | "disabled";

/** Cleans one private record before strict Lexicon validation. It gets a copy
 * of the author's verified value and returns, synchronously, that value with
 * parts removed, or null to leave the record out. A returned Promise counts as
 * a failure. See `SpacesWorkerOptions.prepareRecord`. */
export type PrepareSpaceRecord = (
  record: Record<string, unknown>,
) => Record<string, unknown> | null;

export interface SpacesSyncConfig {
  projection: ContrailConfig;
  orders?: SpaceOrders;
  /** Per-collection cleaning before strict validation, keyed by NSID. */
  prepareRecord?: Readonly<Record<string, PrepareSpaceRecord>>;
  /** `projection` bound to the same record validator, with core's CID re-check
   * off. Required with `prepareRecord`: a cleaned value keeps its author's
   * source CID, which this engine has already verified, so it no longer hashes
   * to that CID. Used only for batches that hold a cleaned value. */
  preparedProjection?: ContrailConfig;
  spaceTypes: Record<string, SpaceTypeConfig>;
  serviceAudience: string;
  /** Public base URL serving `confirmRegistration` and `notifySpaceUpdate`. */
  serviceEndpoint?: string;
  credentialEncryptionKey: string;
  reconcileIntervalMs?: number;
  accessLeaseMs?: number;
  /** How often reconciliation lists every writer instead of only those
   * updated since the last processed space revision (default one hour). */
  fullReconcileIntervalMs?: number;
  /** Mint a fresh delegation token for background sync when the stored
   * credential is missing or about to expire. Return null when no session can
   * mint one; the Space then pauses until a user authorizes it again. */
  renewCredential?: (input: {
    spaceUri: string;
    authorityDid: string;
    /** The user whose delegation produced the previous credential. */
    viewerDid?: string;
    /** Sponsors the authority refused earlier in this renewal. Present only
     * with `renewCredentialAttempts` above 1 and after a refusal. */
    refused?: readonly string[];
  }) => Promise<CredentialRenewal | null>;
  /** How many sponsors one renewal may try (default 1). Above 1, a sponsor
   * the authority refuses loses their read grant for the Space and the hook
   * is asked again with `refused` naming everyone refused so far. */
  renewCredentialAttempts?: number;
  /** Opt in to PDS webhook registration inside `authorizeSpaceSync`. Requires
   * `serviceEndpoint` to serve `confirmRegistration` and `notifySpaceUpdate`. */
  notificationRegistration?: NotificationRegistrationMode;
  /** How far before expiry background sync renews the stored credential and
   * its co-expiring webhook registration (default five minutes). */
  credentialRenewalWindowMs?: number;
  syncBudget?: SpacesSyncBudgetOptions;
  /** Maximum complete STAR archive buffered by the Worker (default 16 MiB). */
  maxRepoStarBytes?: number;
  protocol?: ProtocolOptions;
  /** A resolver to share between engines, so DID documents are kept across
   * calls. It must have been made with the same `protocol` options. */
  identities?: SpaceIdentityResolver;
  logger?: Pick<Console, "log" | "warn" | "error">;
  onInvalidate?: (spaceUri: string) => void | Promise<void>;
}

export interface CredentialRenewal {
  userDid: string;
  delegation: string;
}

export type SyncRepoOutcome =
  /** Projection advanced to the host's latest verified commit. */
  | "synced"
  /** The notified revision was already applied. */
  | "unchanged"
  /** The host still serves a revision older than the one notified. */
  | "behind"
  /** The writer was removed from the Space's writer set. */
  | "removed"
  /** The writer's host failed; recorded with backoff, other writers continue. */
  | "failed"
  /** Another worker holds this writer's sync lease. */
  | "busy"
  /** The Space is not active. */
  | "skipped"
  /** The authority confirmed the Space was deleted. */
  | "deleted";

export interface SyncRepoResult {
  outcome: SyncRepoOutcome;
  /** Notifications between the checkpoint and this one were missed; the
   * caller should reconcile the Space to catch up. */
  catchUp: boolean;
}

export interface ReconcileOptions {
  publicOnly?: boolean;
  limit?: number;
  deadline?: number;
}

const SYNC_LEASE_TTL_MS = 90_000;
const CREDENTIAL_RENEWAL_WINDOW_MS = 5 * 60_000;
/** Space hosts may garbage-collect empty or removed writers after 72 hours. */
export const WRITER_GC_WINDOW_MS = 72 * 60 * 60_000;
/** Waits before re-reading a host that has not caught up to its own
 * notification yet. */
const CHASE_DELAYS_MS = [300, 1_000];
const WATCH_FAILURE_MAX_BACKOFF_MS = 60 * 60_000;

/** Hosts answer these for a writer's own repo. Takedown hides the writer's
 * records; the others keep the verified copy and retry later. */
const WRITER_TAKEDOWN = "RepoTakendown";
/** The archive would answer the same, so do not fall back to recovery. */
const WRITER_UNAVAILABLE = new Set([
  WRITER_TAKEDOWN,
  "RepoDeactivated",
  "RepoSuspended",
]);

const DID_PATTERN = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function errorMessage(error: unknown): string {
  if (error instanceof SpaceProtocolError)
    return error.message === error.code
      ? error.code
      : `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : "Sync failed";
}

/** The answer arrived and did not check out (MAC, URI, CID, record type). A
 * connection that failed or timed out is not this. */
function verificationFailure(error: unknown): boolean {
  return error instanceof SpaceError || error instanceof SpaceVerificationError;
}

/** A host's claim about the Space or the credential, as opposed to one repo
 * or an outage. From a writer's host it is believed only once the authority
 * agrees. */
function spaceClaim(error: unknown): error is SpaceProtocolError {
  return (
    error instanceof SpaceProtocolError &&
    (error.deleted || error.outcome !== "unavailable")
  );
}

/** An answer a writer's old host gives once the account moved away. */
function writerHostLeft(error: SpaceProtocolError): boolean {
  return (
    error.repoNotFound ||
    WRITER_UNAVAILABLE.has(error.code) ||
    spaceClaim(error)
  );
}

function watchBackoff(failures: number): number {
  return Math.min(
    WATCH_FAILURE_MAX_BACKOFF_MS,
    60_000 * 2 ** Math.min(failures - 1, 10),
  );
}

interface DirectPass {
  fence: DirectAttempt;
  transport: SpaceCredentialTransport;
  cid: string;
  expiresAt: number;
}

interface PublicPass {
  attempt: string;
  generation: number;
  transport: SpaceCredentialTransport;
  authority?: SpaceRepoState;
  previousCheck: number | null;
  listingStarted: boolean;
}

function canSync(watch: SpaceWatch, pass?: PublicPass, expectedGeneration?: number) {
  if (expectedGeneration !== undefined && watch.generation !== expectedGeneration) return false;
  return pass ? watch.generation === pass.generation && (watch.status === "active" || watch.status === "idle") : watch.status === "active";
}

interface LoadedCredentialTransport {
  transport: SpaceCredentialTransport;
  encryptedValue: string;
}

class SyncLeaseLostError extends Error {
  constructor() {
    super("Space repo sync lease was lost");
    this.name = "SyncLeaseLostError";
  }
}

export class SyncDeadlineExceededError extends Error {
  constructor() {
    super("Space reconciliation deadline reached during incremental sync");
    this.name = "SyncDeadlineExceededError";
  }
}

/** How soon a writer left part-way through a rewrite is tried again. */
const REBUILD_RETRY_MS = 60_000;

/** `source.cursor` of a projected value that the app's `prepareRecord`
 * cleaned: it is not the value its CID names. */
const PREPARED = "prepared";

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function collectionAllowed(
  config: SpacesSyncConfig,
  watch: SpaceWatch,
  collection: string,
): boolean {
  return (
    config.spaceTypes[watch.spaceType]?.collections.includes(collection) ??
    false
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** Whether `result` only removes from `source` (JSON values): an object may
 * drop keys and keep the rest as removals of the originals; an array may drop
 * items, and each kept item must be a removal of a later original item than
 * the one before (order kept, no item used twice); anything else must be
 * equal. No key, item or value can be added or changed. */
export function isRemovalOf(result: unknown, source: unknown): boolean {
  if (Array.isArray(result)) {
    if (!Array.isArray(source)) return false;
    let index = 0;
    for (const item of result) {
      // The earliest match leaves the most originals for the items after it.
      while (index < source.length && !isRemovalOf(item, source[index]))
        index++;
      if (index === source.length) return false;
      index++;
    }
    return true;
  }
  if (isPlainObject(result)) {
    if (!isPlainObject(source)) return false;
    return Object.keys(result).every(
      (key) =>
        Object.prototype.hasOwnProperty.call(source, key) &&
        isRemovalOf(result[key], source[key]),
    );
  }
  if (result !== null && typeof result === "object") return false;
  return Object.is(result, source);
}

export class SpacesSyncEngine {
  readonly identities: SpaceIdentityResolver;
  private readonly logger: Pick<Console, "log" | "warn" | "error">;
  private readonly budget: SpacesSyncBudget;

  constructor(
    readonly db: Database,
    readonly config: SpacesSyncConfig,
  ) {
    this.identities =
      config.identities ?? new SpaceIdentityResolver(config.protocol);
    this.logger = config.logger ?? console;
    this.budget = resolveSpacesSyncBudget(config.syncBudget);
    if (
      Object.keys(config.prepareRecord ?? {}).length &&
      !config.preparedProjection
    ) {
      throw new TypeError("prepareRecord requires preparedProjection");
    }
  }

  /** Run a collection's `prepareRecord` hook on a value whose source CID is
   * already verified. `value` is what to project (null: leave it out);
   * `prepared` is true when that differs from the author's record. The hook
   * may only remove: a result that is not a removal of the record (see
   * `isRemovalOf`), a returned Promise, or a hook that throws, leaves the
   * record out, as does an error while reading its result. */
  private prepareValue(
    collection: string,
    value: Record<string, unknown>,
  ): { value: Record<string, unknown> | null; prepared: boolean } {
    const hook = this.config.prepareRecord?.[collection];
    if (!hook) return { value, prepared: false };
    let result: unknown;
    try {
      const output: unknown = hook(structuredClone(value));
      // Synchronous only: an awaited hook has no deadline and would hold the
      // writer's sync lease and the cron budget.
      if (
        output !== null &&
        typeof output === "object" &&
        typeof (output as { then?: unknown }).then === "function"
      ) {
        void Promise.resolve(output).catch(() => {});
        this.logger.warn("[spaces] prepareRecord returned a promise");
        return { value: null, prepared: true };
      }
      // Read the output once, as plain data: the removal check below and
      // ingest then see the same value, whatever accessors it had.
      result = structuredClone(output);
    } catch (error) {
      this.logger.warn(
        `[spaces] prepareRecord failed: ${describeFailure(error)}`,
      );
      return { value: null, prepared: true };
    }
    if (result === null) return { value: null, prepared: true };
    if (!isPlainObject(result) || !isRemovalOf(result, value)) {
      // Never a new or changed value: a redirected strong reference or an
      // added blob citation would be served under the author's source CID.
      this.logger.warn("[spaces] prepareRecord returned more than a removal");
      return { value: null, prepared: true };
    }
    // Unchanged: project the author's record exactly as before.
    if (isRemovalOf(value, result)) return { value, prepared: false };
    return { value: result, prepared: true };
  }

  private scope(watch: SpaceWatch) {
    return {
      kind: "isolated" as const,
      key: spaceProjectionKey(watch.spaceUri, watch.generation),
    };
  }

  private notificationsEnabled(): boolean {
    return (
      this.config.notificationRegistration === "enabled" &&
      Boolean(this.config.serviceEndpoint)
    );
  }

  private renewalWindowMs(): number {
    return (
      this.config.credentialRenewalWindowMs ?? CREDENTIAL_RENEWAL_WINDOW_MS
    );
  }

  private async transport(
    watch: SpaceWatch,
    options: {
      authorityPds?: string;
      checkNotificationRegistration?: boolean;
      /** A read for one person must not stop the Space for everyone. */
      keepActive?: boolean;
    } = {},
  ): Promise<LoadedCredentialTransport> {
    const load = () =>
      loadCredential(this.db, {
        spaceUri: watch.spaceUri,
        generation: watch.generation,
        encryptionKey: this.config.credentialEncryptionKey,
      });
    let stored = await load();
    const renewalWindow = this.renewalWindowMs();
    const needsRegistrationRenewal =
      options.checkNotificationRegistration === true &&
      this.notificationsEnabled() &&
      ((options.authorityPds !== undefined &&
        watch.registrationPdsUrl !== options.authorityPds) ||
        !watch.registrationExpiresAt ||
        Date.parse(watch.registrationExpiresAt) - Date.now() < renewalWindow);
    if (
      this.config.renewCredential &&
      (!stored ||
        stored.credential.expiresAt - Date.now() < renewalWindow ||
        needsRegistrationRenewal)
    ) {
      if (await this.renewCredential(watch, stored?.viewerDid, !stored))
        stored = await load();
    }
    if (!stored) {
      // Nobody could renew it: not a refusal. The Space keeps its data and
      // its readers' grants until someone authorizes it again.
      if (!options.keepActive && watch.status === "active") {
        await updateWatch(this.db, watch.spaceUri, {
          status: "idle",
          error: "No unexpired Space credential",
          expectedGeneration: watch.generation,
          expectedStatus: "active",
        });
      }
      throw new SpaceCredentialMissingError();
    }
    return {
      transport: await SpaceCredentialTransport.restore(
        stored.credential,
        this.config.protocol?.fetch,
      ),
      encryptedValue: stored.encryptedValue,
    };
  }

  /** A blob from its writer's host, read with the Space's sync credential and
   * checked against its CID. The caller authorizes the user and confirms that
   * a projected record cites the blob. */
  async readBlob(
    watch: SpaceWatch,
    input: { repo: string; cid: string; maxBytes: number },
  ): Promise<Uint8Array | null> {
    // Renews the credential when the application can, and never pauses the
    // Space when it cannot: that is for reconciliation to decide.
    const { transport } = await this.transport(watch, { keepActive: true });
    const missing = new Error("Blob not found");
    try {
      // A host the writer left answers "not found" too: look again first.
      return await this.identities.withPds(input.repo, async (pds) => {
        if (input.repo === watch.authorityDid) await this.checkHost(watch.spaceUri, pds);
        const bytes = await getSpaceBlob(transport, pds, {
          space: watch.spaceUri,
          ...input,
        });
        if (bytes === null) throw missing;
        return bytes;
      });
    } catch (error) {
      if (error === missing) return null;
      throw error;
    }
  }

  /** Exchange an application-minted delegation for a new sync credential
   * (and renew webhook notification registration when enabled).
   * If `confirmRegistration` fails (`RegistrationNotConfirmed`), mint a fresh
   * delegation and retry once without `notify` so sync availability survives
   * an unreachable webhook endpoint.
   * A usable stored credential outlives a failed renewal. Without one, a
   * failing hook is transient and must not pause the Space; only "no session
   * can mint" (null) or an authority refusal does.
   * With `renewCredentialAttempts` above 1, a refused sponsor loses their
   * read grant for the Space and the hook is asked for another. */
  private async renewCredential(
    watch: SpaceWatch,
    viewerDid: string | undefined,
    required: boolean,
  ): Promise<boolean> {
    const attempts = this.config.renewCredentialAttempts ?? 1;
    const refused: string[] = [];
    for (;;) {
      const result = await this.renewCredentialOnce(
        watch,
        viewerDid,
        required,
        attempts > 1 ? refused : undefined,
      );
      if (typeof result === "boolean") return result;
      refused.push(result.refused);
      await revokeAccessLeases(this.db, {
        userDid: result.refused,
        spaceUri: watch.spaceUri,
      });
      if (refused.length >= attempts) return false;
    }
  }

  /** One sponsor. With `refused` (more than one attempt allowed), a refusal
   * of the sponsor's delegation is returned instead of ending the renewal. */
  private async renewCredentialOnce(
    watch: SpaceWatch,
    viewerDid: string | undefined,
    required: boolean,
    refused: readonly string[] | undefined,
  ): Promise<boolean | { refused: string }> {
    let renewal: CredentialRenewal | null = null;
    const mintDelegation = async (): Promise<CredentialRenewal | null> => {
      const renewal = await this.config.renewCredential!({
        spaceUri: watch.spaceUri,
        authorityDid: watch.authorityDid,
        viewerDid: viewerDid || undefined,
        ...(refused?.length ? { refused: [...refused] } : {}),
      });
      if (!renewal || refused?.includes(renewal.userDid)) return null;
      const failure = delegationFailure(renewal.delegation, {
        userDid: renewal.userDid,
        spaceUri: watch.spaceUri,
      });
      if (failure) throw new Error(`Renewal delegation rejected: ${failure}`);
      return renewal;
    };
    try {
      let notify: NotifyRegistration | undefined;
      if (this.notificationsEnabled()) {
        const token = await spaceNotifyToken({
          spaceUri: watch.spaceUri,
          generation: watch.generation,
          encryptionKey: this.config.credentialEncryptionKey,
        });
        notify = { endpoint: this.config.serviceEndpoint!, token };
      }
      let registeredNotify = Boolean(notify);
      // A host the authority left must not refuse the renewal for it.
      const exchanged = await this.identities.withPds(
        watch.authorityDid,
        async (authorityPds) => {
          await this.checkHost(watch.spaceUri, authorityPds);
          renewal = await mintDelegation();
          if (!renewal) return null;
          registeredNotify = Boolean(notify);
          try {
            return {
              authorityPds,
              transport: await authorizeSpaceSync({
                authorityPds,
                delegationToken: renewal.delegation,
                spaceUri: watch.spaceUri,
                notify,
                fetch: this.config.protocol?.fetch,
              }),
            };
          } catch (error) {
            if (
              notify &&
              error instanceof SpaceProtocolError &&
              error.code === "RegistrationNotConfirmed"
            ) {
              this.logger.warn(
                "[spaces] webhook notification registration was not confirmed; retrying sync authorization without notify",
              );
              // Upstream PDS consumes the single-use delegation token before
              // calling confirmRegistration, so mint a fresh delegation for the
              // fallback.
              renewal = await mintDelegation();
              if (!renewal) return null;
              registeredNotify = false;
              return {
                authorityPds,
                transport: await authorizeSpaceSync({
                  authorityPds,
                  delegationToken: renewal.delegation,
                  spaceUri: watch.spaceUri,
                  fetch: this.config.protocol?.fetch,
                }),
              };
            }
            throw error;
          }
        },
      );
      if (!exchanged || !renewal) return false;
      const { authorityPds, transport } = exchanged;
      renewal = renewal as CredentialRenewal;
      await saveCredential(this.db, {
        spaceUri: watch.spaceUri,
        generation: watch.generation,
        viewerDid: renewal.userDid,
        credential: await transport.serialize(),
        encryptionKey: this.config.credentialEncryptionKey,
      });
      if (registeredNotify) {
        await updateWatch(this.db, watch.spaceUri, {
          registrationExpiresAt: new Date(transport.expiresAt).toISOString(),
          registrationPdsUrl: authorityPds,
          expectedGeneration: watch.generation,
        });
      }
      return true;
    } catch (error) {
      if (error instanceof SpaceProtocolError && error.deleted) throw error;
      // This person may not, or must sign in again: nobody can renew, which
      // makes the Space idle, not paused.
      const declined =
        error instanceof SpaceProtocolError && error.outcome !== "unavailable";
      if (required && !declined) throw error;
      this.logger.warn(
        `[spaces] credential renewal failed: ${describeFailure(error)}`,
      );
      const sponsor = (renewal as CredentialRenewal | null)?.userDid;
      if (
        refused &&
        sponsor &&
        error instanceof SpaceProtocolError &&
        error.outcome === "refused"
      )
        return { refused: sponsor };
      return false;
    }
  }

  /** Ask the authority whether a Space-level claim made by a writer's host is
   * true. Throws the authority's own answer if it agrees. */
  private async confirmWithAuthority(
    watch: SpaceWatch,
    transport: SpaceCredentialTransport,
  ): Promise<void> {
    try {
      await this.identities.withPds(watch.authorityDid, async (authorityPds) => {
        await this.checkHost(watch.spaceUri, authorityPds);
        return listWriters(transport, authorityPds, { space: watch.spaceUri, limit: 1 });
      });
    } catch (error) {
      if (spaceClaim(error)) throw error;
      // An unreachable authority confirms nothing.
    }
  }

  /** Confirm a `#spaceDeleted` notice with the authority via `authorizeSpaceSync`
   * before dropping any verified local state. `authorizeSpaceSync` answers
   * `SpaceDeleted` before checking authorization, so no delegation is required. */
  async confirmSpaceDeletion(spaceUri: string): Promise<boolean> {
    const watch = await getSpaceWatch(this.db, spaceUri);
    if (!watch || watch.status === "hidden") return false;
    try {
      await this.identities.withPds(watch.authorityDid, async (authorityPds) => {
        await this.checkHost(watch.spaceUri, authorityPds);
        return authorizeSpaceSync({
          authorityPds,
          spaceUri: watch.spaceUri,
          fetch: this.config.protocol?.fetch,
        });
      });
      return false;
    } catch (error) {
      if (error instanceof SpaceProtocolError && error.deleted) {
        await this.deleteSpace(watch);
        return true;
      }
      if (error instanceof SpaceProtocolError && error.outcome === "refused") {
        await denyPublic(this.db, spaceUri, watch.generation);
      }
      return false;
    }
  }

  /** Reauthorize after a `#registrationExpired` notice and catch up if the
   * authority's `spaceRev` is ahead of our checkpoint. */
  async reauthorizeSpace(
    spaceUri: string,
    options: { spaceRev?: string; deadline?: number } = {},
  ): Promise<void> {
    const watch = await getSpaceWatch(this.db, spaceUri);
    if (!watch || watch.status === "hidden") return;
    if (this.config.renewCredential) {
      const stored = await loadCredential(this.db, {
        spaceUri: watch.spaceUri,
        generation: watch.generation,
        encryptionKey: this.config.credentialEncryptionKey,
      });
      try {
        const renewed = await this.renewCredential(
          watch,
          stored?.viewerDid,
          false,
        );
        if (renewed && watch.status !== "active") {
          await updateWatch(this.db, watch.spaceUri, {
            status: "active",
            error: null,
            nextReconcileAt: Date.now(),
            expectedGeneration: watch.generation,
          });
        }
      } catch (error) {
        if (error instanceof SpaceProtocolError && error.deleted) {
          await this.deleteSpace(watch);
          return;
        }
        throw error;
      }
    }
    const refreshed = await getSpaceWatch(this.db, spaceUri);
    if (!refreshed || refreshed.status !== "active") return;
    if (
      !options.spaceRev ||
      !refreshed.spaceRev ||
      revBefore(refreshed.spaceRev, options.spaceRev)
    ) {
      await this.reconcileSpace(spaceUri, { deadline: options.deadline });
    }
  }

  private async invalidateRevoked(
    watch: SpaceWatch,
    credential: LoadedCredentialTransport | undefined,
    error: unknown,
  ): Promise<boolean> {
    if (
      !(error instanceof SpaceProtocolError) ||
      error.outcome !== "refused" || error.code !== "CredentialRevoked"
    )
      return false;
    if (credential) {
      await invalidateRevokedCredential(this.db, {
        spaceUri: watch.spaceUri,
        generation: watch.generation,
        encryptedValue: credential.encryptedValue,
      });
    }
    return true;
  }

  /** Decide how this Space's access is checked, from the authority's
   * verified published policy, and check it against the Space type. A watch
   * that was decided before must decide the same again (`PolicyChanged`
   * otherwise). Throws a refusal (`PolicyNotPublished`, `PolicyMismatch`,
   * `PolicyVerificationFailed`, `PolicyChanged`) or, for an outage, the
   * error as it came. */
  async checkHost(space: string, host: string) {
    const { type, authorityDid } = parseSpaceUri(space);
    const allow = this.config.spaceTypes[type]?.allowHost;
    if (allow && !(await allow(authorityDid, new URL(host).origin, this.db)))
      throw new SpaceProtocolError(403, "HostNotAllowed", "Space host not allowed");
  }

  async validateWatch(
    watch: SpaceWatch,
    suppliedTransport?: SpaceCredentialTransport,
  ): Promise<SpaceDecision> {
    const transport =
      suppliedTransport ?? (await this.transport(watch)).transport;
    return (await this.validatePolicy(watch, transport)).decision;
  }

  async validatePolicy(
    watch: Pick<
      SpaceWatch,
      "spaceUri" | "authorityDid" | "spaceType" | "policy"
    >,
    transport: SpaceCredentialTransport,
  ): Promise<{decision: SpaceDecision; cid: string}> {
    const parsed = parseSpaceUri(watch.spaceUri);
    const type = this.config.spaceTypes[parsed.type];
    if (!type) throw new Error(`Unsupported Space type: ${parsed.type}`);
    if (type.skey !== undefined && parsed.skey !== type.skey) {
      throw new Error(`Unsupported Space key for ${parsed.type}`);
    }
    let authorityPds = "";
    const read = async (forceRefresh: boolean) => {
      const kemDidKey = await this.identities.resolveKemKey(
        parsed.authorityDid,
        forceRefresh,
      );
      // A host the authority left answers "no policy" too: look again first.
      return this.identities.withPds(parsed.authorityDid, async (pds) => {
        await this.checkHost(watch.spaceUri, pds);
        authorityPds = pds;
        return getPublishedPolicyRecord(transport, pds, watch.spaceUri, {
          kemDidKey,
        });
      });
    };
    let published: Awaited<ReturnType<typeof getPublishedPolicyRecord>>;
    try {
      try {
        published = await read(false);
      } catch (error) {
        // Only an answer that failed verification is worth a second try with
        // a refreshed key. A connection failure or timeout is not a refusal.
        if (!verificationFailure(error)) throw error;
        published = await read(true); // KEM rotation: new key share and refreshed DID.
      }
    } catch (error) {
      if (error instanceof SpaceProtocolError) {
        if (!error.clientError || !["RecordNotFound", "RepoNotFound"].includes(error.code))
          throw error;
        throw new SpaceProtocolError(
          403,
          "PolicyNotPublished",
          "The owner must enable publishPolicy before connecting this Space",
        );
      }
      // Unreachable host, reset, timeout, unresolvable DID: back off like any
      // other outage. Pausing would hide the Space from everyone.
      if (!verificationFailure(error)) throw error;
      throw new SpaceProtocolError(
        403,
        "PolicyVerificationFailed",
        "Could not authenticate the authority's published Space policy",
      );
    }
    const decision = await this.decide(watch, type, published.policy, authorityPds);
    if (watch.policy !== null && watch.policy !== decision.policy) {
      throw new SpaceProtocolError(
        403,
        "PolicyChanged",
        "The Space's published policy changed kind since it was connected",
      );
    }
    return {decision, cid: published.cid};
  }

  private async decide(
    watch: Pick<SpaceWatch, "spaceUri" | "authorityDid" | "spaceType">,
    type: SpaceTypeConfig,
    published: unknown,
    authorityPds: string,
  ): Promise<SpaceDecision> {
    function mismatch(message: string): never {
      throw new SpaceProtocolError(403, "PolicyMismatch", message);
    }
    const object =
      published && typeof published === "object" && !Array.isArray(published)
        ? (published as Record<string, unknown>)
        : null;
    const kind = object?.$type;
    const baseline =
      kind === "com.atproto.memberspace.policy" ||
      kind === "com.atproto.managedspace.policy" ||
      kind === "com.atproto.personalspace.policy";
    if (!baseline) {
      // Not a baseline policy: only the application may let the authority's
      // own host decide, Space type by Space type.
      if (
        object &&
        typeof kind === "string" &&
        type.authority &&
        (await type.authority({
          space: watch.spaceUri,
          spaceType: watch.spaceType,
          authorityDid: watch.authorityDid,
          host: authorityPds,
          published: object,
        })) === true
      ) {
        return { policy: "authority", publicRead: object.publicRead === true };
      }
      mismatch("Space has no supported published policy");
    }
    const policy = published;
    if (!isSyncedSpacePolicy(policy) || policy.publishPolicy !== true) {
      mismatch("Space has no supported published policy");
    }
    const expected = spaceTypePolicies(type).filter(
      (candidate) => candidate.$type === policy.$type,
    );
    if (!expected.length)
      mismatch("Space policy type does not match configuration");
    if (policy.$type === "com.atproto.memberspace.policy") {
      if (policy.allowedApps !== undefined) {
        mismatch(
          "App-attestation allowlists are not supported by this provider",
        );
      }
      const match = expected.some(
        (candidate) =>
          candidate.$type === "com.atproto.memberspace.policy" &&
          Boolean(policy.publicRead) === Boolean(candidate.publicRead) &&
          Boolean(policy.publicWrite) === Boolean(candidate.publicWrite) &&
          // Checked only when the Space type states it.
          (candidate.publishMembers === undefined ||
            Boolean(policy.publishMembers) === candidate.publishMembers),
      );
      if (!match)
        mismatch(
          "Space publicRead/publicWrite/publishMembers does not match configuration",
        );
      return { policy: policy.$type, publicRead: policy.publicRead === true };
    }
    if (
      policy.managingApp !== this.config.serviceAudience ||
      !expected.some(
        (candidate) =>
          candidate.$type === "com.atproto.managedspace.policy" &&
          candidate.managingApp === policy.managingApp,
      )
    ) {
      mismatch("Space is managed by a different application");
    }
    return { policy: policy.$type, publicRead: false };
  }

  private async reconcilePublic(due: DuePublicWatch, deadline: number) {
    const job = await claimPublic(this.db, due);
    if (!job) return;
    const parsed = parseSpaceUri(job.space_uri);
    const existing = await getSpaceWatch(this.db, parsed.uri);
    const generation = existing?.generation ?? 1;
    const fence = await anonymousFence(this.db, parsed.uri, generation);
    let publicPass: PublicPass | undefined;
    const checkedAt = Date.now();
    const delay = watchBackoff(Number(job.failures) + 1);
    try {
      const type = this.config.spaceTypes[parsed.type];
      if (
        !type ||
        (type.skey !== undefined && parsed.skey !== type.skey) ||
        existing?.status === "hidden"
      ) {
        await failPublic(this.db, job, delay, "partial");
        return;
      }
      // Never use a stored viewer's transport or a delegation renewal hook.
      const transport = await this.identities.withPds(
        parsed.authorityDid,
        async (authorityPds) => {
          await this.checkHost(parsed.uri, authorityPds);
          return authorizeSpaceSync({
            authorityPds,
            spaceUri: parsed.uri,
            fetch: this.config.protocol?.fetch,
          });
        },
      );
      const { decision, cid } = await this.validatePolicy(
        existing ?? {
          spaceUri: parsed.uri,
          authorityDid: parsed.authorityDid,
          spaceType: parsed.type,
          policy: null,
        },
        transport,
      );
      if (
        !decision.publicRead ||
        decision.policy === "com.atproto.managedspace.policy"
      ) {
        await failPublic(this.db, job, delay, { refused: generation });
        return;
      }
      const until = Math.min(
        transport.expiresAt,
        checkedAt +
          (type.accessLeaseMs ?? this.config.accessLeaseMs ?? 5 * 60_000),
      );
      if (
        Date.now() < Math.min(deadline, until) &&
        (await connectPublic(
          this.db,
          parsed,
          fence,
          decision.policy,
          job.attempt,
        ))
      ) {
        publicPass = {
          previousCheck: job.checked_at == null ? null : Number(job.checked_at),
          listingStarted: false,
          attempt: job.attempt,
          generation,
          transport,
        };
        await this.reconcileSpace(parsed.uri, {
          full: true,
          deadline: Math.min(deadline, until),
          publicPass,
        });
        if (publicPass.authority && (await checkpointPolicy(this.db, publicPass.authority))?.policy_cid !== cid) {
          // A valid credential can outlive a policy change. Never attach a
          // successful getRecord decision to a different authority commit.
          await failPublic(this.db, job, delay, { refused: generation });
          return;
        }
        if (
          publicPass.authority &&
          (await finishPublic(
            this.db,
            job,
            publicPass.authority,
            checkedAt,
            until,
            fence,
            cid,
          ))
        )
          return;
      }
      await failPublic(this.db, job, delay, "partial");
    } catch (error) {
      if (error instanceof SpaceProtocolError && error.deleted) {
        // A first pass may already have connected and written rows.
        await denyPublic(this.db, parsed.uri, generation, true);
        const watch = await getSpaceWatch(this.db, parsed.uri);
        if (watch?.generation === generation && watch.status !== "hidden")
          await this.deleteSpace(watch);
        return;
      }
      await failPublic(
        this.db,
        job,
        delay,
        error instanceof SpaceProtocolError && error.outcome === "refused"
          ? { refused: generation } : publicPass?.listingStarted ||
            (error instanceof SpaceProtocolError && error.code === "InvalidResponse") ? "partial" : "outage",
      );
      throw error;
    }
  }

  async reconcileDue(options: ReconcileOptions = {}): Promise<number> {
    const limit = Math.min(Math.max(1, options.limit ?? 5), 50);
    const deadline = options.deadline ?? Date.now() + 25_000;
    // Paused Spaces are retried with backoff; the retry is a full pass, so it
    // succeeds only when the authority accepts a credential and its policy
    // verifies. Idle Spaces wake only on demand, not on every cron pass.
    const watches = options.publicOnly
      ? []
      : await listDueWatches(this.db, Date.now(), limit);
    const desired = await duePublic(this.db, Date.now(), limit);
    const jobs = [
      ...watches.map((watch) => ({
        due: watch.nextReconcileAt,
        run: () => this.reconcileSpace(watch.spaceUri, { deadline }),
      })),
      ...desired.map((watch) => ({
        due: Number(watch.due_at),
        run: () => this.reconcilePublic(watch, deadline),
      })),
    ]
      .sort((a, b) => a.due - b.due)
      .slice(0, limit);
    let completed = 0;
    for (const job of jobs) {
      if (Date.now() >= deadline) break;
      try {
        await job.run();
        completed++;
      } catch (error) {
        this.logger.error(
          `[spaces] reconciliation failed: ${describeFailure(error)}`,
        );
      }
    }
    return completed;
  }

  /** The direct grant covers all writers, unlike an authority-only snapshot.
   * Bind only a complete, unchanged set, after checking public policy again
   * with the original anonymous transport. Never pause a person's grant on a
   * refusal of this additional check. */
  private async approveDirectSet(
    watch: SpaceWatch,
    direct: DirectPass,
    token: string,
    authority: SpaceRepoState,
  ) {
    let verified;
    try {
      verified = await this.validatePolicy(watch, direct.transport);
    } catch (error) {
      if (error instanceof SpaceProtocolError && error.deleted) throw error;
      if (error instanceof SpaceProtocolError && error.outcome === "refused")
        await denyPublic(this.db, watch.spaceUri, watch.generation);
      else this.logger.warn(`[spaces] anonymous policy recheck failed: ${describeFailure(error)}`);
      return;
    }
    if (!verified.decision.publicRead || verified.cid !== direct.cid ||
        (await checkpointPolicy(this.db, authority))?.policy_cid !== direct.cid) {
      await denyPublic(this.db, watch.spaceUri, watch.generation);
      return;
    }
    await approveDirect(this.db, watch.spaceUri, direct.fence, token, direct.cid, direct.expiresAt);
  }

  async reconcileSpace(
    spaceUri: string,
    options: {
      deadline?: number;
      preferredRepo?: string;
      issuedRev?: string;
      onDemand?: boolean;
      full?: boolean;
      publicPass?: PublicPass;
      direct?: DirectPass;
      /** Per-attempt evidence for a waiting authenticated caller. Never infer
       * completion from a previously stored checkpoint or reconciliation time. */
      verification?: { generation: number; spaceRev?: string; complete: boolean };
      /** Set on the one retry after the authority's host changed. */
      movedRetry?: boolean;
    } = {},
  ): Promise<void> {
    const found = await getSpaceWatch(this.db, spaceUri);
    if (!found || found.status === "hidden") return;
    const { publicPass, direct, verification } = options;
    if (direct && direct.fence.generation !== found.generation) return;
    if (verification && verification.generation !== found.generation) return;
    if (
      publicPass &&
      (found.generation !== publicPass.generation ||
        found.status === "paused")
    )
      return;
    if (!publicPass && found.status !== "active" && !this.config.renewCredential) {
      // Without renewal a paused or idle Space is retried only while it still
      // holds a credential; otherwise it waits for someone's authorizeSpace.
      if (found.status === "idle") return;
      const stored = await loadCredential(this.db, {
        spaceUri: found.spaceUri,
        generation: found.generation,
        encryptionKey: this.config.credentialEncryptionKey,
      });
      if (!stored) {
        // Nothing to retry with: wait for someone's authorizeSpace, and do not
        // take a cron slot every run meanwhile.
        await updateWatch(this.db, found.spaceUri, {
          nextReconcileAt: Date.now() + WATCH_FAILURE_MAX_BACKOFF_MS,
          expectedGeneration: found.generation,
          expectedStatus: found.status,
        });
        return;
      }
    }
    let watch = found;
    let verifiedPolicy: string | undefined;
    const startedAt = Date.now();
    const deadline = options.deadline ?? startedAt + 25_000;
    let credential: LoadedCredentialTransport | undefined;
    let authorityPds: string | undefined;
    try {
      authorityPds = await this.identities.resolvePds(watch.authorityDid);
      await this.checkHost(watch.spaceUri, authorityPds);
      if (!publicPass) {
        credential = await this.transport(watch, {
          authorityPds,
          checkNotificationRegistration: true,
        });
        const { transport } = credential;
        const boundPolicy = watch.policy === "authority" && this.config.spaceTypes[watch.spaceType]?.checkLeases;
        // An empty incremental writer log also covers the authority's own
        // repo. Only reuse a complete private checkpoint within the GC
        // horizon, never a partial pass, public grant or a higher issuance.
        if (boundPolicy && options.onDemand && !options.preferredRepo && !options.full && !direct && !verification &&
            !watch.publicRead && !watch.lastError && !watch.rebuilding && watch.spaceRev &&
            watch.lastFullReconcileAt && startedAt - watch.lastFullReconcileAt < WRITER_GC_WINDOW_MS &&
            (!transport.spaceRev || !revBefore(watch.spaceRev, transport.spaceRev))) {
          const prior = await renewableAuthority(this.db, watch);
          if (prior) {
            const page = await listWriters(transport, authorityPds, { space: spaceUri, cursor: watch.spaceRev, limit: 1 });
            if (Array.isArray(page.repos) && !page.repos.length && page.cursor === undefined) {
              await markAuthoritySynced(this.db, watch, startedAt, watch.spaceRev, prior);
              return;
            }
          }
        }
        const verified = boundPolicy ? await this.validatePolicy(watch, transport) : undefined;
        verifiedPolicy = verified?.cid;
        const decision = verified?.decision ?? await this.validateWatch(watch, transport);
        // The authority accepted the credential and its policy verified: an
        // idle or paused Space syncs again.
        if (watch.status !== "active" || watch.publicRead !== decision.publicRead ||
            (!decision.publicRead && watch.publicUntil !== null))
          await updateWatch(this.db, watch.spaceUri, {
          status: "active",
          publicRead: decision.publicRead,
          ...(decision.publicRead ? {} : { publicUntil: null }),
          expectedGeneration: watch.generation,
          expectedStatus: watch.status,
        });
        if (watch.status !== "active") {
          const refreshed = await getSpaceWatch(this.db, spaceUri);
          if (
            !refreshed ||
            refreshed.status !== "active" ||
            refreshed.generation !== watch.generation
          )
            return;
          watch = refreshed;
        }
      }
      const transport = publicPass?.transport ?? credential!.transport;
      const targets = new Map<string, { rev: string; hash: Uint8Array }>();
      const local = new Map(
        (await listRepoStates(this.db, watch)).map((state) => [
          state.repoDid,
          state,
        ]),
      );
      const failures = new Map(
        (await listRepoFailures(this.db, watch)).map((failure) => [
          failure.repoDid,
          failure,
        ]),
      );
      const preferred = options.preferredRepo;
      const attempted = new Set<string>();
      const seenActiveWriters = new Set<string>();
      const pass = {
        /** The Space was deleted or deactivated under us. */
        halted: false,
        /** Out of time, or halted: start no more work. */
        stopped: false,
        /** Some writer is neither current nor on the retry list, so the
         * processed revision must not move past it. */
        unfinished: false,
      };
      const sync = async (repoDid: string): Promise<boolean> => {
        if (Date.now() >= deadline) {
          pass.unfinished = pass.stopped = true;
          return false;
        }
        attempted.add(repoDid);
        const failure = failures.get(repoDid);
        // A backed-off writer stays on the retry list; it does not hold up
        // the others or the checkpoint.
        if (failure && failure.retryAfter > Date.now() && repoDid !== preferred)
          return true;
        try {
          const { outcome } = await this.syncRepo(
            watch.spaceUri,
            repoDid,
            undefined,
            { deadline, publicPass, expectedGeneration: watch.generation, requirePolicy: Boolean(direct || publicPass) },
          );
          if (outcome === "deleted" || outcome === "skipped") {
            pass.halted = pass.stopped = true;
            return false;
          }
          if (outcome === "busy") pass.unfinished = true;
          return true;
        } catch (error) {
          if (error instanceof SyncDeadlineExceededError) {
            pass.unfinished = pass.stopped = true;
            return false;
          }
          if (error instanceof SyncLeaseLostError) {
            pass.unfinished = true;
            return true;
          }
          throw error;
        }
      };
      const remove = async (repoDid: string): Promise<boolean> => {
        if (Date.now() >= deadline) {
          pass.unfinished = pass.stopped = true;
          return false;
        }
        attempted.add(repoDid);
        const { outcome } = await this.handleRepoRemoved(
          watch.spaceUri,
          repoDid,
          undefined,
          { deadline, publicPass, expectedGeneration: watch.generation },
        );
        if (outcome === "skipped") {
          pass.halted = pass.stopped = true;
          return false;
        }
        if (outcome === "busy") pass.unfinished = true;
        return true;
      };

      // An integrated application names the writer it just wrote for. Its
      // host is the source of truth, so do not wait for the authority's
      // listing to catch up.
      if (preferred && local.has(preferred)) await sync(preferred);

      // The listing is ordered by space revision, so the checkpoint advances
      // page by page and an interrupted pass resumes where it stopped. A full
      // pass starts from the beginning to repair anything the incremental
      // cursor could not see, and is forced if the last reconcile is older
      // than the 72-hour writer-set GC window.
      // A partial first pass can already commit writers. Keep its GC anchor
      // outside desired state so unfollow/refollow cannot reset the window.
      const baseline = publicPass ? await writerClock(this.db, spaceUri, watch.generation) : null;
      const lastComplete = publicPass
        ? publicPass.previousCheck ?? (baseline ? Number(baseline.observed_at) : null)
        : watch.lastReconciledAt;
      const gcStale = lastComplete !== null && Date.now() - lastComplete >= WRITER_GC_WINDOW_MS;
      const authorityState = local.get(watch.authorityDid);
      const prior = watch.spaceRev && await certifiedAuthority(this.db, watch);
      const needsPolicyProof = Boolean((publicPass || direct || verifiedPolicy) &&
        (!authorityState || !(await checkpointPolicy(this.db, authorityState))?.policy_cid));
      const full =
        Boolean(direct || verification) || needsPolicyProof || options.full === true ||
        gcStale ||
        (authorityState && !prior) ||
        !watch.spaceRev ||
        !watch.lastFullReconcileAt ||
        Date.now() - watch.lastFullReconcileAt >=
          (this.config.fullReconcileIntervalMs ?? 60 * 60_000);
      let cursor = full ? undefined : (watch.spaceRev ?? undefined);
      const cursors = new Set<string>();
      let listedRev: string | undefined;
      let listed = false;
      while (!pass.stopped) {
        if (Date.now() >= deadline) {
          pass.unfinished = pass.stopped = true;
          break;
        }
        const page = await listWriters(transport, authorityPds, {
          space: watch.spaceUri,
          limit: 1000,
          cursor,
        });
        if (publicPass) publicPass.listingStarted = true;
        if (!Array.isArray(page.repos) || (page.cursor !== undefined &&
            (typeof page.cursor !== "string" || !page.cursor))) throw new Error("Invalid writer listing");
        let pageRev: string | undefined;
        const latestByRepo = new Map<string, (typeof page.repos)[number]>();
        for (const entry of page.repos) {
          // Never advance the checkpoint or apply removals from a page whose
          // revisions cannot establish the ordering required for verification.
          if (verification && (!isValidTid(entry?.spaceRev) ||
              (entry.$type === "com.atproto.space.defs#repoWrite" && !isValidTid(entry.repoRev)))) return;
          if (
            !entry ||
            typeof entry !== "object" ||
            !DID_PATTERN.test(entry.repo) ||
            !entry.spaceRev
          ) {
            throw new Error("Space authority returned an invalid writer entry");
          }
          if (!pageRev || revBefore(pageRev, entry.spaceRev))
            pageRev = entry.spaceRev;
          if (entry.$type === "com.atproto.space.defs#repoRemoved") {
            latestByRepo.set(entry.repo, entry);
            continue;
          }
          if (
            entry.$type !== "com.atproto.space.defs#repoWrite" ||
            !entry.repoRev ||
            !(entry.data instanceof Uint8Array) ||
            entry.data.byteLength !== 32
          ) {
            throw new Error("Space authority returned an invalid writer entry");
          }
          latestByRepo.set(entry.repo, entry);
        }
        const stale: string[] = [];
        const removed: string[] = [];
        for (const entry of latestByRepo.values()) {
          if (entry.$type === "com.atproto.space.defs#repoRemoved") {
            targets.delete(entry.repo);
            seenActiveWriters.delete(entry.repo);
            removed.push(entry.repo);
            continue;
          }
          targets.set(entry.repo, { rev: entry.repoRev, hash: entry.data });
          seenActiveWriters.add(entry.repo);
          const state = local.get(entry.repo);
          if (
            !attempted.has(entry.repo) &&
            (!state ||
              state.rev !== entry.repoRev ||
              !bytesEqual(state.commitHash, entry.data) ||
              (needsPolicyProof && entry.repo === watch.authorityDid))
          )
            stale.push(entry.repo);
        }
        const first = stale.includes(watch.authorityDid) ? watch.authorityDid : preferred;
        if (first && stale.includes(first)) {
          stale.splice(stale.indexOf(first), 1);
          stale.unshift(first);
        }
        for (const repoDid of stale) if (!(await sync(repoDid))) break;
        if (pass.stopped) break;
        for (const repoDid of removed) if (!(await remove(repoDid))) break;
        if (pass.stopped) break;
        if (pageRev && (!listedRev || revBefore(listedRev, pageRev)))
          listedRev = pageRev;
        // A successful fetch can still be behind the listing. Never skip that
        // target on the next pass. Failed writers already have a retry queue.
        if (!publicPass && pageRev && !pass.unfinished && pageRev !== watch.spaceRev) {
          const states = new Map((await listRepoStates(this.db, watch)).map(s => [s.repoDid, s]));
          const retry = new Set((await listRepoFailures(this.db, watch)).map(f => f.repoDid));
          for (const entry of latestByRepo.values()) {
            if (entry.$type !== "com.atproto.space.defs#repoWrite" || retry.has(entry.repo)) continue;
            const state = states.get(entry.repo);
            if (!state || state.rev !== entry.repoRev || !bytesEqual(state.commitHash, entry.data))
              pass.unfinished = true;
          }
          if (!pass.unfinished) await advanceSpaceRev(this.db, watch, { spaceRev: pageRev });
        }
        // Empty is terminal only without a continuation. A cyclic cursor is
        // incomplete and must never reach the missing-writer repair below.
        const next = page.cursor;
        if (!next) {
          listed = true;
          break;
        }
        if (next === cursor || cursors.has(next))
          throw new Error("Writer listing cursor did not advance");
        cursors.add(next);
        cursor = next;
      }

      // After 72h without reconciling, the space host may have garbage-collected
      // empty or removed writers without emitting `#repoRemoved`. Drop any
      // local writer missing from a complete full listing in that case, but
      // refuse to wipe the entire Space if the listing unexpectedly reports
      // zero active writers while local writers still exist.
      if (gcStale && full && listed && !pass.unfinished && !pass.stopped &&
          (!publicPass || (seenActiveWriters.has(watch.authorityDid) && listedRev &&
            (!transport.spaceRev || !revBefore(listedRev, transport.spaceRev))))) {
        if (seenActiveWriters.size === 0 && local.size > 0) {
          this.logger.warn(
            `[spaces] skipping 72h GC prune: full writer listing returned no active writers while ${local.size} local writers exist`,
          );
        } else {
          // A failed writer may never have reached its first checkpoint.
          // Do not keep retrying it forever after the removal aged out.
          const candidates = publicPass ? new Set([...local.keys(), ...failures.keys()]) : local.keys();
          for (const repoDid of candidates) {
            if (pass.stopped) break;
            if (!seenActiveWriters.has(repoDid)) await remove(repoDid);
          }
        }
      }

      // Writers that failed earlier are retried from the retry list: an
      // incremental listing will not mention them again until they write.
      for (const repoDid of failures.keys()) {
        if (pass.stopped) break;
        if (!attempted.has(repoDid)) await sync(repoDid);
      }
      // A writer left part-way through a rewrite keeps the whole Space
      // closed, and a worker that died there recorded no failure. Finish it
      // on every pass, whether or not the listing mentions it.
      for (const state of local.values()) {
        if (pass.stopped) break;
        if (state.incomplete && !attempted.has(state.repoDid)) await sync(state.repoDid);
      }
      if (pass.halted) return;

      const now = Date.now();
      const latestWatch = await getSpaceWatch(this.db, watch.spaceUri);
      const remainingFailures = await listRepoFailures(this.db, watch);
      // An anonymous grant requires the full set of verified targets. Read
      // the token before comparing; a concurrent commit invalidates approval.
      // Cover both this caller's issuance and the credential used for this pass.
      // Only an already certified incremental cursor can stand in for an
      // unchanged authority absent from the listing.
      const issuedRev = verification ? verification.spaceRev : direct?.transport.spaceRev ?? transport.spaceRev;
      const clock = direct ? await writerClock(this.db, spaceUri, watch.generation) : null;
      const states = publicPass || direct || verification ? await listRepoStates(this.db, watch) : null;
      const authority = states ? states.find(state => state.repoDid === watch.authorityDid)
        : await getRepoState(this.db, watch, watch.authorityDid);
      const target = targets.get(watch.authorityDid) ??
        (!full && !attempted.has(watch.authorityDid) && prior ? { rev: prior.rev, hash: prior.commitHash } : undefined);
      const processed = listedRev ?? (!full ? watch.spaceRev : null);
      const complete = listed && !pass.unfinished && !pass.stopped &&
        latestWatch?.generation === watch.generation && latestWatch.status === "active" &&
        processed && (publicPass || latestWatch.spaceRev === processed) &&
        [issuedRev, options.issuedRev, transport.spaceRev, watch.spaceRev].every(
          rev => !rev || !revBefore(processed, rev)) &&
        (!verification || isValidTid(issuedRev)) &&
        !remainingFailures.some(f => f.repoDid === watch.authorityDid) &&
        authority && target && target.rev === authority.rev && bytesEqual(target.hash, authority.commitHash) &&
        (!verifiedPolicy || (await checkpointPolicy(this.db, authority))?.policy_cid === verifiedPolicy);
      if (complete && authority && processed && !publicPass)
        await markAuthoritySynced(this.db, watch, startedAt, processed, authority);
      if (complete && authority && states && !remainingFailures.length) {
        if (states.length === targets.size && states.every(state => {
          const target = targets.get(state.repoDid);
          return target && target.rev === state.rev && bytesEqual(target.hash, state.commitHash);
        })) {
          if (verification) verification.complete = true;
          if (publicPass) publicPass.authority = authority;
          if (direct && clock) await this.approveDirectSet(watch, direct, clock.token, authority);
        }
      }
      if (publicPass) return;
      const earliestRetryAt = remainingFailures.reduce(
        (min, item) => Math.min(min, item.retryAfter),
        Number.POSITIVE_INFINITY,
      );
      let nextReconcileAt =
        now + (this.config.reconcileIntervalMs ?? 5 * 60_000);
      if (Number.isFinite(earliestRetryAt)) {
        nextReconcileAt = Math.min(
          nextReconcileAt,
          Math.max(now, earliestRetryAt),
        );
      }
      if (
        this.notificationsEnabled() &&
        this.config.renewCredential &&
        latestWatch?.registrationExpiresAt
      ) {
        const renewAt =
          Date.parse(latestWatch.registrationExpiresAt) -
          this.renewalWindowMs();
        if (Number.isFinite(renewAt)) {
          nextReconcileAt = Math.min(
            nextReconcileAt,
            Math.max(now + 10_000, renewAt),
          );
        }
      }
      await updateWatch(this.db, watch.spaceUri, {
        status: "active",
        error: null,
        reconciledAt: now,
        // Unfinished work is due again on the next pass, not a full interval
        // later.
        nextReconcileAt: pass.unfinished ? now : nextReconcileAt,
        consecutiveFailures: 0,
        fullReconciledAt: full && listed && !pass.unfinished ? now : undefined,
        expectedGeneration: watch.generation,
        expectedStatus: "active",
      });
    } catch (error) {
      if (
        authorityPds &&
        error instanceof SpaceProtocolError &&
        (error.deleted || error.outcome !== "unavailable")
      ) {
        // Before deleting, pausing or dropping anything on this answer: was
        // it from a host the authority has left? Then ask its new host once.
        let moved: string | null;
        try {
          moved = await this.identities.movedFrom(
            watch.authorityDid,
            authorityPds,
          );
        } catch (lookup) {
          // Cannot tell: act on nothing, back off like an outage.
          error = lookup;
          moved = null;
        }
        if (moved && !options.movedRetry)
          return this.reconcileSpace(spaceUri, {
            ...options,
            deadline,
            movedRetry: true,
          });
        if (moved) error = new Error("The authority's host changed again");
      }
      if (publicPass) throw error;
      if (error instanceof SpaceProtocolError && error.deleted) {
        await this.deleteSpace(watch);
        return;
      }
      // Do not let stale work pause a concurrently reauthorized connection.
      if (await this.invalidateRevoked(watch, credential, error)) throw error;
      const outcome =
        error instanceof SpaceProtocolError ? error.outcome : "unavailable";
      // The authority refused: pause. The authority did not accept our own
      // credential (expired by its clock, or one it cannot check): forget it
      // and wait for a new one, which is not a refusal. Anything else,
      // including no credential at all, keeps the status and backs off.
      let status: WatchStatus = watch.status;
      if (outcome === "refused") status = "paused";
      else if (outcome === "reauthorize") {
        if (credential)
          await dropCredential(this.db, {
            spaceUri: watch.spaceUri,
            generation: watch.generation,
            encryptedValue: credential.encryptedValue,
          });
        if (watch.status === "active") status = "idle";
      } else if (
        error instanceof SpaceCredentialMissingError &&
        watch.status === "active"
      ) {
        status = "idle";
      }
      const failed = watch.consecutiveFailures + 1;
      await updateWatch(this.db, watch.spaceUri, {
        status,
        error: errorMessage(error).slice(0, 500),
        nextReconcileAt: Date.now() + watchBackoff(failed),
        consecutiveFailures: failed,
        expectedGeneration: watch.generation,
        // A Space that was idle when the credential went missing was made
        // idle by `transport` already.
        expectedStatus:
          error instanceof SpaceCredentialMissingError &&
          watch.status === "active"
            ? "idle"
            : watch.status,
      });
      throw error;
    }
  }

  /** Remove a writer from the Space's local projection when the authority
   * announces `#repoRemoved` (or after 72h GC). The writer's records remain on
   * its PDS and will be recovered fresh if it writes again. */
  async handleRepoRemoved(
    spaceUri: string,
    repoDid: string,
    advertised?: { spaceRev?: string; prevSpaceRev?: string },
    options: { deadline?: number; publicPass?: PublicPass; expectedGeneration?: number } = {},
  ): Promise<SyncRepoResult> {
    const watch = await getSpaceWatch(this.db, spaceUri);
    if (!watch || !canSync(watch, options.publicPass, options.expectedGeneration))
      return { outcome: "skipped", catchUp: false };
    const alreadyPast = (checkpointRev: string | null): boolean =>
      Boolean(
        advertised?.spaceRev &&
        checkpointRev &&
        !revBefore(checkpointRev, advertised.spaceRev),
      );
    // Ignore stale/duplicate removal notices whose spaceRev is already at or
    // behind the processed checkpoint so delayed deliveries never wipe newer data.
    if (alreadyPast(watch.spaceRev))
      return { outcome: "unchanged", catchUp: false };
    const settle = async (
      outcome: SyncRepoOutcome,
    ): Promise<SyncRepoResult> => ({
      outcome,
      catchUp: advertised?.spaceRev
        ? !(await advanceSpaceRev(this.db, watch, {
            spaceRev: advertised.spaceRev,
            prevSpaceRev: advertised.prevSpaceRev,
            contiguousOnly: true,
          }))
        : false,
    });
    const owner = crypto.randomUUID();
    for (let attempt = 0; ; attempt++) {
      if (
        await acquireSyncLease(this.db, {
          spaceUri,
          generation: watch.generation,
          repoDid,
          owner,
          ttlMs: SYNC_LEASE_TTL_MS,
        })
      )
        break;
      const delay = advertised?.spaceRev ? CHASE_DELAYS_MS[attempt] : undefined;
      if (
        delay === undefined ||
        (options.deadline !== undefined &&
          Date.now() + delay >= options.deadline)
      )
        return { outcome: "busy", catchUp: false };
      await sleep(delay);
    }
    const assertLease = async (): Promise<void> => {
      if (
        !(await renewSyncLease(this.db, {
          spaceUri,
          generation: watch.generation,
          repoDid,
          owner,
          ttlMs: SYNC_LEASE_TTL_MS,
        }))
      ) {
        throw new SyncLeaseLostError();
      }
    };
    const fence = () =>
      syncLeaseFenceStatements(this.db, {
        spaceUri,
        generation: watch.generation,
        repoDid,
        owner,
        publicAttempt: options.publicPass?.attempt,
      });
    try {
      const currentWatch = await getSpaceWatch(this.db, spaceUri);
      if (
        !currentWatch ||
        currentWatch.generation !== watch.generation ||
        !canSync(currentWatch, options.publicPass)
      )
        return { outcome: "skipped", catchUp: false };
      if (alreadyPast(currentWatch.spaceRev))
        return { outcome: "unchanged", catchUp: false };
      const state = await getRepoState(this.db, watch, repoDid);
      if (state) {
        await assertLease();
        await this.removeWriter(watch, state, fence, { clearFailure: true });
      } else {
        await clearRepoFailure(this.db, watch, repoDid, options.publicPass ? fence() : undefined);
      }
      return await settle("removed");
    } catch (error) {
      if (error instanceof SyncLeaseLostError)
        return { outcome: "busy", catchUp: false };
      throw error;
    } finally {
      await releaseSyncLease(this.db, {
        spaceUri,
        generation: watch.generation,
        repoDid,
        owner,
      });
    }
  }

  /** Bring one writer's repo current.
   *
   * Only Space-level failures are thrown: the authority (or this service's
   * own credential state) says the Space is deleted, access is gone, or the
   * credential is revoked. A writer's host is authoritative for that writer's
   * repo and nothing else, so its failures are recorded with backoff and
   * reported as `failed`; when such a host makes a Space-level claim, the
   * authority is asked to confirm before anything is paused or purged. */
  async syncRepo(
    spaceUri: string,
    repoDid: string,
    advertised?: {
      rev?: string;
      hash?: Uint8Array;
      /** Sequencing from an authority-forwarded notification. */
      spaceRev?: string;
      prevSpaceRev?: string;
    },
    options: {
      deadline?: number;
      /** Wait briefly for another worker's sync of this writer to finish
       * rather than answer "busy" at once. */
      waitForLease?: boolean;
      publicPass?: PublicPass;
      requirePolicy?: boolean;
      expectedGeneration?: number;
    } = {},
  ): Promise<SyncRepoResult> {
    const watch = await getSpaceWatch(this.db, spaceUri);
    if (!watch || !canSync(watch, options.publicPass, options.expectedGeneration))
      return { outcome: "skipped", catchUp: false };
    // Once the writer is current or on the retry list the notification is
    // processed, and the checkpoint may move if nothing before it was missed.
    const settle = async (
      outcome: SyncRepoOutcome,
    ): Promise<SyncRepoResult> => ({
      outcome,
      catchUp: advertised?.spaceRev
        ? !(await advanceSpaceRev(this.db, watch, {
            spaceRev: advertised.spaceRev,
            prevSpaceRev: advertised.prevSpaceRev,
            contiguousOnly: true,
          }))
        : false,
    });
    const alreadyApplied = async (): Promise<boolean> => {
      if (!advertised?.rev) return false;
      const state = await getRepoState(this.db, watch, repoDid);
      if (!state || revBefore(state.rev, advertised.rev)) return false;
      return !(
        state.rev === advertised.rev &&
        advertised.hash &&
        !bytesEqual(state.commitHash, advertised.hash)
      );
    };
    const owner = crypto.randomUUID();
    for (let attempt = 0; ; attempt++) {
      // Duplicate and out-of-order notifications cost one local read.
      if (await alreadyApplied()) return settle("unchanged");
      if (
        await acquireSyncLease(this.db, {
          spaceUri,
          generation: watch.generation,
          repoDid,
          owner,
          ttlMs: SYNC_LEASE_TTL_MS,
        })
      )
        break;
      // Another worker is syncing this writer, possibly from before the
      // notified write. Wait briefly for it rather than dropping the update.
      const delay =
        advertised?.rev || options.waitForLease
          ? CHASE_DELAYS_MS[attempt]
          : undefined;
      if (
        delay === undefined ||
        (options.deadline !== undefined &&
          Date.now() + delay >= options.deadline)
      )
        return { outcome: "busy", catchUp: false };
      await sleep(delay);
    }
    // Every durable stage renews this owner token first. Work may outlive the
    // original TTL while downloading/verifying, but a worker that loses the
    // lease is fenced before it can resume projection or checkpoint writes.
    const assertLease = async (): Promise<void> => {
      if (
        !(await renewSyncLease(this.db, {
          spaceUri,
          generation: watch.generation,
          repoDid,
          owner,
          ttlMs: SYNC_LEASE_TTL_MS,
        }))
      ) {
        throw new SyncLeaseLostError();
      }
    };
    const fence = () =>
      syncLeaseFenceStatements(this.db, {
        spaceUri,
        generation: watch.generation,
        repoDid,
        owner,
        publicAttempt: options.publicPass?.attempt,
      });
    let credential: LoadedCredentialTransport | undefined;
    let hostContacted = false;
    try {
      const currentWatch = await getSpaceWatch(this.db, spaceUri);
      if (
        !currentWatch ||
        currentWatch.generation !== watch.generation ||
        !canSync(currentWatch, options.publicPass)
      )
        return { outcome: "skipped", catchUp: false };
      if (!options.publicPass) credential = await this.transport(watch);
      const transport = options.publicPass?.transport ?? credential!.transport;
      await assertLease();
      hostContacted = true;
      let behind = false;
      for (let attempt = 0; ; attempt++) {
        await this.syncRepoOnce(
          watch,
          repoDid,
          transport,
          assertLease,
          fence,
          options.deadline,
          options.requirePolicy,
        );
        const updated = await getRepoState(this.db, watch, repoDid);
        if (
          advertised?.hash &&
          updated &&
          advertised.rev === updated.rev &&
          !bytesEqual(updated.commitHash, advertised.hash)
        ) {
          throw new Error(
            "Synchronized commit did not match notification target hash",
          );
        }
        behind = Boolean(
          advertised?.rev && updated && revBefore(updated.rev, advertised.rev),
        );
        if (!behind) break;
        // The host has not caught up to its own notification yet.
        const delay = CHASE_DELAYS_MS[attempt];
        if (
          delay === undefined ||
          (options.deadline !== undefined &&
            Date.now() + delay >= options.deadline)
        )
          break;
        await sleep(delay);
        await assertLease();
      }
      if (behind) {
        await recordRepoFailure(this.db, watch, repoDid, {
          error: "Repo host is behind its notified revision",
          retryInMs: 30_000,
        });
      } else {
        await clearRepoFailure(this.db, watch, repoDid, options.publicPass ? fence() : undefined);
      }
      await this.config.onInvalidate?.(spaceUri);
      return await settle(behind ? "behind" : "synced");
    } catch (error) {
      if (
        error instanceof SyncLeaseLostError ||
        error instanceof SyncDeadlineExceededError
      )
        throw error;
      let spaceError: unknown;
      if (!hostContacted || error instanceof SpaceCredentialMissingError) {
        // Our own state, not a host's answer.
        spaceError = error;
      } else if (spaceClaim(error)) {
        if (repoDid === watch.authorityDid) {
          spaceError = error;
        } else {
          // A member's host cannot delete the Space, revoke or expire our
          // credential or deny access to it. Believe that only from the
          // authority.
          try {
            await this.confirmWithAuthority(
              watch,
              options.publicPass?.transport ?? credential!.transport,
            );
          } catch (confirmed) {
            spaceError = confirmed;
          }
        }
      }
      if (spaceError !== undefined) {
        if (spaceError instanceof SpaceProtocolError && spaceError.deleted) {
          await assertLease();
          await this.deleteSpace(watch);
          return { outcome: "deleted", catchUp: false };
        }
        await this.invalidateRevoked(watch, credential, spaceError);
        throw spaceError;
      }

      const takedown =
        error instanceof SpaceProtocolError && error.clientError && error.code === WRITER_TAKEDOWN;
      if (takedown) {
        // Stop serving a taken-down account's records, as public indexes do.
        // The repo is recovered in full if the account is reinstated.
        const state = await getRepoState(this.db, watch, repoDid);
        if (state) {
          await assertLease();
          await this.removeWriter(watch, state, fence);
        }
      }
      const message = errorMessage(error);
      // An unfinished rewrite closes the Space to everyone: do not let its
      // retry back off to an hour.
      const unfinished = !takedown && (await getRepoState(this.db, watch, repoDid))?.incomplete;
      const failure = await recordRepoFailure(this.db, watch, repoDid, {
        error: message,
        retryInMs: takedown ? REPO_FAILURE_MAX_BACKOFF_MS : unfinished ? REBUILD_RETRY_MS : undefined,
        fence: options.publicPass ? fence() : undefined,
      });
      this.logger.warn(
        `[spaces] a writer's sync failed (${failure.failures}x): ${describeFailure(error)}`,
      );
      return await settle("failed");
    } finally {
      await releaseSyncLease(this.db, {
        spaceUri,
        generation: watch.generation,
        repoDid,
        owner,
      });
    }
  }

  private async syncRepoOnce(
    watch: SpaceWatch,
    repoDid: string,
    transport: SpaceCredentialTransport,
    assertLease: () => Promise<void>,
    fence: () => Statement[],
    deadline?: number,
    requirePolicy = false,
  ): Promise<void> {
    const state = await getRepoState(this.db, watch, repoDid);
    // Upgrade old checkpoints with no whole-repo policy evidence via STAR. An
    // unfinished rewrite is no base for an incremental read: recover in full.
    if (!state || state.incomplete || (requirePolicy && repoDid === watch.authorityDid && !(await checkpointPolicy(this.db, state))?.policy_cid)) {
      try {
        await this.recoverRepo(watch, repoDid, transport, assertLease, fence);
      } catch (error) {
        // A repo that has never been written (or was GC'd after being cleared)
        // answers RepoNotFound; treat it as an empty repo.
        if (error instanceof SpaceProtocolError && error.repoNotFound) {
          if (state) {
            await assertLease();
            await this.removeWriter(watch, state, fence, { clearFailure: true });
          }
          return;
        }
        throw error;
      }
      return;
    }
    try {
      await this.incrementalRepo(
        watch,
        state,
        transport,
        assertLease,
        deadline,
        fence,
      );
    } catch (error) {
      if (error instanceof SpaceProtocolError && error.repoNotFound) {
        await assertLease();
        await this.removeWriter(watch, state, fence, { clearFailure: true });
        return;
      }
      if (
        error instanceof SyncLeaseLostError ||
        error instanceof SyncDeadlineExceededError ||
        error instanceof SpaceCredentialMissingError ||
        spaceClaim(error) ||
        (error instanceof SpaceProtocolError &&
          WRITER_UNAVAILABLE.has(error.code))
      )
        throw error;
      this.logger.warn(
        `[spaces] incremental sync fell back to recovery: ${describeFailure(error)}`,
      );
      try {
        await this.recoverRepo(watch, repoDid, transport, assertLease, fence);
      } catch (recoveryError) {
        if (
          recoveryError instanceof SpaceProtocolError &&
          recoveryError.repoNotFound
        ) {
          await assertLease();
          await this.removeWriter(watch, state, fence, { clearFailure: true });
          return;
        }
        throw recoveryError;
      }
    }
  }

  private async incrementalRepo(
    watch: SpaceWatch,
    local: SpaceRepoState,
    transport: SpaceCredentialTransport,
    assertLease: () => Promise<void>,
    deadline?: number,
    fence: () => Statement[] = () => [],
  ): Promise<void> {
    let writerPds = await this.identities.resolvePds(local.repoDid);
    const state = RepoCommit.fromState(local.ltHash);
    const finalProjectionOps = new Map<
      string,
      { operation: RepoOp; order: number }
    >();
    let operationCount = 0;
    let policyCid = local.repoDid === watch.authorityDid ? (await checkpointPolicy(this.db, local))?.policy_cid ?? null : null;
    let cursor: string | undefined;
    let commit: SpaceCommit | undefined;
    do {
      const remainingMs =
        deadline === undefined ? undefined : deadline - Date.now();
      if (remainingMs !== undefined && remainingMs <= 0) {
        throw new SyncDeadlineExceededError();
      }
      const signal =
        remainingMs === undefined
          ? undefined
          : AbortSignal.timeout(Math.max(1, remainingMs));
      let page;
      try {
        page = await this.verifiedOps(
          transport,
          writerPds,
          {
            space: watch.spaceUri as SpaceRefString,
            repo: local.repoDid as DidString,
            since: local.rev,
            cursor,
            limit: Math.min(
              1000,
              this.budget.maxIncrementalOperations - operationCount + 1,
            ),
          },
          { signal },
        );
        writerPds = page.writerPds;
      } catch (error) {
        if (signal?.aborted) throw new SyncDeadlineExceededError();
        throw error;
      }
      for (const operation of page.ops) {
        operationCount++;
        if (operationCount > this.budget.maxIncrementalOperations) {
          throw new Error(
            "Incremental sync exceeds the bounded operation limit",
          );
        }
        state.applyOp({
          collection: operation.collection,
          rkey: operation.rkey,
          cid: operation.cid ? parseCid(operation.cid) : null,
          prev: operation.prev ? parseCid(operation.prev) : null,
        });
        if (operation.collection === POLICY_COLLECTION && operation.rkey === "self") policyCid = operation.cid;
        if (!collectionAllowed(this.config, watch, operation.collection))
          continue;
        finalProjectionOps.set(`${operation.collection}\0${operation.rkey}`, {
          operation,
          order: operationCount,
        });
      }
      cursor = page.cursor;
      // listRepoOps returns the repo's current commit (with MAC) on every page;
      // compare against the running set hash once the final page has no cursor.
      if (!page.cursor) commit = page.commit;
      // A cursor proves that at least one more whole-repo operation remains.
      if (cursor && operationCount >= this.budget.maxIncrementalOperations) {
        throw new Error("Incremental sync exceeds the bounded operation limit");
      }
    } while (cursor);
    if (!commit)
      throw new Error("Incremental operation log did not reach a commit");
    if (!state.matches(commit))
      throw new Error("Incremental LtHash verification failed");

    // A host can inline only values that are still current when it serves a
    // page. Keep applying every operation to RepoCommit above, but project only
    // the last operation for each path. Earlier value-less creates/updates are
    // thereby omitted only after a later operation confirms they were stale.
    const events: IngestEvent[] = [];
    let anyPrepared = false;
    const operations = [...finalProjectionOps.values()]
      .sort((left, right) => left.order - right.order)
      .map(({ operation }) => operation);
    for (const operation of operations) {
      if (operation.cid && operation.value === undefined) {
        throw new Error(
          "Current incremental operation omitted its record value",
        );
      }
      // A valid commit authenticates CIDs, not the inline values. Check these
      // before ingest can silently drop a bad value but commit its checkpoint,
      // even if application-level CID validation is disabled.
      if (operation.cid) {
        const serialized = await serializeRecord(
          operation.collection,
          operation.rkey,
          operation.value!,
        );
        if (!serialized.cid.equals(parseCid(operation.cid))) {
          throw new Error("Incremental record CID verification failed");
        }
      }
      const observedAt = Date.now() * 1000;
      const source = operation.cid
        ? (lexToJson(operation.value!) as Record<string, unknown>)
        : undefined;
      // The app's hook sees only a value whose CID was verified above. A
      // cleaned value keeps that source CID; null leaves the record out.
      const { value, prepared } = source
        ? this.prepareValue(operation.collection, source)
        : { value: undefined, prepared: false };
      const event = createIngestEvent({
        uri: formatSpaceRecordUri({
          spaceUri: watch.spaceUri,
          writerDid: local.repoDid,
          collection: operation.collection,
          rkey: operation.rkey,
        }),
        did: local.repoDid,
        collection: operation.collection,
        rkey: operation.rkey,
        operation: operation.cid
          ? operation.prev
            ? "update"
            : "create"
          : "delete",
        cid: operation.cid,
        value: value ?? source,
        timeUs: recordTimeUs(
          prepared && value ? value : operation.value,
          operation.collection,
          this.config.projection,
          observedAt,
        ),
        indexedAt: observedAt,
        source: {
          id: `space:${watch.spaceUri}:${watch.generation}`,
          revision: operation.rev,
          time_us: observedAt,
          cursor: prepared ? PREPARED : null,
        },
      });
      if (source) {
        const failure =
          value === null
            ? "lexicon_validation"
            : await validateCanonicalRecord(
                prepared
                  ? this.config.preparedProjection!
                  : this.config.projection,
                event,
                value!,
              );
        if (failure === "lexicon_validation") {
          // MAC, whole-repo LtHash and this value's CID are already verified.
          // Exclude an invalid current record instead of keeping its previous
          // valid value. Preserve the source CID/revision in the tombstone so
          // projection, derived state and checkpoint advance atomically.
          events.push({ ...event, operation: "delete", record: null });
          continue;
        }
        if (failure) {
          throw new Error(`Incremental record validation failed: ${failure}`);
        }
        if (prepared) anyPrepared = true;
      }
      events.push(event);
    }
    await assertLease();
    const checkpoint = saveRepoStateStatement(this.db, {
      spaceUri: local.spaceUri,
      spaceGeneration: local.spaceGeneration,
      repoDid: local.repoDid,
      pdsUrl: writerPds,
      rev: commit.rev,
      ltHash: state.setHash.state(),
      commitHash: commit.data,
    });
    const trailingStatements = [checkpoint];
    if (events.length || local.rev !== commit.rev || !bytesEqual(local.commitHash, commit.data))
      trailingStatements.push(writerChanged(this.db, watch.spaceUri, watch.generation));
    if (local.repoDid === watch.authorityDid)
      trailingStatements.push(policyCheckpoint(this.db, watch.spaceUri, watch.generation, commit.rev, commit.data, policyCid));
    trailingStatements.push(...fence());
    if (events.length) {
      // Every CID here was verified against its source above; a cleaned value
      // no longer hashes to its source CID, so core must not re-check it.
      const ingestConfig = anyPrepared
        ? this.config.preparedProjection!
        : this.config.projection;
      await ingestRecords(this.db, events, ingestConfig, {
        projection: createIsolatedProjection(this.scope(watch), this.config.orders),
        trailingStatements,
        skipDiagnostics: true,
      });
    } else {
      await this.db.batch(trailingStatements);
    }
  }

  private async verifiedOps(
    transport: SpaceCredentialTransport,
    writerPds: string,
    input: Parameters<typeof listRepoOps>[2],
    options: { signal?: AbortSignal },
  ): Promise<ListRepoOpsOutput & { writerPds: string }> {
    const read = async (endpoint: string, forceRefreshKem: boolean) => {
      const kemDidKey = await this.identities.resolveKemKey(
        input.repo,
        forceRefreshKem,
      );
      const resolvedEndpoint = forceRefreshKem
        ? await this.identities.resolvePds(input.repo)
        : endpoint;
      if (input.repo === parseSpaceUri(input.space).authorityDid)
        await this.checkHost(input.space, resolvedEndpoint);
      const page = await listRepoOps(transport, resolvedEndpoint, input, {
        ...options,
        kemDidKey,
      });
      if (!page.commit)
        throw new Error("Incremental operation page omitted commit");
      verifyCommit(page.commit, {
        space: input.space,
        repo: input.repo,
        keyShare: page.keyShare,
        sharedSecret: page.sharedSecret,
        headers: page.headers,
      });
      return { ...page, writerPds: resolvedEndpoint };
    };
    try {
      return await read(writerPds, false);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (error instanceof SpaceProtocolError) {
        if (writerHostLeft(error)) {
          // A writer who recently migrated PDS may hit a cached old host that
          // answers RepoNotFound, RepoDeactivated or a refusal; look again
          // before believing it.
          const moved = await this.identities.movedFrom(input.repo, writerPds);
          if (moved) return read(moved, false);
        }
        throw error;
      }
      return read(writerPds, true);
    }
  }

  private async recoverRepo(
    watch: SpaceWatch,
    repoDid: string,
    transport: SpaceCredentialTransport,
    assertLease: () => Promise<void>,
    fence: () => Statement[] = () => [],
  ): Promise<void> {
    let writerPds = await this.identities.resolvePds(repoDid);
    const recover = async (forceRefresh: boolean) => {
      const kemDidKey = await this.identities.resolveKemKey(
        repoDid,
        forceRefresh,
      );
      if (forceRefresh) writerPds = await this.identities.resolvePds(repoDid);
      if (repoDid === watch.authorityDid) await this.checkHost(watch.spaceUri, writerPds);
      const response = await getRepoStar(transport, writerPds, {
        space: watch.spaceUri,
        repo: repoDid,
        kemDidKey,
        maxBytes: this.config.maxRepoStarBytes,
      });
      return verifyRepoStarFull([response.bytes], {
        space: watch.spaceUri as SpaceRefString,
        repo: repoDid as DidString,
        keyShare: response.keyShare,
        sharedSecret: response.sharedSecret,
        headers: response.headers,
      });
    };
    let recovered;
    try {
      recovered = await recover(false);
    } catch (error) {
      const moved =
        error instanceof SpaceProtocolError && writerHostLeft(error)
          ? await this.identities.movedFrom(repoDid, writerPds)
          : null;
      if (moved) {
        writerPds = moved;
        recovered = await recover(false);
      } else if (error instanceof SpaceProtocolError && error.repoNotFound) {
        throw error;
      } else if (error instanceof SpaceCredentialMissingError) {
        throw error;
      } else if (
        error instanceof SpaceProtocolError &&
        (error.deleted ||
          error.outcome !== "unavailable" ||
          error.code === "RepoTooLarge" ||
          error.code === "UpstreamTimeout" ||
          WRITER_UNAVAILABLE.has(error.code))
      ) {
        throw error;
      } else {
        recovered = await recover(true);
      }
    }
    const events: IngestEvent[] = [];
    const prepared = new Set<IngestEvent>();
    const observedAt = Date.now() * 1000;
    for (const record of recovered.records) {
      if (!collectionAllowed(this.config, watch, record.collection)) continue;
      const cid = record.cid.toString();
      const prep = this.prepareValue(
        record.collection,
        lexToJson(record.record) as Record<string, unknown>,
      );
      if (prep.value === null) continue; // left out, as an invalid record is
      const event = createIngestEvent({
        uri: formatSpaceRecordUri({
          spaceUri: watch.spaceUri,
          writerDid: repoDid,
          collection: record.collection,
          rkey: record.rkey,
        }),
        did: repoDid,
        collection: record.collection,
        rkey: record.rkey,
        operation: "create",
        cid,
        value: prep.value,
        timeUs: recordTimeUs(
          prep.prepared ? prep.value : record.record,
          record.collection,
          this.config.projection,
          observedAt,
        ),
        indexedAt: observedAt,
        source: {
          id: `space:${watch.spaceUri}:${watch.generation}`,
          revision: recovered.commit.rev,
          time_us: observedAt,
          cursor: prep.prepared ? PREPARED : null,
        },
      });
      // As on the incremental path: an invalid current record is left out
      // (and removed below if held), anything else stops the recovery before
      // a row changes.
      const failure = await validateCanonicalRecord(
        prep.prepared ? this.config.preparedProjection! : this.config.projection,
        event,
        prep.value,
      );
      if (failure === "lexicon_validation") continue;
      if (failure) throw new Error(`Recovery record validation failed: ${failure}`);
      if (prep.prepared) prepared.add(event);
      events.push(event);
    }

    // One copy, rewritten where it stands. Only what differs from the repo
    // just verified is written: records that are new or have another CID, and
    // a removal for everything held that the repo no longer has (or that is
    // no longer kept). An interrupted earlier attempt is simply part of what
    // is held, so a retry converges on the same result. The same CID is the
    // same stored value only where the app's hook cleaned neither: a cleaned
    // value is written again, so a changed or removed hook takes effect here.
    const scope = this.scope(watch);
    const held = await listIsolatedWriterRecords(this.db, scope, repoDid);
    const unchanged = new Map(
      held.filter((row) => row.cursor !== PREPARED).map((row) => [row.uri, row.cid]),
    );
    const kept = new Set(events.map((event) => event.uri));
    const mutations: IngestEvent[] = events.filter(
      (event) => prepared.has(event) || unchanged.get(event.uri) !== event.cid,
    );
    for (const row of held) {
      if (kept.has(row.uri)) continue;
      mutations.push(
        createIngestEvent({
          uri: row.uri,
          did: repoDid,
          collection: row.collection,
          rkey: row.rkey,
          operation: "delete",
          cid: null,
          timeUs: observedAt,
          indexedAt: observedAt,
          source: {
            id: `space:${watch.spaceUri}:${watch.generation}`,
            revision: recovered.commit.rev,
            time_us: observedAt,
          },
        }),
      );
    }
    const ingest = async (chunk: IngestEvent[], trailingStatements: Statement[]) => {
      if (!chunk.length) return this.db.batch(trailingStatements);
      // verifyRepoStarFull checked every CID; see incrementalRepo.
      const ingestConfig = chunk.some((event) => prepared.has(event))
        ? this.config.preparedProjection!
        : this.config.projection;
      // Every record here passed validation above, so none is dropped. One
      // that a collection's `recordFilter` turns down is projected as a
      // removal in the same transaction.
      await ingestRecords(this.db, chunk, ingestConfig, {
        projection: createIsolatedProjection(scope, this.config.orders),
        authoritativeSourceObservation: true,
        skipDiagnostics: true,
        trailingStatements,
      });
    };
    const complete = () => [
      saveRepoStateStatement(this.db, {
        spaceUri: watch.spaceUri,
        spaceGeneration: watch.generation,
        repoDid,
        pdsUrl: writerPds,
        rev: recovered.commit.rev,
        ltHash: RepoCommit.fromRecords(recovered.records).setHash.state(),
        commitHash: recovered.commit.data,
      }),
      writerChanged(this.db, watch.spaceUri, watch.generation),
      ...(repoDid === watch.authorityDid ? [policyCheckpoint(this.db, watch.spaceUri, watch.generation,
        recovered.commit.rev, recovered.commit.data,
        recovered.records.find(r => r.collection === POLICY_COLLECTION && r.rkey === "self")?.cid.toString() ?? null)] : []),
      ...fence(),
    ];
    const chunkSize = this.budget.recoveryBatchSize;
    await assertLease();
    if (mutations.length <= chunkSize) {
      // The usual case: rows, derived state and checkpoint in one transaction.
      await ingest(mutations, complete());
      return;
    }
    // Too much for one transaction. Say so durably before the first row
    // changes; the Space is not served again until the checkpoint below.
    await this.db.batch([
      ...beginRepoRebuildStatements(this.db, watch, repoDid, writerPds),
      writerChanged(this.db, watch.spaceUri, watch.generation),
      ...fence(),
    ]);
    for (let offset = 0; offset < mutations.length; offset += chunkSize) {
      await assertLease();
      await ingest(mutations.slice(offset, offset + chunkSize), fence());
    }
    await assertLease();
    await this.db.batch(complete());
  }

  private async deleteSpace(watch: SpaceWatch): Promise<void> {
    await hideDeletedSpace(this.db, watch);
    await purgeSpaceGeneration(this.db, this.config.projection, watch);
    await this.config.onInvalidate?.(watch.spaceUri);
  }

  private async removeWriter(
    watch: SpaceWatch,
    state: SpaceRepoState,
    fence: () => Statement[],
    options: { clearFailure?: boolean } = {},
  ): Promise<void> {
    // Rows and checkpoint leave together. An unfinished rewrite of
    // this writer ends here too: its marker is the checkpoint row.
    await this.db.batch([
      ...deleteIsolatedWriterStatements(
        this.db,
        this.config.projection,
        this.scope(watch),
        state.repoDid,
      ),
      deleteRepoStateStatement(this.db, watch, state.repoDid),
      writerChanged(this.db, watch.spaceUri, watch.generation),
      ...(options.clearFailure
        ? [clearRepoFailureStatement(this.db, watch, state.repoDid)]
        : []),
      ...fence(),
    ]);
    await this.config.onInvalidate?.(watch.spaceUri);
  }
}
