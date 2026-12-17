import { isValidTid } from "@atproto/syntax";
import {
  bindRecordValidationProvider,
  createExactServiceAuthGate,
  prepareRecordValidation,
  resolveConfig,
  validateConfig,
  type ContrailConfig,
  type Database,
} from "@atmo-dev/contrail";
import type { AuthenticatedPdsSession } from "./consumer";
import { queryIsolatedRecords } from "./isolated-projection";
import {
  nameSpacePeople,
  type SpacePeopleOptions,
  type SpacePerson,
} from "./people";
import { delegationFailure, type DelegationFailure } from "./crypto";
import {
  authorizeSpaceSync,
  describeFailure,
  SpaceCredentialMissingError,
  SpaceIdentityResolver,
  SpaceProtocolError,
  type NotifyRegistration,
  type ProtocolOptions,
  type SpaceFailureOutcome,
} from "./protocol";
import {
  revokeAccessLeases,
  renewableAuthority,
  requireAuthorityRev,
  revBefore,
  deleteExpiredAccessLeases,
  ensureSpaceWatch,
  getRepoState,
  getSpaceWatch,
  listRepoStates,
  loadMemberList,
  saveMemberList,
  hideDeletedSpace,
  initSpacesStorage,
  invalidateAccessLease,
  listConnectedSpaceWatches,
  listInvitedSpaceWatches,
  listRepoFailures,
  getAuthoritySyncedAt,
  markAuthoritySynced,
  certifiedAuthority,
  loadAccessLease,
  loadReadGrant,
  purgeSpaceGeneration,
  rebuildState,
  rediscoverSpace,
  saveAccessLease,
  saveCredential,
  spaceNotifyToken,
  updateWatch,
  verifyNotifyToken,
  watchesWhole,
  type SpaceWatch,
} from "./storage";
import {
  resolveSpacesSyncBudget,
  spaceTypePolicies,
  SpacesSyncEngine,
  SyncDeadlineExceededError,
  type CredentialRenewal,
  type NotificationRegistrationMode,
  type PrepareSpaceRecord,
  type SpacesSyncBudgetOptions,
  type SpaceTypeConfig,
} from "./sync";
import { parseSpaceRecordUri, parseSpaceUri, spaceProjectionKey } from "./uri";
import { createSpaceRecordValidation } from "./validation";
import {
  planSnapshot,
  readTogether,
  SnapshotUnsupportedError,
  type SpaceSnapshot,
  type SpaceSnapshotInput,
} from "./snapshot";
import { followPublic, publicEdition, unfollowPublic, type PublicFollow } from "./public-watch";
import { anonymousFence, beginDirect, denyPublic, directEdition } from "./anonymous";
import { isSyncedSpacePolicy } from "./policy";

const SYNC_SPACE_METHOD = "syncSpace";
const SUBSCRIBE_SPACE_METHOD = "subscribeSpace";
const LIST_SPACES_METHOD = "listSpaces";
const LIST_SPACE_RECORDS_METHOD = "listSpaceRecords";
const GET_SPACE_RECORD_METHOD = "getSpaceRecord";
const READ_SPACE_METHOD = "readSpace";
/** One `readSpace` session: how many reads, and for how long. */
const READ_SESSION_READS = 100;
const READ_SESSION_MS = 30_000;

/** What a `readSpace` callback threw, carried out past the wrapper that
 * turns every other error into a `SpacesRuntimeError`. */
class SessionFailure {
  constructor(readonly thrown: unknown) {}
}

export interface SpaceAuthorizationInput {
  /** Undefined when a managing-app `checkAccess` call has no `repo`
   * (unauthenticated public-read check). */
  userDid?: string;
  spaceUri: string;
  action: "read" | "write";
  method: string;
  clientId?: string;
}

export interface SpacesWorkerEnv {
  [key: string]: unknown;
}

export type { PublicFollow } from "./public-watch";
export interface PublicSnapshot {
  generation: number;
  checkedAt: string;
  expiresAt: string;
  records: (Record<string, unknown> | null)[];
}

/** What one `listSpaceRecords` call takes besides the person and the Space. */
export interface SpaceListInput {
  collection: string;
  limit?: number;
  cursor?: string;
  search?: string;
  did?: string;
  filters?: Record<string, string>;
  /** Match any of up to 80 strings on one queryable field. May include did and pagination. */
  filterIn?: { field: string; values: readonly string[] };
  rangeFilters?: Record<string, { min?: string; max?: string }>;
}

/** One person's reads of one Space inside `readSpace`. Local reads only. It
 * stops working when the callback returns. */
export interface SpaceReader {
  /** The Space generation every read here comes from. */
  readonly generation: number;
  /** When the authority last accepted this person's own delegation, while
   * that grant is live. */
  readonly grantedAt?: string;
  /** As `getSpaceFreshness`. */
  freshness(): Promise<{ generation: number; authoritySyncedAt?: string }>;
  /** As `listSpaceRecords`. */
  listRecords<T = Record<string, unknown>>(
    input: SpaceListInput,
  ): Promise<{
    records: T[];
    cursor?: string;
    references: Record<string, Record<string, unknown>>;
  }>;
  /** As `getSpaceRecords`. */
  getRecords<T = Record<string, unknown>>(input: {
    collection: string;
    uris: readonly string[];
  }): Promise<{ records: (T | null)[] }>;
}

/** The stored copy of an authority's own Spaces, read as that authority,
 * for one `localAccess` decision. Each answer is null for a Space that is not
 * served here (not synced, paused, another authority's, or vetoed by
 * `allowStored`). Nothing is kept between decisions. */
export interface StoredSpaces {
  generation(space: string): Promise<number | null>;
  /** `getSpaceFreshness().authoritySyncedAt`, in milliseconds. */
  authoritySyncedAt(space: string): Promise<number | null>;
  /** Exact records in input order, null for each missing one. */
  records(
    space: string,
    collection: string,
    uris: readonly string[],
  ): Promise<(Record<string, unknown> | null)[] | null>;
}

/** A `localAccess` answer that also names what it rests on. A read that
 * checks again before it answers (`readSpace`, `getSpaceRecords`) is
 * released only if the second answer carries the same `evidence`. */
export interface LocalAccessAnswer {
  read: boolean;
  evidence?: string;
}

export interface IntegratedSpacesRuntime {
  /** Extensions must wait for layout validation before initializing their own tables. */
  ready?(): Promise<void>;
  /** Trusted app configuration, not a browser operation. No network I/O. */
  follow(input: PublicFollow): Promise<void>;
  unfollow(input: { space: string }): Promise<void>;
  /** Local-only. Null unless a complete, current, independently authorized
   * anonymous edition exists. Up to 20 exact authority-authored records. */
  getPublicSnapshot(input: { space: string; uris: readonly string[] }): Promise<PublicSnapshot | null>;
  /** Start or renew a person's read grant with their own delegation. Without
   * `userDid` and `delegation`, ask for the Space as anyone: only a Space
   * whose verified published policy lets anyone read (and that is not a
   * managed Space) is granted, for reads without a person. For an anonymous
   * attempt, accessExpiresAt is its upper bound, not an approval. getAccess
   * reports the actual served grant and its independently approved expiry. */
  authorizeSpace(input: {
    userDid?: string;
    space: string;
    delegation?: string;
    rediscover?: boolean;
    /** Wait for this reconciliation attempt. Busy writers can remain stale. */
    wait?: boolean;
    /** With userDid and wait, force a full listing and report whether this
     * attempt verified every listed writer at the issued Space revision. */
    verifyWriters?: boolean;
  }): Promise<{
    space: string;
    generation: number;
    accessExpiresAt: string;
    /** This authorization reused the certified checkpoint without scheduling a reconciliation. */
    unchanged?: true;
    writersVerified?: boolean;
  }>;
  /** The user's current read grant for one Space, from local state only.
   * `grantedAt` is when the authority last confirmed it; an application that
   * wants a shorter window than the lease for some page compares it itself
   * and calls `authorizeSpace` again. */
  getAccess(input: { userDid?: string; space: string }): Promise<{
    read: boolean;
    grantedAt?: string;
    expiresAt?: string;
  }>;
  /** Ask the Space's authority whether it deleted the Space, and purge the
   * local copy only if it says so. For an application that just deleted the
   * Space itself and need not wait for a notification or the next sync. */
  confirmSpaceDeleted(input: { space: string }): Promise<{ deleted: boolean }>;
  /** Drop a user's read grant now. For an application that removed the
   * member itself; a removal made elsewhere takes effect when the grant
   * lapses or the user's next `authorizeSpace` is refused. */
  revokeAccess(input: { userDid: string; space: string }): Promise<void>;
  syncSpace(input: {
    userDid: string;
    space: string;
    /** The writer just written for. With `wait: true`, the caller's own
     * repo or the authority's (or any, for the authority) that is already
     * synced here is synced alone, without the authority's writer listing or
     * policy read; anything else takes a full pass. Leave it out after a
     * policy change or a member removal to force a full pass now. */
    repo?: string;
    /** Sync before returning instead of in the background, for reading one's
     * own write straight back. Without it a full pass is queued. */
    wait?: boolean;
  }): Promise<{ queued: boolean }>;
  /** Sync progress for a Space the user can read. */
  getSpaceState(input: { userDid: string; space: string }): Promise<{
    generation: number;
    /** Expiry of the current shared sync credential, not a read grant. */
    credentialExpiresAt?: string;
    /** When a pass last ended, finished or not. Not a statement that any
     * writer was read: use `authoritySyncedAt` for that. */
    lastSyncedAt?: string;
    /** When the authority's own repo in the Space (its policy, and whatever
     * else it writes there) was last known read to the end: the start of the
     * last pass that read the writer listing to its end with nothing left
     * unfinished and no failure pending for that repo, or an authorization
     * that found nothing written since. A pass that failed, ran out of
     * time, found the repo busy or died does not move it. */
    authoritySyncedAt?: string;
    spaceRev?: string;
    writers: string[];
    /** Writers whose host failed; their records may be stale or missing. */
    failedWriters: string[];
    error?: string;
  }>;
  /** The two fields of `getSpaceState` that say how current the copy is,
   * under the same check and without reading the rest. */
  getSpaceFreshness(input: { userDid: string; space: string }): Promise<{
    generation: number;
    authoritySyncedAt?: string;
  }>;
  /** Several local reads of one Space for one person (or, without one, of a
   * public Space) under one authorization. The person is authorized before
   * the callback runs and authorized again, from the database, after it
   * returns: its result is released only if they may still read and the
   * Space generation and what the decision rested on are unchanged.
   * Otherwise everything read is discarded and this throws `Forbidden`.
   * Return data only through the callback's result, and do nothing in it
   * but read: no writes, no host or network calls, no streaming. A session
   * is one bounded unit of work (at most 100 reads, 30 seconds); it cannot
   * be kept, and each page or request opens its own. */
  readSpace<T>(
    input: { userDid?: string; space: string },
    read: (reader: SpaceReader) => Promise<T>,
  ): Promise<T>;
  /** One consistent, bounded read of up to four of an authority's own
   * stored Spaces, as the authority: what is known of each (generation,
   * writer clock, freshness, one named person's grant) with exact records
   * and pages, in one transaction and one database call. Local only, no
   * writes. It decides nothing about any person: the caller is the
   * authority's own trusted code, and what it releases to someone else is
   * its decision, made from these facts and made again from a second
   * snapshot before anything read is shown. A Space the authority is not
   * served here comes back null with none of its records. Fails with
   * `SnapshotUnsupported` where a Space type has no `storedInSnapshot` rule
   * or the database cannot read several statements as one. */
  snapshot(input: SpaceSnapshotInput): Promise<SpaceSnapshot>;
  listSpaces(input: {
    userDid: string;
    cursor?: string;
    limit?: number;
    /** Only Spaces of this type. */
    spaceType?: string;
    /** Also list Spaces whose read grant has lapsed (`read: false`). They
     * are candidates to authorize again, for a "your spaces" page, never
     * permission to read. Not applied to managed Space types. */
    includeLapsed?: boolean;
    /** Also list Spaces whose stored member list (`listSpaceMembers`) names
     * the user as a reader, though they never opened it here (`read: false`).
     * A hint from the owner's last reading of the list: `authorizeSpace`
     * decides. This is how someone added by handle finds the Space before
     * they have written in it, which their own PDS cannot tell them. */
    includeInvited?: boolean;
  }): Promise<{
    spaces: Array<{
      uri: string;
      authorityDid: string;
      type: string;
      read: boolean;
      /** `idle`: nobody renewed its credential, it is not refused, and the
       * next `authorizeSpace` resumes it. `paused`: its authority refused or
       * its policy failed; listed only with `includeLapsed`. */
      status: "active" | "idle" | "paused";
    }>;
    cursor?: string;
    truncated: boolean;
  }>;
  /** The member list of a memberspace, for its owner only. A PDS shows the
   * list to nobody else, so this is how a host sees members who have not
   * written yet. Read with the owner's own session and kept for `maxAgeMs`
   * (default one minute); pass 0 after changing members. */
  listSpaceMembers(input: {
    session: AuthenticatedPdsSession;
    space: string;
    maxAgeMs?: number;
  }): Promise<{
    members: Array<{ did: string; read: boolean; write: boolean }>;
    /** The list stopped at 1000 members. */
    capped: boolean;
    fetchedAt: string;
  }>;
  /** A blob cited by a projected record, read from its writer's host with
   * the Space's sync credential after the same per-user check as a record
   * read, and verified against its CID. The media type is the record's. */
  getSpaceBlob(input: {
    /** Absent for a read of a public Space without a person. */
    userDid?: string;
    space: string;
    /** The citing record. */
    uri: string;
    cid: string;
    /** Default and maximum 10 MiB. */
    maxBytes?: number;
  }): Promise<{ bytes: Uint8Array; mimeType: string; size: number }>;
  /** Public names for DIDs found in private records. See `people`. */
  namePeople(dids: readonly string[]): Promise<Record<string, SpacePerson>>;
  subscribeSpace(input: {
    userDid: string;
    space: string;
    /** Public application origin used for the browser WebSocket. */
    endpoint?: string;
  }): Promise<{ url: string; expiresAt: string }>;
  listSpaceRecords<T = Record<string, unknown>>(input: SpaceListInput & {
    /** Absent for a read of a public Space without a person. */
    userDid?: string;
    space: string;
  }): Promise<{
    records: T[];
    cursor?: string;
    references: Record<string, Record<string, unknown>>;
  }>;
  /** Up to 80 exact addresses in input order; null for each missing row. */
  getSpaceRecords<T = Record<string, unknown>>(input: {
    userDid?: string;
    space: string;
    collection: string;
    uris: readonly string[];
  }): Promise<{ records: (T | null)[] }>;
  getSpaceRecord<T = Record<string, unknown>>(input: {
    /** Absent for a read of a public Space without a person. */
    userDid?: string;
    space: string;
    collection: string;
    uri: string;
  }): Promise<{
    record: T;
    references: Record<string, Record<string, unknown>>;
  }>;
}

export interface SpacesWorkerHandler<
  Env extends SpacesWorkerEnv = SpacesWorkerEnv,
> extends ExportedHandler<Env, SyncMessage> {
  /** Trusted in-process API for an application that already authenticated the
   * user. It is the only way to read: there is no HTTP route for it. */
  integrated(env: Env, ctx: ExecutionContext): IntegratedSpacesRuntime;
}

export interface SpacesWorkerOptions<
  Env extends SpacesWorkerEnv = SpacesWorkerEnv,
> {
  projection: ContrailConfig;
  /** Optional normalized ordering keys by collection NSID. */
  orders?: import("./isolated-projection").SpaceOrders;
  lexicons?: readonly object[];
  /** Clean a private record before strict Lexicon validation, keyed by
   * collection NSID. The hook gets a copy of the author's record after its
   * CID is verified and returns, synchronously, that record with parts
   * removed, or null to leave it out. Nothing may be added or changed, and a
   * returned Promise counts as a failure. The projection keeps the author's
   * source CID. */
  prepareRecord?: Readonly<Record<string, PrepareSpaceRecord>>;
  spaceTypes: Record<string, SpaceTypeConfig>;
  service: {
    endpoint: string;
    audience: string;
    /** Optional DID resolver for private networks and deterministic tests. */
    resolver?: NonNullable<ContrailConfig["serviceAuth"]>["resolver"];
  };
  bindings?: {
    database?: string;
    credentialEncryptionKey?: string;
    queue?: string;
  };
  authorization?: {
    authorize(
      input: SpaceAuthorizationInput,
      context: { env: Env; db: Database },
    ): boolean | Promise<boolean>;
    /** Optional inverse lookup for custom managing-app policies. Native PDS
     * policies are listed from successful provider authorization leases. */
    listSpaces?(
      userDid: string,
      context: { env: Env; db: Database },
    ): readonly string[] | Promise<readonly string[]>;
  };
  /** How long a user keeps reading the projection after the Space's
   * authority last accepted their delegation (default one hour, and never
   * past the expiry of the credential that exchange returned: 10 minutes
   * from the reference PDS). This bounds how long a member removed by
   * another application can still read. A Space type's own `accessLeaseMs`
   * takes its place for Spaces of that type. */
  accessLeaseMs?: number;
  /** How names for DIDs in private records are found (`namePeople`). */
  people?: SpacePeopleOptions<{ env: Env }>;
  reconcileIntervalMs?: number;
  /** How often reconciliation lists every writer rather than only those
   * updated since the last processed space revision (default one hour). */
  fullReconcileIntervalMs?: number;
  /** Keep background sync running while no user is active. Called when the
   * stored sync credential is missing or about to expire; return a delegation
   * token minted from a session the application holds for a user who can read
   * the Space, or null when none can. Without this the Space pauses when its
   * credential expires, until a user calls authorizeSpace again. This does
   * not grant or extend anyone's read access. */
  renewCredential?: (
    input: {
      space: string;
      authorityDid: string;
      viewerDid?: string;
      /** See `renewCredentialAttempts`. */
      refused?: readonly string[];
    },
    context: { env: Env },
  ) => Promise<CredentialRenewal | null>;
  /** How many sponsors one renewal may try (default 1: a refusal ends it).
   * Above 1, a sponsor whose delegation the authority refuses loses their
   * read grant for the Space, and `renewCredential` is called again with
   * `refused` listing everyone refused so far in this renewal. It ends when
   * the hook returns null or someone already refused. */
  renewCredentialAttempts?: number;
  /** Serve an authority-decided Space to a person who holds no read grant
   * for it, from what the application already knows. Off unless set. Asked
   * only for a Space whose published policy the type's `authority` hook
   * accepted, only for reads, and only when the person has no live grant
   * unless the type opts into checkLeases;
   * return true to serve the stored copy without asking the authority. The
   * application then owns that decision and how stale it may be: nothing
   * here bounds it. Never asked for baseline policies or reads without a
   * person. `stored` (always given by this runtime) reads the authority's
   * own Spaces for this decision; the Space being decided is the one
   * already loaded and checked. */
  localAccess?: (
    input: {
      userDid: string;
      spaceUri: string;
      authorityDid: string;
      spaceType: string;
      hasLease?: boolean;
      generation?: number;
    },
    context: { env: Env; db: Database; stored?: StoredSpaces },
  ) => boolean | LocalAccessAnswer | Promise<boolean | LocalAccessAnswer>;
  /** Opt in to PDS webhook registration inside `authorizeSpaceSync`. Because
   * the space host confirms new registrations synchronously via
   * `com.atproto.space.confirmRegistration`, enable this only when
   * `service.endpoint` is reachable by the PDS and routes callbacks to `fetch`.
   * Defaults to `"disabled"`. */
  notificationRegistration?:
    | NotificationRegistrationMode
    | ((env: Env) => NotificationRegistrationMode);
  /** How far before expiry background sync renews the stored credential and
   * its co-expiring webhook registration (default five minutes). */
  credentialRenewalWindowMs?: number;
  /** Independent whole-repo incremental and recovery work bounds. */
  syncBudget?: SpacesSyncBudgetOptions;
  maxRepoStarBytes?: number;
  protocol?: ProtocolOptions;
  /** Optional Cloudflare Durable Object fan-out for browser invalidations. */
  subscriptions?: {
    binding?: string;
    ticketTtlMs?: number;
  };
  onInvalidate?: (spaceUri: string, env: Env) => void | Promise<void>;
  /** Run ordinary and public jobs (default), or only durable public watches
   * created by follow(). Applies to scheduled events, not requests or queues. */
  scheduledReconcileMode?: "mixed" | "public-only";
  /** How many due jobs one scheduled run starts (default 5, at most 50)
   * within its 25-second budget. */
  scheduledReconcileLimit?: number;
  /** Where the package's own log lines go (default `console`). They name an
   * operation, an error code or class and counts, never a person, a Space or
   * a record. */
  logger?: SpacesLogger;
}

export type SpacesLogger = Pick<Console, "log" | "warn" | "error">;
export type { PrepareSpaceRecord } from "./sync";
export type { SpacePeopleOptions, SpacePerson } from "./people";

type SyncMessage =
  | { kind: "reconcile"; space: string; preferredRepo?: string }
  | {
      kind: "repo";
      space: string;
      repo: string;
      rev?: string;
      hash?: string;
      spaceRev?: string;
      prevSpaceRev?: string;
    }
  | {
      kind: "repoRemoved";
      space: string;
      repo: string;
      spaceRev?: string;
      prevSpaceRev?: string;
    }
  | { kind: "confirmDeletion"; space: string }
  | { kind: "reauthorize"; space: string; spaceRev?: string };

function json(value: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

function privateJson(value: unknown, status = 200): Response {
  return json(value, status, { "cache-control": "private, no-store" });
}

interface SubscriptionTicket {
  expiresAt: number;
}

/** Hibernating Cloudflare WebSocket fan-out, keyed by Space URI through its
 * Durable Object ID. Tickets are issued only by `subscribeSpace` on the
 * integrated runtime and consumed once during the browser upgrade. */
export class SpaceSubscriptionHub {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/issue") {
      const body = (await request.json()) as {
        ticket?: unknown;
        expiresAt?: unknown;
      };
      if (
        typeof body.ticket !== "string" ||
        body.ticket.length < 16 ||
        typeof body.expiresAt !== "number" ||
        body.expiresAt <= Date.now()
      ) {
        return json({ error: "InvalidTicket" }, 400);
      }
      await this.state.storage.put<SubscriptionTicket>(
        `ticket:${body.ticket}`,
        {
          expiresAt: body.expiresAt,
        },
      );
      const alarm = await this.state.storage.getAlarm();
      if (alarm === null || alarm > body.expiresAt) {
        await this.state.storage.setAlarm(body.expiresAt);
      }
      return json({ issued: true });
    }
    if (request.method === "POST" && url.pathname === "/broadcast") {
      const payload = await request.text();
      if (payload.length > 8 * 1024)
        return json({ error: "MessageTooLarge" }, 413);
      for (const socket of this.state.getWebSockets()) {
        try {
          socket.send(payload);
        } catch {
          try {
            socket.close(1011, "Delivery failed");
          } catch {
            // The socket is already gone.
          }
        }
      }
      return json({ delivered: this.state.getWebSockets().length });
    }
    if (request.method === "GET" && url.pathname === "/connect") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "UpgradeRequired" }, 426);
      }
      const ticket = url.searchParams.get("ticket");
      if (!ticket) return json({ error: "InvalidTicket" }, 401);
      const key = `ticket:${ticket}`;
      const grant = await this.state.storage.get<SubscriptionTicket>(key);
      await this.state.storage.delete(key);
      if (!grant || grant.expiresAt <= Date.now()) {
        return json({ error: "InvalidTicket" }, 401);
      }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.state.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "ready" }));
      return new Response(null, { status: 101, webSocket: client });
    }
    return json({ error: "NotFound" }, 404);
  }

  webSocketMessage(socket: WebSocket, message: ArrayBuffer | string): void {
    if (message === "ping") socket.send("pong");
  }

  webSocketClose(socket: WebSocket, code: number, reason: string): void {
    try {
      socket.close(code, reason);
    } catch {
      // Workerd may already have completed the close handshake.
    }
  }

  webSocketError(socket: WebSocket): void {
    try {
      socket.close(1011, "WebSocket error");
    } catch {
      // The socket is already gone.
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const tickets = await this.state.storage.list<SubscriptionTicket>({
      prefix: "ticket:",
    });
    const expired: string[] = [];
    let next: number | undefined;
    for (const [key, ticket] of tickets) {
      if (ticket.expiresAt <= now) expired.push(key);
      else next = Math.min(next ?? ticket.expiresAt, ticket.expiresAt);
    }
    if (expired.length) await this.state.storage.delete(expired);
    if (next !== undefined) await this.state.storage.setAlarm(next);
  }
}

async function boundedJsonBody<T>(
  request: Request,
  maximum = 64 * 1024,
): Promise<T> {
  const declaredHeader = request.headers.get("content-length");
  const declared = declaredHeader === null ? null : Number(declaredHeader);
  if (declared !== null && Number.isFinite(declared) && declared > maximum) {
    try {
      await request.body?.cancel();
    } catch {
      // The declared size is already sufficient to reject the request.
    }
    throw new TypeError("Request body is too large");
  }
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (length + value.byteLength > maximum) {
          try {
            await reader.cancel("Request body is too large");
          } catch {
            // Keep the stable request-size error if cancellation itself fails.
          }
          throw new TypeError("Request body is too large");
        }
        chunks.push(value);
        length += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new TypeError("Request body must be valid JSON");
  }
}

/** What an app should do with a `SpacesRuntimeError`: `refused` (not theirs
 * to read: show nothing), `reauthorize` (sign in again or grant more, or
 * authorize the Space again; nothing was revoked), `unavailable` (a host or
 * this service could not answer: try later; nothing was revoked or paused),
 * or `request` (an answer about this request, not about access: read `code`,
 * for example `RecordNotFound`, `RediscoveryRequired` or `InvalidRequest`). */
export type SpacesErrorOutcome = SpaceFailureOutcome | "request";

/** Every error the integrated runtime throws; `code`, `status` and `outcome`
 * are stable. A person who is not the Space's owner gets `Forbidden` both for
 * a Space they may not read and for one that is not here. A host's own code
 * is kept in `code`, and its message in `message`: do not log the message. */
export class SpacesRuntimeError extends Error {
  readonly outcome: SpacesErrorOutcome;
  constructor(
    readonly code: string,
    readonly status: number,
    message = code,
    outcome?: SpacesErrorOutcome,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SpacesRuntimeError";
    this.outcome =
      outcome ??
      (status >= 500
        ? "unavailable"
        : status === 401
          ? "reauthorize"
          : status === 403
            ? "refused"
            : "request");
  }
}

/** A caller's input the runtime cannot take. */
function invalidRequest(message: string): SpacesRuntimeError {
  return new SpacesRuntimeError("InvalidRequest", 400, message, "request");
}

function spaceRef(value: unknown): ReturnType<typeof parseSpaceUri> {
  try {
    return parseSpaceUri(value);
  } catch {
    throw invalidRequest("invalid Space URI");
  }
}

function spaceRecordRef(value: unknown): ReturnType<typeof parseSpaceRecordUri> {
  try {
    return parseSpaceRecordUri(value);
  } catch {
    throw invalidRequest("invalid Space record URI");
  }
}

/** The runtime's answer for a failure that came from a host or from this
 * service's own credential state. */
function runtimeFailure(error: unknown): SpacesRuntimeError {
  if (error instanceof SpaceCredentialMissingError) {
    return new SpacesRuntimeError(
      "CredentialMissing",
      503,
      "No current credential for this Space; authorize it again",
      "reauthorize",
    );
  }
  if (error instanceof SpacesRuntimeError) return error;
  if (!(error instanceof SpaceProtocolError)) {
    // A connection that failed or timed out, an unresolvable DID, storage.
    // Its own message can name hosts or Spaces; it stays on `cause` only.
    return new SpacesRuntimeError(
      "Unavailable",
      503,
      "Service unavailable",
      "unavailable",
      { cause: error },
    );
  }
  const outcome = error.outcome;
  // Only a well-formed code is passed on: a host chooses it.
  const code = /^[A-Za-z]{1,64}$/.test(error.code)
    ? error.code
    : "UpstreamFailure";
  const status = error.deleted
    ? 410
    : outcome === "refused"
      ? 403
      : outcome === "reauthorize"
        ? 401
        : error.status === 413
          ? 413
          : error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 403
            ? error.status
            : 503;
  return new SpacesRuntimeError(code, status, error.message, outcome);
}

function errorResponse(error: unknown, logger: SpacesLogger): Response {
  if (error instanceof SpacesRuntimeError) {
    return privateJson(
      { error: error.code, message: error.message },
      error.status,
    );
  }
  if (error instanceof TypeError) {
    return json({ error: "InvalidRequest", message: error.message }, 400);
  }
  if (error instanceof SpaceProtocolError) {
    const status =
      error.code === "RepoTooLarge"
        ? 413
        : error.deleted
          ? 410
          : error.notFound
            ? 404
            : error.outcome !== "unavailable"
              ? 403
              : error.status >= 500
                ? 502
                : 400;
    return json({ error: error.code }, status, {
      "cache-control": "private, no-store",
    });
  }
  // Neither the log nor the caller gets the message: it can name people.
  logger.error(`[spaces] request failed: ${describeFailure(error)}`);
  return json({ error: "InternalServerError", message: "Internal error" }, 500, {
    "cache-control": "no-store",
  });
}

function xrpcMethod(pathname: string): string | null {
  const prefix = "/xrpc/";
  return pathname.startsWith(prefix)
    ? decodeURIComponent(pathname.slice(prefix.length))
    : null;
}

function collectionMethod(
  namespace: string,
  short: string,
  suffix: string,
): string {
  return `${namespace}.${short}.${suffix}`;
}

const DELEGATION_FAILURE_MESSAGES: Record<DelegationFailure, string> = {
  DelegationIssuerMismatch: "Delegation issuer mismatch",
  DelegationSpaceMismatch: "Delegation Space mismatch",
  DelegationExpired: "Delegation expired",
};

function baseDid(value: string): string {
  return value.split("#", 1)[0];
}

function validDid(value: unknown): value is string {
  return (
    typeof value === "string" && /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/.test(value)
  );
}

// Leave room under D1's 100 binds for scope, writer and keyset pagination.
function batchValues(values: readonly string[]): string[] {
  if (!Array.isArray(values) || values.length > 80)
    throw invalidRequest("expected up to 80 strings");
  const copy = [...values];
  if (copy.some((value) => typeof value !== "string" || value.length > 8192))
    throw invalidRequest("invalid batch value");
  return copy;
}

function decodeBytes(value: unknown): Uint8Array | undefined {
  const encoded =
    typeof value === "string"
      ? value
      : value &&
          typeof value === "object" &&
          typeof (value as { $bytes?: unknown }).$bytes === "string"
        ? (value as { $bytes: string }).$bytes
        : undefined;
  if (!encoded) return undefined;
  try {
    const normalized = encoded.replaceAll("-", "+").replaceAll("_", "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return Uint8Array.from(atob(padded), (character) =>
      character.charCodeAt(0),
    );
  } catch {
    return undefined;
  }
}

function encodeBytes(value: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < value.length; offset += 0x8000) {
    binary += String.fromCharCode(...value.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function principalDid(principal: { issuer?: unknown } | undefined): string {
  if (typeof principal?.issuer !== "string")
    throw new Error("Verified token has no issuer");
  return baseDid(principal.issuer);
}

function parsedRecord(row: Record<string, unknown>): Record<string, unknown> {
  const record = row.record;
  return {
    ...row,
    value: typeof record === "string" ? JSON.parse(record) : record,
    record: undefined,
  };
}

const MAX_BLOB_BYTES = 10 * 1024 * 1024;
const MEMBER_LIST_PAGES = 10;

/** The blob reference for `cid` inside a projected record, if it cites one. */
function citedBlob(
  value: unknown,
  cid: string,
  depth = 0,
): { mimeType: string; size: number } | null {
  if (!value || typeof value !== "object" || depth > 32) return null;
  const object = value as Record<string, unknown>;
  if (object.$type === "blob") {
    const link = (object.ref as { $link?: unknown } | undefined)?.$link;
    return link === cid &&
      typeof object.mimeType === "string" &&
      typeof object.size === "number"
      ? { mimeType: object.mimeType, size: object.size }
      : null;
  }
  for (const child of Array.isArray(value) ? value : Object.values(object)) {
    const found = citedBlob(child, cid, depth + 1);
    if (found) return found;
  }
  return null;
}

function databaseFrom<Env extends SpacesWorkerEnv>(
  env: Env,
  binding: string,
): Database {
  const db = env[binding] as Database | undefined;
  if (
    !db ||
    typeof db.prepare !== "function" ||
    typeof db.batch !== "function"
  ) {
    throw new Error(`Missing database binding ${binding}`);
  }
  return db;
}

function stringBinding<Env extends SpacesWorkerEnv>(
  env: Env,
  binding: string,
): string {
  const value = env[binding];
  if (typeof value !== "string" || !value)
    throw new Error(`Missing secret binding ${binding}`);
  return value;
}

export function createSpacesWorker<
  Env extends SpacesWorkerEnv = SpacesWorkerEnv,
>(options: SpacesWorkerOptions<Env>): SpacesWorkerHandler<Env> {
  const projection = resolveConfig(options.projection);
  validateConfig(projection);
  if (
    options.accessLeaseMs !== undefined &&
    (!Number.isSafeInteger(options.accessLeaseMs) || options.accessLeaseMs < 1)
  ) {
    throw new TypeError("accessLeaseMs must be a positive integer");
  }
  for (const [name, type] of Object.entries(options.spaceTypes)) {
    if (
      type.accessLeaseMs !== undefined &&
      (!Number.isSafeInteger(type.accessLeaseMs) || type.accessLeaseMs < 1)
    ) {
      throw new TypeError(
        `spaceTypes.${name}.accessLeaseMs must be a positive integer`,
      );
    }
  }
  const attempts = options.renewCredentialAttempts;
  if (
    attempts !== undefined &&
    (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 20)
  ) {
    throw new TypeError("renewCredentialAttempts must be an integer from 1 to 20");
  }
  if (
    options.reconcileIntervalMs !== undefined &&
    (!Number.isSafeInteger(options.reconcileIntervalMs) ||
      options.reconcileIntervalMs < 1)
  ) {
    throw new TypeError("reconcileIntervalMs must be a positive integer");
  }
  if (
    options.credentialRenewalWindowMs !== undefined &&
    (!Number.isSafeInteger(options.credentialRenewalWindowMs) ||
      options.credentialRenewalWindowMs < 1)
  ) {
    throw new TypeError("credentialRenewalWindowMs must be a positive integer");
  }
  const { scheduledReconcileMode = "mixed" } = options;
  if (scheduledReconcileMode !== "mixed" && scheduledReconcileMode !== "public-only") {
    throw new TypeError('scheduledReconcileMode must be "mixed" or "public-only"');
  }
  if (
    options.scheduledReconcileLimit !== undefined &&
    (!Number.isSafeInteger(options.scheduledReconcileLimit) ||
      options.scheduledReconcileLimit < 1 ||
      options.scheduledReconcileLimit > 50)
  ) {
    throw new TypeError("scheduledReconcileLimit must be from 1 through 50");
  }
  const logger: SpacesLogger = options.logger ?? console;
  const syncBudget = resolveSpacesSyncBudget(options.syncBudget);
  if (
    options.maxRepoStarBytes !== undefined &&
    (!Number.isSafeInteger(options.maxRepoStarBytes) ||
      options.maxRepoStarBytes < 1)
  ) {
    throw new TypeError("maxRepoStarBytes must be a positive integer");
  }
  if (
    options.subscriptions?.ticketTtlMs !== undefined &&
    (!Number.isSafeInteger(options.subscriptions.ticketTtlMs) ||
      options.subscriptions.ticketTtlMs < 1_000 ||
      options.subscriptions.ticketTtlMs > 5 * 60_000)
  ) {
    throw new TypeError(
      "subscription ticketTtlMs must be from 1000 through 300000",
    );
  }
  if (!options.lexicons?.length) {
    throw new TypeError(
      "Spaces providers require a pinned runtime Lexicon bundle",
    );
  }
  const validation = createSpaceRecordValidation(
    options.lexicons,
    Object.values(projection.collections).map(
      (collection) => collection.collection!,
    ),
  );
  bindRecordValidationProvider(projection, validation.validate);
  prepareRecordValidation(projection);
  const prepareRecord = options.prepareRecord ?? {};
  const spaceCollections = new Set(
    Object.values(options.spaceTypes).flatMap((type) => type.collections),
  );
  for (const [nsid, hook] of Object.entries(prepareRecord)) {
    if (typeof hook !== "function") {
      throw new TypeError(`prepareRecord for ${nsid} must be a function`);
    }
    if (!spaceCollections.has(nsid)) {
      throw new TypeError(`prepareRecord names unknown Space collection ${nsid}`);
    }
  }
  // Same collections and validator, without core's CID re-check: a cleaned
  // value keeps its source CID, which sync verifies itself before ingest.
  let preparedProjection: ContrailConfig | undefined;
  if (Object.keys(prepareRecord).length) {
    preparedProjection = {
      ...projection,
      validation: { ...projection.validation, verifyCid: false },
    };
    bindRecordValidationProvider(preparedProjection, validation.validate);
    prepareRecordValidation(preparedProjection);
  }
  for (const [spaceType, type] of Object.entries(options.spaceTypes)) {
    if (type.authority !== undefined && typeof type.authority !== "function") {
      throw new TypeError(`Space type ${spaceType} authority must be a function`);
    }
    const policies = spaceTypePolicies(type);
    if (!policies.length && !type.authority) {
      throw new TypeError(
        `Space type ${spaceType} requires an explicit supported policy or an authority hook`,
      );
    }
    for (const policy of policies) {
      if (!isSyncedSpacePolicy(policy)) {
        throw new TypeError(
          `Space type ${spaceType} requires an explicit supported policy`,
        );
      }
      if (
        policy.$type === "com.atproto.managedspace.policy" &&
        policy.managingApp !== options.service.audience
      ) {
        throw new TypeError(
          `Space type ${spaceType} must be managed by this service`,
        );
      }
      if (
        policy.$type === "com.atproto.memberspace.policy" &&
        policy.allowedApps !== undefined
      ) {
        throw new TypeError(
          "App-attestation allowlists are not supported by this provider",
        );
      }
    }
  }
  const managingAppEnabled = Object.values(options.spaceTypes).some((type) =>
    spaceTypePolicies(type).some(
      (policy) => policy.$type === "com.atproto.managedspace.policy",
    ),
  );
  if (managingAppEnabled && !options.authorization) {
    throw new TypeError(
      "Managing-app Space types require an authoritative authorizer",
    );
  }
  for (const [spaceType, type] of Object.entries(options.spaceTypes)) {
    for (const nsid of type.collections) {
      const collection = Object.values(projection.collections).find(
        (candidate) => candidate.collection === nsid,
      );
      if (!collection) {
        throw new TypeError(
          `Space type ${spaceType} allows unknown collection ${nsid}`,
        );
      }
      if (collection.validate !== true) {
        throw new TypeError(
          `Space collection ${nsid} must enable Lexicon and CID validation`,
        );
      }
    }
  }
  const namespace = projection.namespace;
  const dbBinding = options.bindings?.database ?? "DB";
  const encryptionBinding =
    options.bindings?.credentialEncryptionKey ??
    "SPACES_CREDENTIAL_ENCRYPTION_KEY";
  const queueBinding = options.bindings?.queue ?? "SPACES_QUEUE";
  const subscriptionsEnabled = options.subscriptions !== undefined;
  const subscriptionBinding =
    options.subscriptions?.binding ?? "SPACE_SUBSCRIPTIONS";
  const subscriptionTicketTtlMs = options.subscriptions?.ticketTtlMs ?? 30_000;
  // Only a managing app is called with service auth; people are authenticated
  // by the embedding application.
  const exactMethods = managingAppEnabled
    ? ["com.atproto.managedspace.checkAccess"]
    : [];
  const notificationMethods = [
    "com.atproto.space.confirmRegistration",
    "com.atproto.space.notifySpaceUpdate",
  ];
  const auth = createExactServiceAuthGate({
    audience: options.service.audience as never,
    methods: exactMethods as never,
    maxTokenAgeSeconds: 300,
    resolver: options.service.resolver,
  });
  const initialized = new WeakMap<object, Promise<void>>();
  // DID documents are kept across `integrated()` calls (bounded, five
  // minutes, refreshed after a failed request). Everything the resolver is
  // made with comes from these options, never from an env or a request.
  const identities = new SpaceIdentityResolver(options.protocol);

  const registrationModeFor = (env: Env): NotificationRegistrationMode =>
    typeof options.notificationRegistration === "function"
      ? options.notificationRegistration(env)
      : (options.notificationRegistration ?? "disabled");

  const subscriptionHub = (env: Env, spaceUri: string): DurableObjectStub => {
    const binding = env[subscriptionBinding] as
      | DurableObjectNamespace
      | undefined;
    if (
      !binding ||
      typeof binding.idFromName !== "function" ||
      typeof binding.get !== "function"
    ) {
      throw new Error(`Missing Durable Object binding ${subscriptionBinding}`);
    }
    return binding.get(binding.idFromName(spaceUri));
  };

  const invalidate = async (spaceUri: string, env: Env): Promise<void> => {
    if (subscriptionsEnabled) {
      try {
        const response = await subscriptionHub(env, spaceUri).fetch(
          new Request("https://subscriptions.internal/broadcast", {
            method: "POST",
            body: JSON.stringify({
              type: "invalidate",
              space: spaceUri,
              at: new Date().toISOString(),
            }),
          }),
        );
        if (!response.ok) {
          logger.warn(
            `[spaces] subscription broadcast failed (${response.status})`,
          );
        }
      } catch (error) {
        // Projection commits must not roll back or be retried because a live
        // browser invalidation could not be delivered.
        logger.warn(
          `[spaces] subscription broadcast failed: ${describeFailure(error)}`,
        );
      }
    }
    await options.onInvalidate?.(spaceUri, env);
  };

  const runtime = (env: Env) => {
    const db = databaseFrom(env, dbBinding);
    let init = initialized.get(db as object);
    if (!init) {
      init = validation.ready
        .then(() => initSpacesStorage(db, projection, options.orders))
        .catch((error) => {
          // Do not cache transient storage/setup failures across requests.
          initialized.delete(db as object);
          throw error;
        });
      initialized.set(db as object, init);
    }
    const engine = new SpacesSyncEngine(db, {
      logger,
      projection,
      orders: options.orders,
      prepareRecord,
      preparedProjection,
      spaceTypes: options.spaceTypes,
      serviceAudience: options.service.audience,
      serviceEndpoint: options.service.endpoint,
      credentialEncryptionKey: stringBinding(env, encryptionBinding),
      reconcileIntervalMs: options.reconcileIntervalMs,
      accessLeaseMs: options.accessLeaseMs,
      fullReconcileIntervalMs: options.fullReconcileIntervalMs,
      renewCredential: options.renewCredential
        ? ({ spaceUri, authorityDid, viewerDid, refused }) =>
            options.renewCredential!(
              {
                space: spaceUri,
                authorityDid,
                viewerDid,
                ...(refused ? { refused } : {}),
              },
              { env },
            )
        : undefined,
      renewCredentialAttempts: options.renewCredentialAttempts,
      notificationRegistration: registrationModeFor(env),
      credentialRenewalWindowMs: options.credentialRenewalWindowMs,
      syncBudget,
      maxRepoStarBytes: options.maxRepoStarBytes,
      protocol: options.protocol,
      identities,
      onInvalidate:
        subscriptionsEnabled || options.onInvalidate
          ? (space) => invalidate(space, env)
          : undefined,
    });
    return { db, init, engine };
  };

  const authorizeRequest = async (request: Request, method: string) => {
    const result = await auth.authorize(request, method as never);
    if (result.response) return { response: result.response };
    return { did: principalDid(result.principal) };
  };

  const enqueue = async (
    env: Env,
    ctx: ExecutionContext,
    message: SyncMessage,
    fallback: () => Promise<void>,
  ) => {
    const queue = env[queueBinding] as
      | { send?: (body: SyncMessage) => Promise<void> }
      | undefined;
    if (queue?.send) await queue.send(message);
    else ctx.waitUntil(fallback());
  };

  const storedAllowed = (db: Database, watch: SpaceWatch, anonymous: boolean) =>
    options.spaceTypes[watch.spaceType]?.allowStored?.(watch.authorityDid, watch.spaceUri, db, anonymous) ?? true;
  const approvedDirect = async (db: Database, watch: SpaceWatch) =>
    options.spaceTypes[watch.spaceType] && watch.publicRead && watch.policy &&
    (await storedAllowed(db, watch, true)) &&
    watch.policy !== "com.atproto.managedspace.policy"
      ? directEdition(db, watch.spaceUri, watch.generation)
      : null;

  /** The authority's own Spaces for one `localAccess` decision: what the
   * runtime answers the authority itself (a served watch, `allowStored`,
   * the type's collections), without loading or checking twice the watch
   * this decision is already about. */
  const storedSpaces = (db: Database, decided: SpaceWatch, active: () => boolean) => {
    const watches = new Map<string, Promise<SpaceWatch | null>>([
      [decided.spaceUri, Promise.resolve(decided)],
    ]);
    /** Every Space this decision read something of after loading its watch. */
    const read = new Set<string>();
    const served = (space: string, reads = true) => {
      if (!active()) throw invalidRequest("this access decision has ended");
      if (reads) read.add(space);
      let found = watches.get(space);
      if (!found) {
        found = (async () => {
          let parsed;
          try {
            parsed = parseSpaceUri(space);
          } catch {
            return null;
          }
          if (parsed.authorityDid !== decided.authorityDid) return null;
          const watch = await getSpaceWatch(db, parsed.uri);
          return watch &&
            (watch.status === "active" || watch.status === "idle") &&
            !watch.rebuilding &&
            (await storedAllowed(db, watch, false))
            ? watch
            : null;
        })();
        watches.set(space, found);
      }
      return found;
    };
    const stored: StoredSpaces = {
      // The watch alone, loaded in one statement: nothing to check again.
      generation: async (space) => (await served(space, false))?.generation ?? null,
      async authoritySyncedAt(space) {
        const watch = await served(space);
        return watch ? getAuthoritySyncedAt(db, watch) : null;
      },
      async records(space, collection, uris) {
        const watch = await served(space);
        const short = Object.entries(projection.collections).find(
          ([, candidate]) => candidate.collection === collection,
        )?.[0];
        if (
          !watch ||
          !short ||
          !options.spaceTypes[watch.spaceType]?.collections.includes(collection)
        )
          return null;
        const wanted = batchValues(uris);
        const result = await queryIsolatedRecords(db, projection, {
          scope: {
            kind: "isolated",
            key: spaceProjectionKey(watch.spaceUri, watch.generation),
          },
          collection: short,
          uris: wanted,
          limit: wanted.length,
        });
        const found = new Map(
          result.records.map((row) => [
            row.uri,
            parsedRecord(row as unknown as Record<string, unknown>),
          ]),
        );
        return wanted.map((uri) => found.get(uri) ?? null);
      },
    };
    return {
      stored,
      /** The last thing before a "yes" resting on these reads is used. Each
       * watch was loaded once and its rows read after: a rewrite that began
       * in between, finished or not, may have supplied some of them. Every
       * Space the decision read from, the one decided included, must still
       * be the copy that was loaded: one statement for all of them. */
      async whole() {
        const used = (await Promise.all([...read].map((space) => watches.get(space)!))).filter(
          (watch): watch is SpaceWatch => watch !== null,
        );
        return watchesWhole(db, used);
      },
    };
  };

  /** One authorization, with what a later one is compared to: the person's
   * live grant when it was looked at, and the evidence `localAccess` named. */
  type AccessDecision = {
    allowed: boolean;
    lease?: Awaited<ReturnType<typeof loadAccessLease>>;
    revocations?: number;
    evidence?: string;
    /** Not decided: the stored copy is being rewritten, and this person
     * already holds a grant, so they may be told so. */
    rebuilding?: boolean;
  };
  const accessDecision = async (
    env: Env,
    db: Database,
    watch: SpaceWatch,
    input: SpaceAuthorizationInput,
  ): Promise<AccessDecision> => {
    const no = { allowed: false };
    if (input.userDid && !(await storedAllowed(db, watch, false))) return no;
    if (input.userDid && input.userDid === watch.authorityDid) return { allowed: true };
    if (!options.spaceTypes[watch.spaceType] || !watch.policy) return no;
    if (watch.policy === "com.atproto.managedspace.policy") {
      if (!options.authorization) return no;
      return { allowed: await options.authorization.authorize(input, { env, db }) };
    }
    if (input.action === "write") return no; // Read credentials never prove writer eligibility.
    if (!input.userDid) {
      // A read without a person: the authority issued a credential without a
      // delegation and the verified policy says anyone may read.
      return { allowed: Boolean(await approvedDirect(db, watch)) };
    }
    const grant = await loadReadGrant(db, {
      userDid: input.userDid,
      spaceUri: input.spaceUri,
      generation: watch.generation,
    });
    const hasLease = grant.lease !== null;
    const check = watch.policy === "authority" && options.spaceTypes[watch.spaceType]?.checkLeases;
    if (hasLease && !check) return { allowed: true, ...grant };
    if (!options.localAccess || watch.policy !== "authority") return { allowed: false, ...grant };
    // `localAccess` decides from stored records. A copy that is half
    // rewritten proves nothing about anyone, in either direction.
    if (watch.rebuilding) return { allowed: false, ...grant, rebuilding: hasLease };
    let deciding = true;
    try {
      const { stored, whole } = storedSpaces(db, watch, () => deciding);
      const answer = await options.localAccess(
        {
          userDid: input.userDid,
          spaceUri: input.spaceUri,
          ...(check ? { hasLease, generation: watch.generation } : {}),
          authorityDid: watch.authorityDid,
          spaceType: watch.spaceType,
        },
        { env, db, stored },
      );
      deciding = false;
      const read =
        answer === true || (!!answer && typeof answer === "object" && answer.read === true);
      if (!read) return { allowed: false, ...grant };
      // As for the Space decided itself, above: no "yes" from half a copy.
      if (!(await whole())) return { allowed: false, ...grant, rebuilding: hasLease };
      // The hook was told of a live grant, and it and the check above took
      // their time. A "yes" that may rest on that grant is not given once
      // the grant has run out. Last, with nothing awaited after it.
      if (check && grant.lease && grant.lease.expiresAt <= Date.now())
        return { allowed: false, revocations: grant.revocations, lease: null };
      return {
        allowed: true,
        ...grant,
        ...(typeof answer === "object" && typeof answer.evidence === "string"
          ? { evidence: answer.evidence }
          : {}),
      };
    } finally {
      deciding = false;
    }
  };
  const accessAllowed = async (
    env: Env,
    db: Database,
    watch: SpaceWatch,
    input: SpaceAuthorizationInput,
  ): Promise<boolean> => (await accessDecision(env, db, watch, input)).allowed;

  const integrated = (
    env: Env,
    ctx: ExecutionContext,
  ): IntegratedSpacesRuntime => {
    const { db, init, engine } = runtime(env);
    /** A read through the integrated runtime. Without a person only the
     * public grant counts: a managed Space's authorizer is never asked about
     * a read nobody can be named for. */
    const readDecision = (
      watch: SpaceWatch,
      userDid: string | undefined,
      spaceUri: string,
      method: string,
    ): Promise<AccessDecision> =>
      !userDid && watch.policy === "com.atproto.managedspace.policy"
        ? Promise.resolve({ allowed: false })
        : accessDecision(env, db, watch, {
            userDid,
            spaceUri,
            action: "read",
            method,
          });
    const forbidden = () =>
      new SpacesRuntimeError("Forbidden", 403, "Space access denied");
    /** A writer's copy is part-way through a rewrite. Nothing is served
     * from the Space until it is whole: not records, not what is derived
     * from them. It ends by itself; ask again. */
    const rebuilding = () =>
      new SpacesRuntimeError(
        "Unavailable",
        503,
        "Space is being synchronized",
        "unavailable",
      );
    const ready = async () => {
      await init;
      return { db, engine };
    };
    const activeWatch = async (
      userDid: string | undefined,
      space: string,
      method: string,
    ) => {
      if (userDid !== undefined && !validDid(userDid))
        throw invalidRequest("invalid user DID");
      const parsed = spaceRef(space);
      const watch = await getSpaceWatch(db, parsed.uri);
      // An idle Space was not refused: nobody renewed its credential. Its
      // verified data stays readable to people with a live grant.
      if (!watch || (watch.status !== "active" && watch.status !== "idle")) {
        // Only the owner is told that their Space is not here. Anyone else
        // gets the answer of a Space they may not read, so they cannot find
        // out which addresses this service syncs.
        if (userDid !== parsed.authorityDid) {
          throw new SpacesRuntimeError("Forbidden", 403, "Space access denied");
        }
        // Only the owner is told: their Space is not synced here (or was
        // refused); `authorizeSpace` connects it.
        throw new SpacesRuntimeError(
          "SpaceUnavailable",
          404,
          "Space unavailable",
          "reauthorize",
        );
      }
      const edition = userDid ? undefined : await approvedDirect(db, watch);
      const decision = userDid
        ? await readDecision(watch, userDid, parsed.uri, method)
        : undefined;
      // Only someone already entitled is told the Space is being rewritten;
      // anyone else gets the answer of a Space they may not read.
      if (decision?.rebuilding) throw rebuilding();
      if (userDid ? !decision?.allowed : !edition) throw forbidden();
      if (watch.rebuilding) throw rebuilding();
      return {
        parsed,
        watch,
        edition: edition?.id,
        evidence: decision?.evidence,
        lease: decision?.lease,
        revocations: decision?.revocations,
      };
    };
    type Access = Awaited<ReturnType<typeof activeWatch>>;
    const recheckAnonymous = async (edition: string | undefined, watch: SpaceWatch) => {
      if (edition !== undefined && (await approvedDirect(db, watch))?.id !== edition)
        throw forbidden();
    };
    /** The last thing before rows read under `access` are released without
     * a full second authorization: one statement. No rewrite is under way
     * and none began since admission, so none can have begun and ended
     * either. A read is several statements (the page, then what it refers
     * to); this is what makes their result one whole copy. */
    const whole = async (access: Access) => {
      const now = await rebuildState(db, access.watch);
      if (!now) throw forbidden();
      if (now.rebuilding || now.rebuilds !== access.watch.rebuilds)
        throw rebuilding();
    };
    /** Authorize again from the database, as if for the first time, and
     * require the same generation, public edition and evidence. Nothing
     * read under `access` may be released before this returns. */
    const recheck = async (
      access: Access,
      userDid: string | undefined,
      space: string,
      method: string,
    ) => {
      const current = await activeWatch(userDid, space, method);
      // A rewrite began and ended in between: some of what was read may be
      // from the middle of it. Not a refusal; the next read is whole.
      if (
        current.watch.generation === access.watch.generation &&
        current.watch.rebuilds !== access.watch.rebuilds
      )
        throw rebuilding();
      if (
        current.watch.generation !== access.watch.generation ||
        current.edition !== access.edition ||
        current.revocations !== access.revocations ||
        current.lease?.evidence !== access.lease?.evidence ||
        current.evidence !== access.evidence
      )
        throw forbidden();
    };
    const assertCollectionForSpace = (watch: SpaceWatch, collection: string) => {
      if (!options.spaceTypes[watch.spaceType]?.collections.includes(collection)) {
        throw invalidRequest(
          `collection ${collection} is not allowed for Space type ${watch.spaceType}`,
        );
      }
    };
    const references = (rows: Record<string, unknown> | undefined) =>
      Object.fromEntries(
        Object.entries(rows ?? {}).map(([uri, row]) => [
          uri,
          parsedRecord(row as Record<string, unknown>),
        ]),
      );

    const collectionEntry = (collection: string) => {
      const entry = Object.entries(projection.collections).find(
        ([, candidate]) => candidate.collection === collection,
      );
      if (!entry) throw invalidRequest("unknown collection");
      return entry;
    };
    /** The query for one collection of a Space already authorized. */
    const recordQuery = (access: Access, collection: string) => {
      const [short, config] = collectionEntry(collection);
      assertCollectionForSpace(access.watch, collection);
      return {
        config,
        query: {
          scope: {
            kind: "isolated" as const,
            key: spaceProjectionKey(access.parsed.uri, access.watch.generation),
          },
          collection: short,
        },
      };
    };
    const recordRead = async (
      {
        userDid,
        space,
        collection,
      }: { userDid?: string; space: string; collection: string },
      operation: string,
    ) => {
      await ready();
      const [short] = collectionEntry(collection);
      const method = collectionMethod(namespace, short, operation);
      const access = await activeWatch(userDid, space, method);
      return {
        access,
        async finish() {
          // `recheck` reads the watch again and compares `rebuilds` itself.
          if (userDid) return recheck(access, userDid, space, method);
          await recheckAnonymous(access.edition, access.watch);
          await whole(access);
        },
      };
    };
    const listRecords = async <T>(access: Access, input: SpaceListInput) => {
      const { query, config } = recordQuery(access, input.collection);
      const { filterIn, did } = input;
      let match;
      if (filterIn !== undefined) {
        if (
          !filterIn ||
          typeof filterIn.field !== "string" ||
          !Object.hasOwn(config.queryable ?? {}, filterIn.field) ||
          (did !== undefined && !validDid(did)) ||
          input.search ||
          Object.keys(input.filters ?? {}).length ||
          Object.keys(input.rangeFilters ?? {}).length
        )
          throw invalidRequest("invalid indexed batch filter");
        match = {
          field: filterIn.field,
          values: batchValues(filterIn.values),
        };
      }
      const limit = input.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw invalidRequest("invalid limit");
      }
      const result = await queryIsolatedRecords(db, projection, {
        ...query,
        filterIn: match,
        ...(did ? { did } : {}),
        limit,
        cursor: input.cursor,
        search: input.search,
        filters: input.filters ?? {},
        rangeFilters: input.rangeFilters ?? {},
      });
      return {
        batch: !!match,
        page: {
          records: result.records.map((row) =>
            parsedRecord(row as unknown as Record<string, unknown>),
          ) as T[],
          ...(result.cursor ? { cursor: result.cursor } : {}),
          references: references(
            result.references as unknown as Record<string, unknown>,
          ),
        },
      };
    };
    const getRecords = async <T>(
      access: Access,
      input: { collection: string; uris: readonly string[] },
    ) => {
      const { query } = recordQuery(access, input.collection);
      const uris = batchValues(input.uris);
      const result = await queryIsolatedRecords(db, projection, {
        ...query,
        uris,
        limit: uris.length,
      });
      const found = new Map(
        result.records.map((row) => [
          row.uri,
          parsedRecord(row as unknown as Record<string, unknown>) as T,
        ]),
      );
      return { records: uris.map((uri) => found.get(uri) ?? null) };
    };
    const freshness = async (watch: SpaceWatch) => {
      const at = await getAuthoritySyncedAt(db, watch);
      return {
        generation: watch.generation,
        ...(at !== null ? { authoritySyncedAt: new Date(at).toISOString() } : {}),
      };
    };

    const methods: IntegratedSpacesRuntime = {
      async ready() { await init; },
      async follow(input) {
        const parsed = spaceRef(input.space);
        const type = options.spaceTypes[parsed.type];
        if (
          !type ||
          (type.skey !== undefined && parsed.skey !== type.skey) ||
          input.mode !== "public"
        )
          throw invalidRequest("unsupported public watch");
        if (
          !Number.isSafeInteger(input.refreshMs) ||
          input.refreshMs < 1 ||
          !Number.isSafeInteger(input.maxAgeMs) ||
          input.maxAgeMs < input.refreshMs
        )
          throw invalidRequest("expected 0 < refreshMs <= maxAgeMs");
        await ready();
        await followPublic(db, input);
      },
      async unfollow({ space }) {
        await ready();
        await unfollowPublic(db, spaceRef(space).uri);
      },
      async getPublicSnapshot({ space, uris }) {
        const parsed = spaceRef(space);
        if (!Array.isArray(uris) || uris.length < 1 || uris.length > 20)
          throw invalidRequest("expected 1 to 20 authority record URIs");
        const type = options.spaceTypes[parsed.type];
        if (!type || (type.skey !== undefined && parsed.skey !== type.skey))
          return null;
        const requests = Array.from(uris, (uri) => {
          const record = spaceRecordRef(uri);
          const entry = Object.entries(projection.collections).find(
            ([, candidate]) => candidate.collection === record.collection,
          );
          if (
            record.spaceUri !== parsed.uri ||
            record.writerDid !== parsed.authorityDid ||
            !type.collections.includes(record.collection) ||
            !entry
          )
            throw invalidRequest(
              "expected an allowed record by the authority in this Space",
            );
          return { uri: record.uri, collection: entry[0] };
        });
        await ready();
        if (type.allowStored && !(await type.allowStored(parsed.authorityDid, parsed.uri, db, true))) return null;
        const before = await publicEdition(db, parsed.uri);
        if (!before) return null;
        const { edition, ...info } = before;
        const records = await Promise.all(
          requests.map(async ({ uri, collection }) => {
            const result = await queryIsolatedRecords(db, projection, {
              scope: {
                kind: "isolated",
                key: spaceProjectionKey(parsed.uri, info.generation),
              },
              collection,
              uri,
              limit: 1,
            });
            const row = result.records[0];
            return row
              ? parsedRecord(row as unknown as Record<string, unknown>)
              : null;
          }),
        );
        return (await publicEdition(db, parsed.uri))?.edition === edition
          ? { ...info, records }
          : null;
      },
      async authorizeSpace(input) {
        await ready();
        const parsed = spaceRef(input.space);
        if (!options.spaceTypes[parsed.type]) {
          throw new SpacesRuntimeError(
            "UnsupportedSpace",
            400,
            "Unsupported Space",
            "request",
          );
        }
        const anonymous =
          input.userDid === undefined && input.delegation === undefined;
        // Every refusal of a read without a person is this one answer, so it
        // tells nothing about Spaces that are not public.
        const notPublic = () =>
          new SpacesRuntimeError("Forbidden", 403, "Space access denied");
        if (anonymous) {
          if (input.rediscover)
            throw invalidRequest("rediscovery needs a person");
        } else {
          if (!validDid(input.userDid))
            throw invalidRequest("invalid user DID");
          if (!input.delegation) throw invalidRequest("delegation is required");
          const failure = delegationFailure(input.delegation, {
            userDid: input.userDid,
            spaceUri: parsed.uri,
          });
          if (failure) {
            throw new SpacesRuntimeError(
              failure,
              failure === "DelegationExpired" ? 401 : 403,
              DELEGATION_FAILURE_MESSAGES[failure],
              "reauthorize",
            );
          }
        }
        const userDid = input.userDid;
        const authorizedAt = Date.now();
        const existingWatch = await getSpaceWatch(db, parsed.uri);
        if (!anonymous) {
          if (existingWatch?.status === "hidden" && input.rediscover !== true) {
            throw new SpacesRuntimeError(
              "RediscoveryRequired",
              409,
              "Explicit rediscovery is required",
            );
          }
          if (input.rediscover === true && existingWatch?.status !== "hidden") {
            throw new SpacesRuntimeError(
              "RediscoveryNotAllowed",
              409,
              "Rediscovery is not allowed for this Space",
            );
          }
        }
        // Read before asking the authority: a revocation after this point
        // wins over the grant this call would save.
        const { revocations: revocationsSeen, lease: existingLease } = userDid
          ? await loadReadGrant(db, { userDid, spaceUri: parsed.uri, generation: existingWatch?.generation ?? 1 })
          : { revocations: 0, lease: null };
        let authorityPds = "";
        const encryptionKey = stringBinding(env, encryptionBinding);
        const targetGeneration = existingWatch ? existingWatch.generation : 1;
        const fence = anonymous ? await beginDirect(db, parsed.uri, targetGeneration) : undefined;
        let notify: NotifyRegistration | undefined;
        if (!anonymous && registrationModeFor(env) === "enabled") {
          const token = await spaceNotifyToken({
            spaceUri: parsed.uri,
            generation: targetGeneration,
            encryptionKey,
          });
          notify = { endpoint: options.service.endpoint, token };
        }
        let transport;
        try {
          // A host the authority has left must not refuse for it: on a
          // failure the DID document is read again and a moved authority's
          // new host asked once, before any grant is dropped.
          transport = await engine.identities.withPds(
            parsed.authorityDid,
            async (pds) => {
              await engine.checkHost(parsed.uri, pds);
              authorityPds = pds;
              return authorizeSpaceSync({
                authorityPds: pds,
                ...(anonymous ? {} : { delegationToken: input.delegation }),
                spaceUri: parsed.uri,
                notify,
                fetch: options.protocol?.fetch,
              });
            },
          );
        } catch (error) {
          const refused =
            error instanceof SpaceProtocolError &&
            !error.deleted &&
            error.outcome === "refused";
          if (error instanceof SpaceProtocolError && error.deleted) {
            await denyPublic(db, parsed.uri, targetGeneration, true);
            const current = await getSpaceWatch(db, parsed.uri);
            if (current?.generation === targetGeneration && current.status !== "hidden") {
              await hideDeletedSpace(db, current);
              await purgeSpaceGeneration(db, projection, current);
              await invalidate(parsed.uri, env);
            }
          } else if (refused && anonymous) {
            // No longer open to anyone: stop serving it without a person.
            await denyPublic(db, parsed.uri, targetGeneration);
          } else if (refused && userDid) {
            if (existingWatch && existingLease) {
              // A confirmed refusal supersedes this viewer's old read grant,
              // not other viewers' grants or a newer concurrent authorization.
              await invalidateAccessLease(db, {
                userDid,
                spaceUri: parsed.uri,
                generation: existingWatch.generation,
                evidence: existingLease.evidence,
              });
            }
            // Grants that had already run out go too, so the Space stops
            // being listed for this person as one to authorize again.
            await deleteExpiredAccessLeases(db, {
              userDid,
              spaceUri: parsed.uri,
            });
          }
          // A token problem or an outage revokes nothing.
          if (
            anonymous &&
            error instanceof SpaceProtocolError &&
            (error.deleted || error.outcome !== "unavailable")
          )
            throw notPublic();
          throw runtimeFailure(error);
        }
        const fresh = !existingWatch || existingWatch.status === "hidden";
        if (existingWatch?.spaceRev && transport.spaceRev && options.spaceTypes[parsed.type]?.checkLeases) {
          if (!isValidTid(transport.spaceRev)) throw new SpacesRuntimeError("InvalidRevision", 502);
          if (revBefore(existingWatch.spaceRev, transport.spaceRev))
            await requireAuthorityRev(db, existingWatch, transport.spaceRev);
        }
        const provisionalWatch: SpaceWatch = {
          spaceUri: parsed.uri,
          authorityDid: parsed.authorityDid,
          spaceType: parsed.type,
          generation: targetGeneration,
          status: "active",
          registrationExpiresAt: null,
          registrationPdsUrl: null,
          nextReconcileAt: Date.now(),
          lastReconciledAt: null,
          lastError: null,
          spaceRev: null,
          consecutiveFailures: 0,
          lastFullReconcileAt: null,
          publicRead: false,
          publicUntil: null,
          rebuilding: false,
          rebuilds: 0,
          ...(fresh ? {} : existingWatch),
          // A new or rediscovered Space is decided afresh.
          policy: fresh ? null : existingWatch!.policy,
        };
        let decision, cid;
        try {
          ({decision, cid} = await engine.validatePolicy(provisionalWatch, transport));
        } catch (error) {
          if (
            error instanceof SpaceProtocolError &&
            error.outcome === "refused" &&
            (anonymous || error.code.startsWith("Policy") || error.deleted)
          ) {
            await denyPublic(db, parsed.uri, targetGeneration, error.deleted);
          }
          // An outage reading the policy is reported as one: the authority
          // already issued an anonymous credential, so this tells nothing
          // about a Space that is not public.
          if (
            anonymous &&
            error instanceof SpaceProtocolError &&
            error.outcome !== "unavailable"
          )
            throw notPublic();
          throw runtimeFailure(error);
        }
        if (anonymous) {
          // The authority issued a credential without a delegation, which it
          // does only for a Space that does not gate on the account; the
          // verified policy must say so too. Managed Spaces are not read
          // without a person.
          if (
            !decision.publicRead ||
            decision.policy === "com.atproto.managedspace.policy" ||
            existingWatch?.status === "hidden"
          ) {
            await denyPublic(db, parsed.uri, targetGeneration);
            throw notPublic();
          }
        }
        const leaseExpiry = Math.min(transport.expiresAt, authorizedAt +
          (options.spaceTypes[parsed.type]?.accessLeaseMs ?? options.accessLeaseMs ?? 60 * 60_000));
        const personal = async (generation: number) => {
          if (!userDid) return;
          if (!(await saveAccessLease(db, { userDid, spaceUri: parsed.uri, generation,
            expiresAt: leaseExpiry, revocationsSeen })))
            throw new SpacesRuntimeError("Forbidden", 403, "Space access denied", "refused");
        };
        // A personal renewal is not a request to replace another person's
        // working sync transport. Still verify the MAC and published CID.
        if (userDid && !notify && !input.verifyWriters && !input.rediscover && existingWatch?.status === "active" &&
            !existingWatch.rebuilding && !existingWatch.lastError && existingWatch.lastReconciledAt &&
            existingWatch.policy === decision.policy && !decision.publicRead &&
            existingWatch.spaceRev && existingWatch.spaceRev === transport.spaceRev) {
          const authority = await renewableAuthority(db, existingWatch, cid);
          if (authority) {
            if (authority.expiresAt <= Date.now() + (options.credentialRenewalWindowMs ?? 60_000)) {
              await saveCredential(db, { spaceUri: parsed.uri, generation: targetGeneration,
                viewerDid: userDid, credential: await transport.serialize(), encryptionKey,
                replaceBefore: Date.now() + (options.credentialRenewalWindowMs ?? 60_000) });
            }
            await personal(targetGeneration);
            await markAuthoritySynced(db, existingWatch, authorizedAt, transport.spaceRev, authority);
            return { space: parsed.uri, generation: targetGeneration, accessExpiresAt: new Date(leaseExpiry).toISOString(), unchanged: true };
          }
        }
        // Record verified policy loss before any fallible credential or
        // personal lease write, including a concurrent viewer revocation.
        if (!decision.publicRead) await denyPublic(db, parsed.uri, targetGeneration);
        if (fence && (await anonymousFence(db, parsed.uri, targetGeneration)).epoch !== fence.epoch) throw notPublic();
        const watch =
          input.rediscover === true
            ? await rediscoverSpace(db, parsed.uri, { ...decision, expectedGeneration: targetGeneration })
            : await ensureSpaceWatch(db, {
                spaceUri: parsed.uri,
                expectedGeneration: targetGeneration,
                policy: decision.policy,
                publicRead: decision.publicRead,
                anonymous: fence,
              });
        if (watch.policy !== decision.policy) {
          throw new SpacesRuntimeError(
            "PolicyChanged",
            403,
            "The Space's policy changed kind since it was connected",
            "refused",
          );
        }
        await saveCredential(db, {
          spaceUri: parsed.uri,
          generation: watch.generation,
          // Renewal asks for this person first; nobody for a public read.
          viewerDid: userDid ?? "",
          credential: await transport.serialize(),
          encryptionKey,
          anonymous: fence,
          ...(userDid && !notify && !input.verifyWriters && existingWatch?.status === "active" &&
              !existingWatch.publicRead && !existingWatch.lastError && !decision.publicRead
            ? { replaceBefore: Date.now() + (options.credentialRenewalWindowMs ?? 60_000) } : {}),
        });
        await personal(watch.generation);
        // A verified read cannot reuse an earlier pass, even at the same revision.
        const verification = input.verifyWriters && input.wait && !anonymous
          ? { generation: targetGeneration, spaceRev: transport.spaceRev, complete: false }
          : undefined;
        const alreadyCaughtUp = (
          !verification && !anonymous && existingWatch &&
          (existingWatch.status === "active" || existingWatch.status === "idle") &&
          !existingWatch.rebuilding && existingWatch.lastReconciledAt !== null &&
          existingWatch.spaceRev !== null &&
          transport.spaceRev !== undefined &&
          existingWatch.spaceRev === transport.spaceRev &&
          (await listRepoFailures(db, watch)).length === 0 &&
          await certifiedAuthority(db, watch, options.spaceTypes[parsed.type]?.checkLeases ? cid : undefined)
        );
        await updateWatch(db, parsed.uri, {
          status: "active",
          error: null,
          consecutiveFailures: 0,
          publicRead: decision.publicRead,
          anonymous: fence,
          ...(decision.publicRead ? {} : { publicUntil: null }),
          ...(alreadyCaughtUp ? {} : { nextReconcileAt: Date.now() }),
          ...(notify
            ? {
                registrationExpiresAt: new Date(
                  transport.expiresAt,
                ).toISOString(),
                registrationPdsUrl: authorityPds,
              }
            : {}),
          expectedGeneration: watch.generation,
        });
        // The authority just issued a credential at the revision already
        // processed here with no writer failing: nothing was written since,
        // its own repo included.
        if (alreadyCaughtUp) await markAuthoritySynced(db, watch, authorizedAt, transport.spaceRev!, alreadyCaughtUp);
        if (!alreadyCaughtUp) {
          // An approval is tied to this exact verified anonymous transport;
          // do not send credentials or grant authority through a queue.
          const direct = fence ? { fence, cid, transport, expiresAt: leaseExpiry } : undefined;
          if (input.wait) {
            try {
              await engine.reconcileSpace(parsed.uri, { direct, verification, issuedRev: transport.spaceRev });
            } catch (error) {
              throw runtimeFailure(error);
            }
          } else if (direct) {
            ctx.waitUntil(engine.reconcileSpace(parsed.uri, { direct }));
          } else
            await enqueue(
              env,
              ctx,
              { kind: "reconcile", space: parsed.uri },
              () => engine.reconcileSpace(parsed.uri),
            );
        }
        return {
          space: parsed.uri,
          generation: watch.generation,
          accessExpiresAt: new Date(leaseExpiry).toISOString(),
          ...(alreadyCaughtUp ? { unchanged: true as const } : {}),
          ...(verification ? { writersVerified: verification.complete } : {}),
        };
      },

      async syncSpace(input) {
        await ready();
        const method = `${namespace}.${SYNC_SPACE_METHOD}`;
        const { parsed, watch } = await activeWatch(
          input.userDid,
          input.space,
          method,
        );
        if (input.repo !== undefined && !validDid(input.repo)) {
          throw invalidRequest("invalid repo DID");
        }
        const preferredRepo = validDid(input.repo) ? input.repo : undefined;
        // One budget for the whole call, fast path and fallback together.
        const deadline = Date.now() + 25_000;
        if (
          input.wait &&
          preferredRepo &&
          watch.status === "active" &&
          (preferredRepo === input.userDid ||
            preferredRepo === watch.authorityDid ||
            input.userDid === watch.authorityDid)
        ) {
          // Reading one's own write back (or the owner's, or the owner
          // reading any writer): sync that writer alone, with the usual MAC,
          // LtHash and Lexicon checks, without the authority's writer listing
          // or policy read. This is not what an authority-sent `#repoWrite`
          // is: the authority is not asked whether the writer is still in the
          // Space, so only the caller's own repo and the authority's qualify,
          // and only a writer already synced here. A removal or a policy
          // change is seen at the next full pass. Anything unusual takes the
          // full pass below, which decides.
          let outcome: string | undefined;
          if (await getRepoState(db, watch, preferredRepo)) {
            try {
              ({ outcome } = await engine.syncRepo(
                parsed.uri,
                preferredRepo,
                undefined,
                { deadline, waitForLease: true },
              ));
            } catch (error) {
              // No credential here, or it was revoked: the Space went idle,
              // as a full pass would have made it. Out of time: do not start
              // a full pass on top. Anything else the full pass decides.
              if (
                error instanceof SpaceCredentialMissingError ||
                (error instanceof SpaceProtocolError && error.outcome === "refused" &&
                  error.code === "CredentialRevoked")
              )
                throw runtimeFailure(error);
              if (error instanceof SyncDeadlineExceededError) {
                await enqueue(
                  env,
                  ctx,
                  { kind: "reconcile", space: parsed.uri, preferredRepo },
                  () => engine.reconcileSpace(parsed.uri, { preferredRepo }),
                );
                throw runtimeFailure(error);
              }
            }
          }
          if (outcome === "failed") {
            // The writer's host failed: it is on the retry list with backoff,
            // as in a full pass. Make the Space due when that retry is.
            const failure = (await listRepoFailures(db, watch)).find(
              (item) => item.repoDid === preferredRepo,
            );
            if (failure && failure.retryAfter < watch.nextReconcileAt) {
              await updateWatch(db, parsed.uri, {
                nextReconcileAt: Math.max(Date.now(), failure.retryAfter),
                expectedGeneration: watch.generation,
                expectedStatus: "active",
              });
            }
          }
          if (
            outcome === "synced" ||
            outcome === "unchanged" ||
            outcome === "behind" ||
            outcome === "failed"
          ) {
            // The other writers follow on the Space's own schedule; one is
            // started now only if it is due anyway.
            if (watch.nextReconcileAt > Date.now()) return { queued: false };
            await enqueue(
              env,
              ctx,
              { kind: "reconcile", space: parsed.uri },
              () => engine.reconcileSpace(parsed.uri),
            );
            return { queued: false };
          }
        }
        if (input.wait) {
          try {
            await engine.reconcileSpace(parsed.uri, {
              preferredRepo,
              onDemand: scheduledReconcileMode === "public-only",
              deadline,
            });
          } catch (error) {
            throw runtimeFailure(error);
          }
          return { queued: false };
        }
        await enqueue(
          env,
          ctx,
          { kind: "reconcile", space: parsed.uri, preferredRepo },
          () => engine.reconcileSpace(parsed.uri, { preferredRepo }),
        );
        return { queued: true };
      },

      async getAccess(input) {
        await ready();
        const parsed = spaceRef(input.space);
        if (input.userDid !== undefined && !validDid(input.userDid))
          throw invalidRequest("invalid user DID");
        const watch = await getSpaceWatch(db, parsed.uri);
        if (
          !watch ||
          (watch.status !== "active" && watch.status !== "idle") ||
          watch.rebuilding
        )
          return { read: false };
        if (!input.userDid) {
          const approved = await approvedDirect(db, watch);
          return approved
            ? { read: true, expiresAt: new Date(approved.expiresAt).toISOString() }
            : { read: false };
        }
        const decision = await readDecision(
          watch,
          input.userDid,
          parsed.uri,
          `${namespace}.getAccess`,
        );
        const read = decision.allowed;
        // The grant the decision already looked at, when it looked.
        const lease =
          decision.lease !== undefined
            ? decision.lease
            : await loadAccessLease(db, {
                userDid: input.userDid,
                spaceUri: parsed.uri,
                generation: watch.generation,
              });
        return {
          read,
          ...(read && lease
            ? {
                grantedAt: new Date(lease.grantedAt).toISOString(),
                expiresAt: new Date(lease.expiresAt).toISOString(),
              }
            : {}),
        };
      },

      async confirmSpaceDeleted(input) {
        await ready();
        const parsed = spaceRef(input.space);
        return { deleted: await engine.confirmSpaceDeletion(parsed.uri) };
      },

      async revokeAccess(input) {
        await ready();
        if (!validDid(input.userDid)) throw invalidRequest("invalid user DID");
        await revokeAccessLeases(db, {
          userDid: input.userDid,
          spaceUri: spaceRef(input.space).uri,
        });
      },

      async getSpaceState(input) {
        await ready();
        const { watch } = await activeWatch(
          input.userDid,
          input.space,
          `${namespace}.getSpaceState`,
        );
        const [states, failures, fresh, credential] = await Promise.all([
          listRepoStates(db, watch),
          listRepoFailures(db, watch),
          freshness(watch),
          db.prepare(`SELECT expires_at FROM spaces_credentials WHERE space_uri = ? AND space_generation = ? AND expires_at > ?`)
            .bind(watch.spaceUri, watch.generation, Date.now()).first<{ expires_at: number | string }>(),
        ]);
        return {
          generation: watch.generation,
          ...(credential ? { credentialExpiresAt: new Date(Number(credential.expires_at)).toISOString() } : {}),
          ...(watch.lastReconciledAt !== null
            ? { lastSyncedAt: new Date(watch.lastReconciledAt).toISOString() }
            : {}),
          ...(fresh.authoritySyncedAt
            ? { authoritySyncedAt: fresh.authoritySyncedAt }
            : {}),
          ...(watch.spaceRev ? { spaceRev: watch.spaceRev } : {}),
          writers: states.map((state) => state.repoDid).sort(),
          failedWriters: failures.map((failure) => failure.repoDid).sort(),
          ...(watch.lastError ? { error: watch.lastError } : {}),
        };
      },

      async snapshot(input) {
        await ready();
        if (
          !input ||
          typeof input !== "object" ||
          (input.authorityDid !== null && !validDid(input.authorityDid)) ||
          (input.userDid !== undefined && !validDid(input.userDid)) ||
          !Array.isArray(input.spaces)
        )
          throw invalidRequest("invalid snapshot");
        let plan;
        try {
          plan = planSnapshot(db, projection, options.spaceTypes, input, Date.now(), options.orders);
          const rows = await readTogether(db, plan.statements);
          return plan.read(rows, Date.now());
        } catch (error) {
          if (error instanceof SnapshotUnsupportedError)
            throw new SpacesRuntimeError("SnapshotUnsupported", 501, error.message, "request");
          if (error instanceof TypeError) throw invalidRequest(error.message);
          throw error;
        }
      },

      async getSpaceFreshness(input) {
        await ready();
        const { watch } = await activeWatch(
          input.userDid,
          input.space,
          `${namespace}.getSpaceState`,
        );
        return freshness(watch);
      },

      async readSpace<T>(
        input: Parameters<IntegratedSpacesRuntime["readSpace"]>[0],
        read: (reader: SpaceReader) => Promise<T>,
      ) {
        await ready();
        if (!input || typeof input !== "object" || typeof read !== "function")
          throw invalidRequest("expected a Space and a read callback");
        const { userDid, space } = input;
        const method = `${namespace}.${READ_SPACE_METHOD}`;
        const access = await activeWatch(userDid, space, method);
        const { watch } = access;
        const deadline = Date.now() + READ_SESSION_MS;
        const late = () =>
          new SpacesRuntimeError(
            "Unavailable",
            503,
            "Read session took too long",
            "unavailable",
          );
        let open = true;
        let reads = 0;
        let pending = 0;
        let failure: SpacesRuntimeError | undefined;
        const managedMethods = new Set<string>();
        /** One local read of the session. A managing app's authorizer hears
         * of each read by its own method, as outside a session. */
        const step = async <R>(
          collection: string | undefined,
          operation: string,
          work: () => Promise<R>,
        ): Promise<R> => {
          pending++;
          try {
            if (!open) throw invalidRequest("this read session has ended");
            if (++reads > READ_SESSION_READS)
              throw invalidRequest("too many reads in one session");
            if (Date.now() > deadline) throw late();
            if (watch.policy === "com.atproto.managedspace.policy") {
              const managed = collection
                ? collectionMethod(namespace, collectionEntry(collection)[0], operation)
                : `${namespace}.${operation}`;
              if (!(await readDecision(watch, userDid, access.parsed.uri, managed)).allowed)
                throw forbidden();
              managedMethods.add(managed);
            }
            const result = await work();
            if (!open) throw invalidRequest("this read session has ended");
            return result;
          } catch (error) {
            failure ??= runtimeFailure(error);
            throw failure;
          } finally {
            pending--;
          }
        };
        const reader: SpaceReader = {
          generation: watch.generation,
          ...(access.lease
            ? { grantedAt: new Date(access.lease.grantedAt).toISOString() }
            : {}),
          freshness: () => step(undefined, "getSpaceState", () => freshness(watch)),
          listRecords: <R>(list: SpaceListInput) =>
            step(list?.collection, LIST_SPACE_RECORDS_METHOD, async () =>
              (await listRecords<R>(access, list)).page,
            ),
          getRecords: <R>(get: { collection: string; uris: readonly string[] }) =>
            step(get?.collection, GET_SPACE_RECORD_METHOD, () =>
              getRecords<R>(access, get),
            ),
        };
        let result: T;
        try {
          result = await read(reader);
        } catch (error) {
          // The application's own error, or a reader's (already a runtime
          // error): it leaves as thrown, and nothing read leaves with it.
          throw new SessionFailure(error);
        } finally {
          open = false;
        }
        if (failure) throw failure;
        if (pending) throw invalidRequest("unfinished reads in session");
        if (Date.now() > deadline) throw late();
        // A managing app can revoke just one collection while still allowing
        // the general readSpace method. Check each distinct permission used.
        for (const managed of managedMethods) {
          if (!(await readDecision(watch, userDid, access.parsed.uri, managed)).allowed)
            throw forbidden();
        }
        await recheck(access, userDid, space, method);
        if (Date.now() > deadline) throw late();
        return result;
      },

      async listSpaceMembers(input) {
        await ready();
        const parsed = spaceRef(input.space);
        const type = options.spaceTypes[parsed.type];
        if (!type) {
          throw new SpacesRuntimeError(
            "UnsupportedSpace",
            400,
            "Unsupported Space",
            "request",
          );
        }
        const watch = await getSpaceWatch(db, parsed.uri);
        // Not connected yet: allowed if the type takes memberspaces. The
        // owner's own session asks, and the PDS refuses other kinds itself.
        const mayBeMemberspace = spaceTypePolicies(type).some(
          (policy) => policy.$type === "com.atproto.memberspace.policy",
        );
        const policy =
          watch?.policy ??
          (mayBeMemberspace ? "com.atproto.memberspace.policy" : null);
        if (policy !== "com.atproto.memberspace.policy") {
          throw invalidRequest("Only a memberspace has a member list");
        }
        // The PDS answers listMembers for the owner alone; so does this.
        if (input.session.did !== parsed.authorityDid) {
          throw new SpacesRuntimeError("Forbidden", 403, "Space access denied");
        }
        const maxAge = input.maxAgeMs ?? 60_000;
        const cached = await loadMemberList(db, parsed.uri);
        if (cached && Date.now() - cached.fetchedAt < maxAge) {
          return {
            members: cached.members,
            capped: cached.capped,
            fetchedAt: new Date(cached.fetchedAt).toISOString(),
          };
        }
        const members: Array<{ did: string; read: boolean; write: boolean }> =
          [];
        let cursor: string | undefined;
        let capped = true;
        for (let page = 0; page < MEMBER_LIST_PAGES; page++) {
          const query = new URLSearchParams({
            space: parsed.uri,
            limit: "100",
          });
          if (cursor) query.set("cursor", cursor);
          const response = await input.session.handle(
            `/xrpc/com.atproto.memberspace.listMembers?${query}`,
            { headers: { accept: "application/json" } },
          );
          const body = (await response.json().catch(() => ({}))) as {
            members?: unknown;
            cursor?: unknown;
            error?: unknown;
            message?: unknown;
          };
          if (!response.ok) {
            throw new SpaceProtocolError(
              response.status,
              typeof body.error === "string" ? body.error : "UpstreamFailure",
              typeof body.message === "string" ? body.message : undefined,
            );
          }
          const listed = Array.isArray(body.members) ? body.members : [];
          for (const entry of listed) {
            const member = entry as Record<string, unknown> | null;
            if (validDid(member?.did)) {
              members.push({
                did: member!.did as string,
                read: member!.read === true,
                write: member!.write === true,
              });
            }
          }
          cursor = typeof body.cursor === "string" ? body.cursor : undefined;
          if (!cursor || listed.length === 0) {
            capped = false;
            break;
          }
        }
        const fetchedAt = Date.now();
        await saveMemberList(db, parsed.uri, { members, capped, fetchedAt });
        return {
          members,
          capped,
          fetchedAt: new Date(fetchedAt).toISOString(),
        };
      },

      async getSpaceBlob(input) {
        await ready();
        const record = spaceRecordRef(input.uri);
        const method = `${namespace}.getSpaceBlob`;
        const access = await activeWatch(input.userDid, input.space, method);
        const { parsed, watch } = access;
        if (record.spaceUri !== parsed.uri)
          throw invalidRequest("record is not in this Space");
        assertCollectionForSpace(watch, record.collection);
        const maxBytes = input.maxBytes ?? MAX_BLOB_BYTES;
        if (
          !Number.isSafeInteger(maxBytes) ||
          maxBytes < 1 ||
          maxBytes > MAX_BLOB_BYTES
        ) {
          throw invalidRequest("invalid maxBytes");
        }
        const found = await queryIsolatedRecords(db, projection, {
          scope: {
            kind: "isolated",
            key: spaceProjectionKey(parsed.uri, watch.generation),
          },
          collection: record.collection,
          uri: record.uri,
          limit: 1,
        });
        const row = found.records[0];
        // One answer for a missing record, an uncited CID and a missing
        // blob, so a caller cannot probe which blobs a writer holds.
        const missing = () => new SpacesRuntimeError("BlobNotFound", 404);
        if (!row?.record) throw missing();
        const cited = citedBlob(
          typeof row.record === "string" ? JSON.parse(row.record) : row.record,
          input.cid,
        );
        if (!cited) throw missing();
        if (cited.size > maxBytes)
          throw new SpacesRuntimeError("BlobTooLarge", 413);
        // The citation is only as good as the copy it was read from: a
        // rewrite that began since admission may have written this record
        // and not yet the rest. No host is asked on that.
        await whole(access);
        // The writer may have been removed since the record was read.
        const writer = await getRepoState(db, watch, record.writerDid);
        if (!writer || writer.incomplete) throw missing();
        let bytes: Uint8Array | null;
        try {
          bytes = await engine.readBlob(watch, {
            repo: record.writerDid,
            cid: input.cid,
            maxBytes,
          });
        } catch (error) {
          throw runtimeFailure(error);
        }
        // The fetch took time. A person is authorized again as for a batch
        // of records; without one the same edition must still stand. Either
        // way no rewrite began meanwhile.
        if (input.userDid) await recheck(access, input.userDid, input.space, method);
        else {
          await recheckAnonymous(access.edition, watch);
          await whole(access);
        }
        if (!bytes) throw missing();
        return { bytes, mimeType: cited.mimeType, size: bytes.byteLength };
      },

      async namePeople(dids) {
        await ready();
        return nameSpacePeople(dids, options.people ?? {}, {
          db,
          identities: engine.identities,
          protocol: options.protocol,
          context: { env },
        });
      },

      async listSpaces(input) {
        await ready();
        const limit = input.limit ?? 100;
        if (
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 200 ||
          (input.cursor?.length ?? 0) > 2_048
        ) {
          throw invalidRequest("invalid list options");
        }
        if (
          input.spaceType !== undefined &&
          !options.spaceTypes[input.spaceType]
        )
          throw invalidRequest("unknown Space type");
        const watches = new Map<string, SpaceWatch>();
        const lapsed = new Set<string>();
        const now = Date.now();
        const mayList = (watch: SpaceWatch) =>
          accessAllowed(env, db, watch, {
            userDid: input.userDid,
            spaceUri: watch.spaceUri,
            action: "read",
            method: `${namespace}.${LIST_SPACES_METHOD}`,
          });
        // Leases are discovery candidates, not managing-app authorization.
        // Fill the page after authorization so denied candidates cannot hide
        // later accessible Spaces or leak their URI through a cursor.
        let indexedCursor = input.cursor;
        while (watches.size <= limit) {
          const indexed = await listConnectedSpaceWatches(db, {
            userDid: input.userDid,
            cursor: indexedCursor,
            limit: limit + 1,
            spaceType: input.spaceType,
            includeLapsed: input.includeLapsed,
            now,
          });
          for (const watch of indexed) {
            const managed = watch.policy === "com.atproto.managedspace.policy";
            if (watch.status === "paused") {
              // Only reachable with includeLapsed: refused for now, retried.
              if (managed && watch.authorityDid !== input.userDid) continue;
              lapsed.add(watch.spaceUri);
              watches.set(watch.spaceUri, watch);
            } else if (
              !managed &&
              watch.authorityDid !== input.userDid &&
              (watch.leaseExpiresAt ?? 0) <= now
            ) {
              // Only reachable with includeLapsed: a past grant, not access.
              lapsed.add(watch.spaceUri);
              watches.set(watch.spaceUri, watch);
            } else if (await mayList(watch)) {
              watches.set(watch.spaceUri, watch);
            }
          }
          if (indexed.length < limit + 1) break;
          indexedCursor = indexed.at(-1)!.spaceUri;
        }
        if (input.includeInvited) {
          const invited = await listInvitedSpaceWatches(db, {
            did: input.userDid,
            cursor: input.cursor,
            limit: limit + 1,
            spaceType: input.spaceType,
          });
          for (const watch of invited) {
            if (watches.has(watch.spaceUri)) continue;
            if (watch.policy !== "com.atproto.memberspace.policy") continue;
            lapsed.add(watch.spaceUri);
            watches.set(watch.spaceUri, watch);
          }
        }
        let customTruncated = false;
        if (options.authorization?.listSpaces) {
          const listed = await options.authorization.listSpaces(input.userDid, {
            env,
            db,
          });
          customTruncated = listed.length > 1_000;
          for (const spaceUri of listed.slice(0, 1_000)) {
            if (
              typeof spaceUri !== "string" ||
              spaceUri <= (input.cursor ?? "")
            )
              continue;
            try {
              spaceRef(spaceUri);
            } catch {
              continue;
            }
            const watch = await getSpaceWatch(db, spaceUri);
            if (
              !watch ||
              (watch.status !== "active" && watch.status !== "idle")
            )
              continue;
            if (input.spaceType && watch.spaceType !== input.spaceType)
              continue;
            if (!watches.has(spaceUri) && (await mayList(watch)))
              watches.set(spaceUri, watch);
          }
        }
        const ordered = [...watches.values()].sort((left, right) =>
          left.spaceUri < right.spaceUri
            ? -1
            : left.spaceUri > right.spaceUri
              ? 1
              : 0,
        );
        const truncated = customTruncated || ordered.length > limit;
        const page = ordered.slice(0, limit);
        return {
          spaces: page.map((watch) => ({
            uri: watch.spaceUri,
            authorityDid: watch.authorityDid,
            type: watch.spaceType,
            read: !lapsed.has(watch.spaceUri),
            status: watch.status as "active" | "idle" | "paused",
          })),
          truncated,
          ...(truncated && page.length
            ? { cursor: page.at(-1)!.spaceUri }
            : {}),
        };
      },

      async subscribeSpace(input) {
        await ready();
        if (!subscriptionsEnabled) {
          throw new SpacesRuntimeError("SubscriptionsDisabled", 404);
        }
        const method = `${namespace}.${SUBSCRIBE_SPACE_METHOD}`;
        const { parsed } = await activeWatch(
          input.userDid,
          input.space,
          method,
        );
        const ticket = crypto.randomUUID().replaceAll("-", "");
        const expiresAt = Date.now() + subscriptionTicketTtlMs;
        const issued = await subscriptionHub(env, parsed.uri).fetch(
          new Request("https://subscriptions.internal/issue", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ticket, expiresAt }),
          }),
        );
        if (!issued.ok) {
          throw new SpacesRuntimeError("SubscriptionUnavailable", 503);
        }
        const socketUrl = new URL(
          "/subscribe",
          input.endpoint ?? options.service.endpoint,
        );
        socketUrl.protocol = socketUrl.protocol === "http:" ? "ws:" : "wss:";
        socketUrl.searchParams.set("space", parsed.uri);
        socketUrl.searchParams.set("ticket", ticket);
        return {
          url: socketUrl.href,
          expiresAt: new Date(expiresAt).toISOString(),
        };
      },

      async listSpaceRecords<T = Record<string, unknown>>(
        input: Parameters<IntegratedSpacesRuntime["listSpaceRecords"]>[0],
      ) {
        const { access, finish } = await recordRead(
          input,
          LIST_SPACE_RECORDS_METHOD,
        );
        const { page } = await listRecords<T>(access, input);
        await finish();
        return page;
      },

      async getSpaceRecords<T = Record<string, unknown>>(
        input: Parameters<IntegratedSpacesRuntime["getSpaceRecords"]>[0],
      ) {
        const { access, finish } = await recordRead(
          input,
          GET_SPACE_RECORD_METHOD,
        );
        const found = await getRecords<T>(access, input);
        await finish();
        return found;
      },

      async getSpaceRecord<T = Record<string, unknown>>(
        input: Parameters<IntegratedSpacesRuntime["getSpaceRecord"]>[0],
      ) {
        const { access, finish } = await recordRead(
          input,
          GET_SPACE_RECORD_METHOD,
        );
        const { query } = recordQuery(access, input.collection);
        const result = await queryIsolatedRecords(db, projection, {
          ...query,
          uri: input.uri,
          limit: 1,
        });
        await finish();
        const record = result.records[0];
        if (!record) throw new SpacesRuntimeError("RecordNotFound", 404);
        return {
          record: parsedRecord(
            record as unknown as Record<string, unknown>,
          ) as T,
          references: references(
            result.references as unknown as Record<string, unknown>,
          ),
        };
      },
    };
    // Every error leaves as a SpacesRuntimeError with an outcome.
    return Object.fromEntries(
      Object.entries(methods).map(([name, method]) => [
        name,
        (...args: unknown[]) =>
          (method as (...args: unknown[]) => Promise<unknown>)
            .apply(methods, args)
            .catch((error: unknown) => {
              if (error instanceof SessionFailure) throw error.thrown;
              throw runtimeFailure(error);
            }),
      ]),
    ) as unknown as IntegratedSpacesRuntime;
  };

  const handle = async (
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> => {
    const url = new URL(request.url);
    if (url.href.length > 16 * 1024)
      return json({ error: "RequestUriTooLong" }, 414);
    if (
      subscriptionsEnabled &&
      url.pathname === "/subscribe" &&
      request.method === "GET"
    ) {
      try {
        const parsed = parseSpaceUri(url.searchParams.get("space"));
        const ticket = url.searchParams.get("ticket");
        if (!ticket || !/^[A-Za-z0-9_-]{16,128}$/.test(ticket)) {
          return json({ error: "InvalidTicket" }, 401);
        }
        const internal = new URL("https://subscriptions.internal/connect");
        internal.searchParams.set("ticket", ticket);
        return subscriptionHub(env, parsed.uri).fetch(
          new Request(internal, {
            method: "GET",
            headers: request.headers,
          }),
        );
      } catch {
        return json({ error: "InvalidSubscription" }, 400);
      }
    }
    if (url.pathname === "/.well-known/did.json" && request.method === "GET") {
      return json({
        "@context": ["https://www.w3.org/ns/did/v1"],
        id: auth.serviceDid,
        service: [
          {
            id: options.service.audience,
            type: "AtprotoSpaceService",
            serviceEndpoint: options.service.endpoint,
          },
        ],
      });
    }
    if (
      url.pathname === "/.well-known/contrail-spaces" &&
      request.method === "GET"
    ) {
      return json({
        version: 1,
        status: "experimental",
        serviceDid: auth.serviceDid,
        audience: auth.audience,
        namespace,
        methods: exactMethods,
        notificationMethods,
        spaces: "0.1.0",
      });
    }

    const method = xrpcMethod(url.pathname);
    if (!method) return json({ error: "NotFound" }, 404);
    // People's reads have no HTTP route: the embedding application calls
    // `integrated(env, ctx)` for a person it authenticated itself.
    if (![...notificationMethods, ...exactMethods].includes(method)) {
      return json({ error: "MethodNotFound" }, 404);
    }
    const { db, init, engine } = runtime(env);
    await init;

    if (
      method === "com.atproto.space.confirmRegistration" &&
      request.method === "POST"
    ) {
      if (registrationModeFor(env) !== "enabled") {
        return json({ error: "InvalidRegistration" }, 403);
      }
      const body = await boundedJsonBody<{
        space?: unknown;
        token?: unknown;
        challenge?: unknown;
      }>(request, 8 * 1024);
      const parsed = parseSpaceUri(body.space);
      if (
        typeof body.token !== "string" ||
        body.token.length === 0 ||
        body.token.length > 512 ||
        typeof body.challenge !== "string" ||
        body.challenge.length === 0 ||
        body.challenge.length > 512
      ) {
        return json({ error: "InvalidRequest" }, 400);
      }
      if (!options.spaceTypes[parsed.type]) {
        return json({ error: "InvalidRegistration" }, 403);
      }
      const watch = await getSpaceWatch(db, parsed.uri);
      const generation = watch ? watch.generation : 1;
      const valid = await verifyNotifyToken({
        spaceUri: parsed.uri,
        generation,
        token: body.token,
        encryptionKey: stringBinding(env, encryptionBinding),
      });
      if (!valid) return json({ error: "InvalidRegistration" }, 403);
      return json({ challenge: body.challenge }, 200);
    }

    if (
      method === "com.atproto.space.notifySpaceUpdate" &&
      request.method === "POST"
    ) {
      const body = await boundedJsonBody<{
        space?: unknown;
        token?: unknown;
        update?: unknown;
      }>(request, 16 * 1024);
      const parsed = parseSpaceUri(body.space);
      if (
        typeof body.token !== "string" ||
        body.token.length === 0 ||
        body.token.length > 512 ||
        !body.update ||
        typeof body.update !== "object" ||
        Array.isArray(body.update)
      ) {
        return json({ error: "InvalidRequest" }, 400);
      }
      const watch = await getSpaceWatch(db, parsed.uri);
      if (!watch || watch.status === "hidden") {
        // Non-retryable 400 unregisters a removed/deleted Space cleanly.
        return json({ error: "InvalidRegistration" }, 400);
      }
      const valid = await verifyNotifyToken({
        spaceUri: parsed.uri,
        generation: watch.generation,
        token: body.token,
        encryptionKey: stringBinding(env, encryptionBinding),
      });
      if (!valid) return json({ error: "InvalidRegistration" }, 400);

      const update = body.update as Record<string, unknown>;
      const type = update.$type;
      if (type === "com.atproto.space.defs#repoWrite") {
        const hash = decodeBytes(update.data);
        if (
          !validDid(update.repo) ||
          typeof update.repoRev !== "string" ||
          update.repoRev.length === 0 ||
          update.repoRev.length > 128 ||
          typeof update.spaceRev !== "string" ||
          update.spaceRev.length === 0 ||
          update.spaceRev.length > 128 ||
          (update.prevSpaceRev !== undefined &&
            (typeof update.prevSpaceRev !== "string" ||
              update.prevSpaceRev.length === 0 ||
              update.prevSpaceRev.length > 128)) ||
          !hash ||
          hash.byteLength !== 32
        ) {
          return json({ error: "InvalidRequest" }, 400);
        }
        const repoDid = update.repo;
        const revision = update.repoRev;
        const spaceRev = update.spaceRev;
        const prevSpaceRev = update.prevSpaceRev;
        if (watch.status === "active") {
          await enqueue(
            env,
            ctx,
            {
              kind: "repo",
              space: parsed.uri,
              repo: repoDid,
              rev: revision,
              hash: encodeBytes(hash),
              spaceRev,
              prevSpaceRev,
            },
            async () => {
              const result = await engine.syncRepo(parsed.uri, repoDid, {
                rev: revision,
                hash,
                spaceRev,
                prevSpaceRev,
              });
              // A sequencing gap means notifications were missed: catch up
              // from the authority's listing.
              if (result.catchUp) await engine.reconcileSpace(parsed.uri);
            },
          );
        }
        return json({ queued: watch.status === "active" }, 202);
      }

      if (type === "com.atproto.space.defs#repoRemoved") {
        if (
          !validDid(update.repo) ||
          typeof update.spaceRev !== "string" ||
          update.spaceRev.length === 0 ||
          update.spaceRev.length > 128 ||
          (update.prevSpaceRev !== undefined &&
            (typeof update.prevSpaceRev !== "string" ||
              update.prevSpaceRev.length === 0 ||
              update.prevSpaceRev.length > 128))
        ) {
          return json({ error: "InvalidRequest" }, 400);
        }
        const repoDid = update.repo;
        const spaceRev = update.spaceRev;
        const prevSpaceRev = update.prevSpaceRev;
        if (watch.status === "active") {
          await enqueue(
            env,
            ctx,
            {
              kind: "repoRemoved",
              space: parsed.uri,
              repo: repoDid,
              spaceRev,
              prevSpaceRev,
            },
            async () => {
              const result = await engine.handleRepoRemoved(
                parsed.uri,
                repoDid,
                { spaceRev, prevSpaceRev },
              );
              if (result.catchUp) await engine.reconcileSpace(parsed.uri);
            },
          );
        }
        return json({ queued: watch.status === "active" }, 202);
      }

      if (type === "com.atproto.space.notifySpaceUpdate#spaceDeleted") {
        // Never drop data on the notice alone; confirm via authorizeSpaceSync.
        await enqueue(
          env,
          ctx,
          { kind: "confirmDeletion", space: parsed.uri },
          async () => {
            await engine.confirmSpaceDeletion(parsed.uri);
          },
        );
        return json({}, 200);
      }

      if (type === "com.atproto.space.notifySpaceUpdate#registrationExpired") {
        if (
          typeof update.spaceRev !== "string" ||
          update.spaceRev.length === 0 ||
          update.spaceRev.length > 128
        ) {
          return json({ error: "InvalidRequest" }, 400);
        }
        // Reject with a non-retryable 400 to unregister if paused with no
        // background renewal hook or if notifications were turned off.
        if (
          registrationModeFor(env) !== "enabled" ||
          (watch.status !== "active" && !options.renewCredential)
        ) {
          return json({ error: "RegistrationStopped" }, 400);
        }
        const spaceRev = update.spaceRev;
        await enqueue(
          env,
          ctx,
          { kind: "reauthorize", space: parsed.uri, spaceRev },
          async () => {
            await engine.reauthorizeSpace(parsed.uri, { spaceRev });
          },
        );
        return json({}, 200);
      }

      return json({ error: "InvalidRequest" }, 400);
    }

    if (
      managingAppEnabled &&
      method === "com.atproto.managedspace.checkAccess" &&
      request.method === "GET"
    ) {
      const verified = await authorizeRequest(request, method);
      if (verified.response) return verified.response;
      const parsed = parseSpaceUri(url.searchParams.get("space"));
      const repoParam = url.searchParams.get("repo");
      const repo = repoParam === null ? undefined : repoParam;
      const clientId = url.searchParams.get("clientId") ?? undefined;
      if (repo !== undefined && !validDid(repo))
        return json({ error: "InvalidRequest" }, 400);
      if (verified.did !== parsed.authorityDid)
        return json({ error: "InvalidIssuer" }, 403);
      if (repo === parsed.authorityDid) {
        return json({ read: true, write: true });
      }
      const watch = await getSpaceWatch(db, parsed.uri);
      const check = async (action: "read" | "write"): Promise<boolean> => {
        if (repo === undefined && action === "write") return false;
        if (watch?.status === "active") {
          return accessAllowed(env, db, watch, {
            userDid: repo,
            spaceUri: parsed.uri,
            action,
            method,
            clientId,
          });
        }
        if (options.authorization) {
          // A custom policy may authorize before the first watch, or for a
          // verified recreation while the old generation remains hidden.
          return Boolean(
            await options.authorization.authorize(
              {
                userDid: repo,
                spaceUri: parsed.uri,
                action,
                method,
                clientId,
              },
              { env, db },
            ),
          );
        }
        return false;
      };
      const [read, write] = await Promise.all([check("read"), check("write")]);
      return json({ read, write });
    }

    return json({ error: "MethodNotFound" }, 404);
  };

  return {
    integrated,
    fetch(request, env, ctx) {
      return handle(request, env, ctx).catch((error) =>
        errorResponse(error, logger),
      );
    },
    async scheduled(_controller, env, ctx) {
      const { init, engine } = runtime(env);
      await init;
      ctx.waitUntil(
        engine.reconcileDue({
          deadline: Date.now() + 25_000,
          limit: options.scheduledReconcileLimit ?? 5,
          publicOnly: scheduledReconcileMode === "public-only",
        }),
      );
    },
    async queue(batch, env) {
      const { init, engine } = runtime(env);
      await init;
      for (const message of batch.messages) {
        try {
          const body = message.body;
          if (body.kind === "reconcile") {
            await engine.reconcileSpace(body.space, {
              preferredRepo: body.preferredRepo,
            });
          } else if (body.kind === "repoRemoved") {
            const result = await engine.handleRepoRemoved(
              body.space,
              body.repo,
              {
                spaceRev: body.spaceRev,
                prevSpaceRev: body.prevSpaceRev,
              },
            );
            if (result.catchUp) await engine.reconcileSpace(body.space);
            if (result.outcome === "busy") {
              message.retry({ delaySeconds: 5 });
              continue;
            }
          } else if (body.kind === "confirmDeletion") {
            await engine.confirmSpaceDeletion(body.space);
          } else if (body.kind === "reauthorize") {
            await engine.reauthorizeSpace(body.space, {
              spaceRev: body.spaceRev,
            });
          } else {
            const result = await engine.syncRepo(body.space, body.repo, {
              rev: body.rev,
              hash: body.hash ? decodeBytes(body.hash) : undefined,
              spaceRev: body.spaceRev,
              prevSpaceRev: body.prevSpaceRev,
            });
            if (result.catchUp) await engine.reconcileSpace(body.space);
            if (result.outcome === "busy") {
              message.retry({ delaySeconds: 5 });
              continue;
            }
          }
          message.ack();
        } catch (error) {
          logger.error(
            `[spaces] queue job failed: ${describeFailure(error)}`,
          );
          message.retry();
        }
      }
    },
  };
}
