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
  SpaceProtocolError,
  type NotifyRegistration,
  type ProtocolOptions,
} from "./protocol";
import {
  deleteAccessLeases,
  ensureSpaceWatch,
  getRepoState,
  getSpaceWatch,
  hasAccessLease,
  listRepoStates,
  loadMemberList,
  saveMemberList,
  hideDeletedSpace,
  initSpacesStorage,
  invalidateAccessLease,
  listConnectedSpaceWatches,
  listInvitedSpaceWatches,
  listRepoFailures,
  loadAccessLease,
  purgeSpaceGeneration,
  rediscoverSpace,
  revBefore,
  saveAccessLease,
  saveCredential,
  spaceNotifyToken,
  updateWatch,
  verifyNotifyToken,
  type SpaceWatch,
} from "./storage";
import {
  resolveSpacesSyncBudget,
  SpacesSyncEngine,
  type CredentialRenewal,
  type NotificationRegistrationMode,
  type SpacesSyncBudgetOptions,
  type SpaceTypeConfig,
} from "./sync";
import { parseSpaceRecordUri, parseSpaceUri, spaceProjectionKey } from "./uri";
import { createSpaceRecordValidation } from "./validation";
import { isAuthorityDecidedPolicy, isSyncedSpacePolicy } from "./policy";

export const AUTHORIZE_SPACE_METHOD = "authorizeSpace";
export const SYNC_SPACE_METHOD = "syncSpace";
export const SUBSCRIBE_SPACE_METHOD = "subscribeSpace";
export const LIST_SPACES_METHOD = "listSpaces";
export const LIST_SPACE_RECORDS_METHOD = "listSpaceRecords";
export const GET_SPACE_RECORD_METHOD = "getSpaceRecord";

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

export interface IntegratedSpacesRuntime {
  authorizeSpace(input: {
    userDid: string;
    space: string;
    delegation: string;
    rediscover?: boolean;
    /** Finish the reconciliation this call starts before returning, so the
     * first read after connecting a Space is not empty. */
    wait?: boolean;
  }): Promise<{ space: string; generation: number; accessExpiresAt: string }>;
  /** The user's current read grant for one Space, from local state only.
   * `grantedAt` is when the authority last confirmed it; an application that
   * wants a shorter window than the lease for some page compares it itself
   * and calls `authorizeSpace` again. */
  getAccess(input: { userDid: string; space: string }): Promise<{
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
    repo?: string;
    /** Run the reconciliation before returning instead of in the background,
     * for reading one's own write straight back. */
    wait?: boolean;
  }): Promise<{ queued: boolean }>;
  /** Sync progress for a Space the user can read. */
  getSpaceState(input: { userDid: string; space: string }): Promise<{
    lastSyncedAt?: string;
    spaceRev?: string;
    writers: string[];
    /** Writers whose host failed; their records may be stale or missing. */
    failedWriters: string[];
    error?: string;
  }>;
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
    userDid: string;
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
  listSpaceRecords<T = Record<string, unknown>>(input: {
    userDid: string;
    space: string;
    collection: string;
    limit?: number;
    cursor?: string;
    search?: string;
    did?: string;
    filters?: Record<string, string>;
    rangeFilters?: Record<string, { min?: string; max?: string }>;
  }): Promise<{
    records: T[];
    cursor?: string;
    references: Record<string, Record<string, unknown>>;
  }>;
  getSpaceRecord<T = Record<string, unknown>>(input: {
    userDid: string;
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
   * user. This avoids minting service-auth JWTs for calls inside one Worker. */
  integrated(env: Env, ctx: ExecutionContext): IntegratedSpacesRuntime;
}

export interface SpacesWorkerOptions<
  Env extends SpacesWorkerEnv = SpacesWorkerEnv,
> {
  projection: ContrailConfig;
  lexicons?: readonly object[];
  spaceTypes: Record<string, SpaceTypeConfig>;
  service: {
    endpoint: string;
    audience: string;
    /** Optional DID resolver for private networks and deterministic tests. */
    resolver?: NonNullable<ContrailConfig["serviceAuth"]>["resolver"];
  };
  /** Expose user-facing query/sync methods through exact AT service auth.
   * Integrated applications should use `handler.integrated(...)` instead. */
  standaloneUserApi?: boolean;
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
   * authority last accepted their delegation (default 15 minutes, and never
   * past the expiry of the credential that exchange returned: 10 minutes
   * from the reference PDS). This bounds how long a member removed by
   * another application can still read. */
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
    input: { space: string; authorityDid: string; viewerDid?: string },
    context: { env: Env },
  ) => Promise<CredentialRenewal | null>;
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
  /** Independent whole-repo incremental and staged-recovery work bounds. */
  syncBudget?: SpacesSyncBudgetOptions;
  maxRepoStarBytes?: number;
  protocol?: ProtocolOptions;
  /** Optional Cloudflare Durable Object fan-out for browser invalidations. */
  subscriptions?: {
    binding?: string;
    ticketTtlMs?: number;
  };
  onInvalidate?: (spaceUri: string, env: Env) => void | Promise<void>;
}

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
 * Durable Object ID. Tickets are issued only by the authenticated Worker XRPC
 * route and consumed once during the browser upgrade. */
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

class SpacesRuntimeError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message = code,
  ) {
    super(message);
    this.name = "SpacesRuntimeError";
  }
}

function errorResponse(error: unknown): Response {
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
            : error.accessDenied || error.code === "CredentialExpired"
              ? 403
              : error.status >= 500
                ? 502
                : 400;
    return json({ error: error.code, message: error.message }, status, {
      "cache-control": "private, no-store",
    });
  }
  const message = error instanceof Error ? error.message : "Internal error";
  console.error("[spaces] request failed", error);
  return json({ error: "InternalServerError", message }, 500, {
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

function buildProviderLexicons(
  config: ContrailConfig,
  subscriptions: boolean,
): object[] {
  const namespace = config.namespace;
  const recordOutput = {
    type: "object",
    required: ["records", "references"],
    properties: {
      records: { type: "array", items: { type: "unknown" } },
      cursor: { type: "string" },
      references: { type: "unknown" },
    },
  };
  return [
    {
      lexicon: 1,
      id: `${namespace}.${AUTHORIZE_SPACE_METHOD}`,
      defs: {
        main: {
          type: "procedure",
          input: {
            encoding: "application/json",
            schema: {
              type: "object",
              required: ["space", "delegation"],
              properties: {
                space: { type: "string", format: "uri" },
                delegation: { type: "string" },
                rediscover: { type: "boolean" },
              },
            },
          },
          output: {
            encoding: "application/json",
            schema: {
              type: "object",
              required: ["space", "generation", "accessExpiresAt"],
              properties: {
                space: { type: "string", format: "uri" },
                generation: { type: "integer", minimum: 0 },
                accessExpiresAt: { type: "string", format: "datetime" },
              },
            },
          },
        },
      },
    },
    {
      lexicon: 1,
      id: `${namespace}.${SYNC_SPACE_METHOD}`,
      defs: {
        main: {
          type: "procedure",
          input: {
            encoding: "application/json",
            schema: {
              type: "object",
              required: ["space"],
              properties: {
                space: { type: "string", format: "uri" },
                repo: { type: "string", format: "did" },
              },
            },
          },
          output: {
            encoding: "application/json",
            schema: {
              type: "object",
              required: ["queued"],
              properties: {
                queued: { type: "boolean" },
              },
            },
          },
        },
      },
    },
    ...(subscriptions
      ? [
          {
            lexicon: 1,
            id: `${namespace}.${SUBSCRIBE_SPACE_METHOD}`,
            defs: {
              main: {
                type: "procedure",
                input: {
                  encoding: "application/json",
                  schema: {
                    type: "object",
                    required: ["space"],
                    properties: {
                      space: { type: "string", format: "uri" },
                    },
                  },
                },
                output: {
                  encoding: "application/json",
                  schema: {
                    type: "object",
                    required: ["url", "expiresAt"],
                    properties: {
                      url: { type: "string", format: "uri" },
                      expiresAt: { type: "string", format: "datetime" },
                    },
                  },
                },
              },
            },
          },
        ]
      : []),
    {
      lexicon: 1,
      id: `${namespace}.${LIST_SPACES_METHOD}`,
      defs: {
        main: {
          type: "query",
          description:
            "Lists active Spaces this provider has connected for the caller; this is not global protocol membership discovery.",
          parameters: {
            type: "params",
            properties: {
              cursor: { type: "string" },
              limit: { type: "integer", minimum: 1, maximum: 200 },
            },
          },
          output: {
            encoding: "application/json",
            schema: {
              type: "object",
              required: ["spaces", "truncated"],
              properties: {
                spaces: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["uri", "authorityDid", "type"],
                    properties: {
                      uri: { type: "string", format: "uri" },
                      authorityDid: { type: "string", format: "did" },
                      type: { type: "string", format: "nsid" },
                    },
                  },
                },
                cursor: { type: "string" },
                truncated: { type: "boolean" },
              },
            },
          },
        },
      },
    },
    ...Object.entries(config.collections).flatMap(([short, collection]) => {
      const parameters: Record<string, unknown> = {
        space: { type: "string", format: "uri" },
        did: { type: "string", format: "did" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        cursor: { type: "string" },
        search: { type: "string" },
      };
      for (const field of Object.keys(collection.queryable ?? {})) {
        parameters[field] = { type: "string" };
        parameters[`${field}Min`] = { type: "string" };
        parameters[`${field}Max`] = { type: "string" };
      }
      return [
        {
          lexicon: 1,
          id: collectionMethod(namespace, short, LIST_SPACE_RECORDS_METHOD),
          defs: {
            main: {
              type: "query",
              parameters: {
                type: "params",
                required: ["space"],
                properties: parameters,
              },
              output: { encoding: "application/json", schema: recordOutput },
            },
          },
        },
        {
          lexicon: 1,
          id: collectionMethod(namespace, short, GET_SPACE_RECORD_METHOD),
          defs: {
            main: {
              type: "query",
              parameters: {
                type: "params",
                required: ["space", "uri"],
                properties: {
                  space: { type: "string", format: "uri" },
                  uri: { type: "string", format: "uri" },
                },
              },
              output: {
                encoding: "application/json",
                schema: {
                  type: "object",
                  required: ["record", "references"],
                  properties: {
                    record: { type: "unknown" },
                    references: { type: "unknown" },
                  },
                },
              },
            },
          },
        },
      ];
    }),
  ];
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
  for (const [spaceType, type] of Object.entries(options.spaceTypes)) {
    if (isAuthorityDecidedPolicy(type.policy)) continue;
    if (!isSyncedSpacePolicy(type.policy)) {
      throw new TypeError(
        `Space type ${spaceType} requires an explicit supported policy`,
      );
    }
    if (
      type.policy.$type === "com.atproto.managedspace.policy" &&
      type.policy.managingApp !== options.service.audience
    ) {
      throw new TypeError(
        `Space type ${spaceType} must be managed by this service`,
      );
    }
    if (
      type.policy.$type === "com.atproto.memberspace.policy" &&
      type.policy.allowedApps !== undefined
    ) {
      throw new TypeError(
        "App-attestation allowlists are not supported by this provider",
      );
    }
  }
  const managingAppEnabled = Object.values(options.spaceTypes).some(
    (type) => type.policy.$type === "com.atproto.managedspace.policy",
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
  const standaloneUserApi = options.standaloneUserApi ?? false;
  const subscriptionBinding =
    options.subscriptions?.binding ?? "SPACE_SUBSCRIPTIONS";
  const subscriptionTicketTtlMs = options.subscriptions?.ticketTtlMs ?? 30_000;
  const providerLexicons = standaloneUserApi
    ? buildProviderLexicons(projection, subscriptionsEnabled)
    : [];
  const exactMethods = [
    ...(standaloneUserApi
      ? [
          `${namespace}.${AUTHORIZE_SPACE_METHOD}`,
          `${namespace}.${SYNC_SPACE_METHOD}`,
          `${namespace}.${LIST_SPACES_METHOD}`,
          ...(subscriptionsEnabled
            ? [`${namespace}.${SUBSCRIBE_SPACE_METHOD}`]
            : []),
          ...Object.keys(projection.collections).flatMap((short) => [
            collectionMethod(namespace, short, LIST_SPACE_RECORDS_METHOD),
            collectionMethod(namespace, short, GET_SPACE_RECORD_METHOD),
          ]),
        ]
      : []),
    ...(managingAppEnabled ? ["com.atproto.managedspace.checkAccess"] : []),
  ];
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
          console.warn(
            `[spaces] subscription broadcast failed (${response.status})`,
          );
        }
      } catch (error) {
        // Projection commits must not roll back or be retried because a live
        // browser invalidation could not be delivered.
        console.warn("[spaces] subscription broadcast failed", error);
      }
    }
    await options.onInvalidate?.(spaceUri, env);
  };

  const runtime = (env: Env) => {
    const db = databaseFrom(env, dbBinding);
    let init = initialized.get(db as object);
    if (!init) {
      init = validation.ready
        .then(() => initSpacesStorage(db, projection))
        .catch((error) => {
          // Do not cache transient storage/setup failures across requests.
          initialized.delete(db as object);
          throw error;
        });
      initialized.set(db as object, init);
    }
    const engine = new SpacesSyncEngine(db, {
      projection,
      spaceTypes: options.spaceTypes,
      serviceAudience: options.service.audience,
      serviceEndpoint: options.service.endpoint,
      credentialEncryptionKey: stringBinding(env, encryptionBinding),
      reconcileIntervalMs: options.reconcileIntervalMs,
      fullReconcileIntervalMs: options.fullReconcileIntervalMs,
      renewCredential: options.renewCredential
        ? ({ spaceUri, authorityDid, viewerDid }) =>
            options.renewCredential!(
              { space: spaceUri, authorityDid, viewerDid },
              { env },
            )
        : undefined,
      notificationRegistration: registrationModeFor(env),
      credentialRenewalWindowMs: options.credentialRenewalWindowMs,
      syncBudget,
      maxRepoStarBytes: options.maxRepoStarBytes,
      protocol: options.protocol,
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

  const accessAllowed = async (
    env: Env,
    db: Database,
    watch: SpaceWatch,
    input: SpaceAuthorizationInput,
  ): Promise<boolean> => {
    if (input.userDid && input.userDid === watch.authorityDid) return true;
    const type = options.spaceTypes[watch.spaceType];
    const policy = type?.policy;
    if (!policy) return false;
    if (policy.$type === "com.atproto.managedspace.policy") {
      return options.authorization!.authorize(input, { env, db });
    }
    if (!input.userDid || input.action === "write") return false; // Read credentials never prove writer eligibility.
    return hasAccessLease(db, {
      userDid: input.userDid,
      spaceUri: input.spaceUri,
      generation: watch.generation,
    });
  };

  const integrated = (
    env: Env,
    ctx: ExecutionContext,
  ): IntegratedSpacesRuntime => {
    const { db, init, engine } = runtime(env);
    const ready = async () => {
      await init;
      return { db, engine };
    };
    const activeWatch = async (
      userDid: string,
      space: string,
      method: string,
    ) => {
      const parsed = parseSpaceUri(space);
      const watch = await getSpaceWatch(db, parsed.uri);
      if (!watch || watch.status !== "active") {
        throw new SpacesRuntimeError(
          "SpaceUnavailable",
          404,
          "Space unavailable",
        );
      }
      if (
        !(await accessAllowed(env, db, watch, {
          userDid,
          spaceUri: parsed.uri,
          action: "read",
          method,
        }))
      )
        throw new SpacesRuntimeError("Forbidden", 403, "Space access denied");
      return { parsed, watch };
    };
    const assertCollectionForSpace = (watch: SpaceWatch, collection: string) => {
      if (!options.spaceTypes[watch.spaceType]?.collections.includes(collection)) {
        throw new TypeError(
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

    return {
      async authorizeSpace(input) {
        await ready();
        if (!validDid(input.userDid)) throw new TypeError("invalid user DID");
        const parsed = parseSpaceUri(input.space);
        if (!options.spaceTypes[parsed.type]) {
          throw new SpacesRuntimeError(
            "UnsupportedSpace",
            400,
            "Unsupported Space",
          );
        }
        if (!input.delegation) throw new TypeError("delegation is required");
        const failure = delegationFailure(input.delegation, {
          userDid: input.userDid,
          spaceUri: parsed.uri,
        });
        if (failure) {
          throw new SpacesRuntimeError(
            failure,
            failure === "DelegationExpired" ? 401 : 403,
            DELEGATION_FAILURE_MESSAGES[failure],
          );
        }
        const existingWatch = await getSpaceWatch(db, parsed.uri);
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
        const existingLease = existingWatch
          ? await loadAccessLease(db, {
              userDid: input.userDid,
              spaceUri: parsed.uri,
              generation: existingWatch.generation,
            })
          : null;
        const authorityPds = await engine.identities.resolvePds(
          parsed.authorityDid,
        );
        const encryptionKey = stringBinding(env, encryptionBinding);
        const targetGeneration = existingWatch ? existingWatch.generation : 1;
        let notify: NotifyRegistration | undefined;
        if (registrationModeFor(env) === "enabled") {
          const token = await spaceNotifyToken({
            spaceUri: parsed.uri,
            generation: targetGeneration,
            encryptionKey,
          });
          notify = { endpoint: options.service.endpoint, token };
        }
        let transport;
        try {
          transport = await authorizeSpaceSync({
            authorityPds,
            delegationToken: input.delegation,
            spaceUri: parsed.uri,
            notify,
            fetch: options.protocol?.fetch,
          });
        } catch (error) {
          if (
            error instanceof SpaceProtocolError &&
            error.deleted &&
            existingWatch
          ) {
            await hideDeletedSpace(db, existingWatch);
            await purgeSpaceGeneration(db, projection, existingWatch);
            await invalidate(parsed.uri, env);
          } else if (
            error instanceof SpaceProtocolError &&
            error.accessDenied &&
            existingWatch &&
            existingLease
          ) {
            // A confirmed refusal supersedes this viewer's old read grant,
            // not other viewers' grants or a newer concurrent authorization.
            await invalidateAccessLease(db, {
              userDid: input.userDid,
              spaceUri: parsed.uri,
              generation: existingWatch.generation,
              evidence: existingLease.evidence,
            });
          }
          throw error;
        }
        const provisionalWatch: SpaceWatch = existingWatch ?? {
          spaceUri: parsed.uri,
          authorityDid: parsed.authorityDid,
          spaceType: parsed.type,
          generation: 1,
          status: "active",
          registrationExpiresAt: null,
          registrationPdsUrl: null,
          nextReconcileAt: Date.now(),
          lastReconciledAt: null,
          lastError: null,
          spaceRev: null,
          consecutiveFailures: 0,
          lastFullReconcileAt: null,
        };
        await engine.validateWatch(provisionalWatch, transport);
        const watch =
          input.rediscover === true
            ? await rediscoverSpace(db, parsed.uri)
            : await ensureSpaceWatch(db, { spaceUri: parsed.uri });
        await saveCredential(db, {
          spaceUri: parsed.uri,
          generation: watch.generation,
          viewerDid: input.userDid,
          credential: await transport.serialize(),
          encryptionKey,
        });
        const leaseExpiry = Math.min(
          transport.expiresAt,
          Date.now() + (options.accessLeaseMs ?? 15 * 60_000),
        );
        await saveAccessLease(db, {
          userDid: input.userDid,
          spaceUri: parsed.uri,
          generation: watch.generation,
          expiresAt: leaseExpiry,
        });
        const alreadyCaughtUp = Boolean(
          existingWatch &&
            existingWatch.status === "active" &&
            existingWatch.lastReconciledAt !== null &&
            existingWatch.spaceRev !== null &&
            transport.spaceRev !== undefined &&
            !revBefore(existingWatch.spaceRev, transport.spaceRev) &&
            (await listRepoFailures(db, watch)).length === 0,
        );
        await updateWatch(db, parsed.uri, {
          status: "active",
          error: null,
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
        if (!alreadyCaughtUp) {
          if (input.wait) await engine.reconcileSpace(parsed.uri);
          else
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
        };
      },

      async syncSpace(input) {
        await ready();
        const method = `${namespace}.${SYNC_SPACE_METHOD}`;
        const { parsed } = await activeWatch(
          input.userDid,
          input.space,
          method,
        );
        if (input.repo !== undefined && !validDid(input.repo)) {
          throw new TypeError("invalid repo DID");
        }
        const preferredRepo = validDid(input.repo) ? input.repo : undefined;
        if (input.wait) {
          await engine.reconcileSpace(parsed.uri, { preferredRepo });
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
        const parsed = parseSpaceUri(input.space);
        const watch = await getSpaceWatch(db, parsed.uri);
        if (!watch || watch.status !== "active") return { read: false };
        const read = await accessAllowed(env, db, watch, {
          userDid: input.userDid,
          spaceUri: parsed.uri,
          action: "read",
          method: `${namespace}.getAccess`,
        });
        const lease = await loadAccessLease(db, {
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
        const parsed = parseSpaceUri(input.space);
        return { deleted: await engine.confirmSpaceDeletion(parsed.uri) };
      },

      async revokeAccess(input) {
        await ready();
        if (!validDid(input.userDid)) throw new TypeError("invalid user DID");
        await deleteAccessLeases(db, {
          userDid: input.userDid,
          spaceUri: parseSpaceUri(input.space).uri,
        });
      },

      async getSpaceState(input) {
        await ready();
        const { watch } = await activeWatch(
          input.userDid,
          input.space,
          `${namespace}.getSpaceState`,
        );
        const [states, failures] = await Promise.all([
          listRepoStates(db, watch),
          listRepoFailures(db, watch),
        ]);
        return {
          ...(watch.lastReconciledAt !== null
            ? { lastSyncedAt: new Date(watch.lastReconciledAt).toISOString() }
            : {}),
          ...(watch.spaceRev ? { spaceRev: watch.spaceRev } : {}),
          writers: states.map((state) => state.repoDid).sort(),
          failedWriters: failures.map((failure) => failure.repoDid).sort(),
          ...(watch.lastError ? { error: watch.lastError } : {}),
        };
      },

      async listSpaceMembers(input) {
        await ready();
        const parsed = parseSpaceUri(input.space);
        const type = options.spaceTypes[parsed.type];
        if (!type) {
          throw new SpacesRuntimeError(
            "UnsupportedSpace",
            400,
            "Unsupported Space",
          );
        }
        if (type.policy.$type !== "com.atproto.memberspace.policy") {
          throw new TypeError("Only a memberspace has a member list");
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
          const query = new URLSearchParams({ space: parsed.uri, limit: "100" });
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
        const record = parseSpaceRecordUri(input.uri);
        const { parsed, watch } = await activeWatch(
          input.userDid,
          input.space,
          `${namespace}.getSpaceBlob`,
        );
        if (record.spaceUri !== parsed.uri)
          throw new TypeError("record is not in this Space");
        assertCollectionForSpace(watch, record.collection);
        const maxBytes = input.maxBytes ?? MAX_BLOB_BYTES;
        if (
          !Number.isSafeInteger(maxBytes) ||
          maxBytes < 1 ||
          maxBytes > MAX_BLOB_BYTES
        ) {
          throw new TypeError("invalid maxBytes");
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
        // The writer may have been removed since the record was read.
        if (!(await getRepoState(db, watch, record.writerDid))) throw missing();
        const bytes = await engine.readBlob(watch, {
          repo: record.writerDid,
          cid: input.cid,
          maxBytes,
        });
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
          throw new TypeError("invalid list options");
        }
        if (input.spaceType !== undefined && !options.spaceTypes[input.spaceType])
          throw new TypeError("unknown Space type");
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
            const managed =
              options.spaceTypes[watch.spaceType]?.policy.$type ===
              "com.atproto.managedspace.policy";
            if (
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
            if (
              options.spaceTypes[watch.spaceType]?.policy.$type !==
              "com.atproto.memberspace.policy"
            )
              continue;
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
              parseSpaceUri(spaceUri);
            } catch {
              continue;
            }
            const watch = await getSpaceWatch(db, spaceUri);
            if (!watch || watch.status !== "active") continue;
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

      async listSpaceRecords<T = Record<string, unknown>>(input: {
        userDid: string;
        space: string;
        collection: string;
        limit?: number;
        cursor?: string;
        search?: string;
        did?: string;
        filters?: Record<string, string>;
        rangeFilters?: Record<string, { min?: string; max?: string }>;
      }) {
        await ready();
        const entry = Object.entries(projection.collections).find(
          ([, candidate]) => candidate.collection === input.collection,
        );
        if (!entry) throw new TypeError("unknown collection");
        const [short] = entry;
        const method = collectionMethod(
          namespace,
          short,
          LIST_SPACE_RECORDS_METHOD,
        );
        const { parsed, watch } = await activeWatch(
          input.userDid,
          input.space,
          method,
        );
        assertCollectionForSpace(watch, input.collection);
        const limit = input.limit ?? 50;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
          throw new TypeError("invalid limit");
        }
        const result = await queryIsolatedRecords(db, projection, {
          scope: {
            kind: "isolated",
            key: spaceProjectionKey(parsed.uri, watch.generation),
          },
          collection: short,
          ...(input.did ? { did: input.did } : {}),
          limit,
          cursor: input.cursor,
          search: input.search,
          filters: input.filters ?? {},
          rangeFilters: input.rangeFilters ?? {},
        });
        return {
          records: result.records.map((row) =>
            parsedRecord(row as unknown as Record<string, unknown>),
          ) as T[],
          ...(result.cursor ? { cursor: result.cursor } : {}),
          references: references(
            result.references as unknown as Record<string, unknown>,
          ),
        };
      },

      async getSpaceRecord<T = Record<string, unknown>>(input: {
        userDid: string;
        space: string;
        collection: string;
        uri: string;
      }) {
        await ready();
        const entry = Object.entries(projection.collections).find(
          ([, candidate]) => candidate.collection === input.collection,
        );
        if (!entry) throw new TypeError("unknown collection");
        const [short] = entry;
        const method = collectionMethod(
          namespace,
          short,
          GET_SPACE_RECORD_METHOD,
        );
        const { parsed, watch } = await activeWatch(
          input.userDid,
          input.space,
          method,
        );
        assertCollectionForSpace(watch, input.collection);
        const result = await queryIsolatedRecords(db, projection, {
          scope: {
            kind: "isolated",
            key: spaceProjectionKey(parsed.uri, watch.generation),
          },
          collection: short,
          uri: input.uri,
          limit: 1,
        });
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
    if (url.pathname === "/lexicons" && request.method === "GET") {
      return json(providerLexicons, 200, {
        "cache-control": "public, max-age=300",
      });
    }
    if (
      url.pathname === "/.well-known/contrail-spaces-alpha" &&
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
        ...(providerLexicons.length
          ? { lexicons: new URL("/lexicons", options.service.endpoint).href }
          : {}),
        spaces: "0.1.0",
      });
    }

    const method = xrpcMethod(url.pathname);
    if (!method) return json({ error: "NotFound" }, 404);
    if (!standaloneUserApi && method.startsWith(`${namespace}.`)) {
      return json({ error: "MethodNotFound" }, 404);
    }
    const { db, init, engine } = runtime(env);
    await init;

    if (
      standaloneUserApi &&
      method === `${namespace}.${AUTHORIZE_SPACE_METHOD}` &&
      request.method === "POST"
    ) {
      const verified = await authorizeRequest(request, method);
      if (verified.response) return verified.response;
      const body = await boundedJsonBody<{
        space?: unknown;
        delegation?: unknown;
        rediscover?: unknown;
      }>(request);
      if (typeof body.delegation !== "string") {
        return privateJson(
          { error: "InvalidRequest", message: "delegation is required" },
          400,
        );
      }
      return privateJson(
        await integrated(env, ctx).authorizeSpace({
          userDid: verified.did!,
          space: String(body.space ?? ""),
          delegation: body.delegation,
          rediscover: body.rediscover === true,
        }),
      );
    }

    if (
      standaloneUserApi &&
      method === `${namespace}.${SYNC_SPACE_METHOD}` &&
      request.method === "POST"
    ) {
      const verified = await authorizeRequest(request, method);
      if (verified.response) return verified.response;
      const body = await boundedJsonBody<{ space?: unknown; repo?: unknown }>(
        request,
      );
      const result = await integrated(env, ctx).syncSpace({
        userDid: verified.did!,
        space: String(body.space ?? ""),
        ...(body.repo === undefined ? {} : { repo: String(body.repo) }),
      });
      return privateJson(result, 202);
    }

    if (
      standaloneUserApi &&
      method === `${namespace}.${LIST_SPACES_METHOD}` &&
      request.method === "GET"
    ) {
      const verified = await authorizeRequest(request, method);
      if (verified.response) return verified.response;
      return privateJson(
        await integrated(env, ctx).listSpaces({
          userDid: verified.did!,
          cursor: url.searchParams.get("cursor") ?? undefined,
          limit: Number(url.searchParams.get("limit") ?? 100),
        }),
      );
    }

    if (
      standaloneUserApi &&
      subscriptionsEnabled &&
      method === `${namespace}.${SUBSCRIBE_SPACE_METHOD}` &&
      request.method === "POST"
    ) {
      const verified = await authorizeRequest(request, method);
      if (verified.response) return verified.response;
      const body = await boundedJsonBody<{ space?: unknown }>(request);
      return privateJson(
        await integrated(env, ctx).subscribeSpace({
          userDid: verified.did!,
          space: String(body.space ?? ""),
        }),
      );
    }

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
          (watch.status === "paused" && !options.renewCredential)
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

    if (standaloneUserApi)
      for (const [short, collection] of Object.entries(
        projection.collections,
      )) {
        const listMethod = collectionMethod(
          namespace,
          short,
          LIST_SPACE_RECORDS_METHOD,
        );
        const getMethod = collectionMethod(
          namespace,
          short,
          GET_SPACE_RECORD_METHOD,
        );
        if (method !== listMethod && method !== getMethod) continue;
        if (request.method !== "GET")
          return json({ error: "MethodNotAllowed" }, 405);
        const verified = await authorizeRequest(request, method);
        if (verified.response) return verified.response;
        const space = url.searchParams.get("space") ?? "";
        if (method === getMethod) {
          const uri = url.searchParams.get("uri");
          if (!uri)
            return privateJson(
              { error: "InvalidRequest", message: "uri is required" },
              400,
            );
          return privateJson(
            await integrated(env, ctx).getSpaceRecord({
              userDid: verified.did!,
              space,
              collection: collection.collection!,
              uri,
            }),
          );
        }
        const filters: Record<string, string> = {};
        const rangeFilters: Record<string, { min?: string; max?: string }> = {};
        for (const field of Object.keys(collection.queryable ?? {})) {
          const exact = url.searchParams.get(field);
          if (exact !== null) filters[field] = exact;
          const min = url.searchParams.get(`${field}Min`) ?? undefined;
          const max = url.searchParams.get(`${field}Max`) ?? undefined;
          if (min !== undefined || max !== undefined)
            rangeFilters[field] = { min, max };
        }
        return privateJson(
          await integrated(env, ctx).listSpaceRecords({
            userDid: verified.did!,
            space,
            collection: collection.collection!,
            limit: Number(url.searchParams.get("limit") ?? 50),
            cursor: url.searchParams.get("cursor") ?? undefined,
            search: url.searchParams.get("search") ?? undefined,
            did: url.searchParams.get("did") ?? undefined,
            filters,
            rangeFilters,
          }),
        );
      }

    return json({ error: "MethodNotFound" }, 404);
  };

  return {
    integrated,
    fetch(request, env, ctx) {
      return handle(request, env, ctx).catch(errorResponse);
    },
    async scheduled(_controller, env, ctx) {
      const { init, engine } = runtime(env);
      await init;
      ctx.waitUntil(
        engine.reconcileDue({ deadline: Date.now() + 25_000, limit: 5 }),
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
          console.error("[spaces] queue job failed", error);
          message.retry();
        }
      }
    },
  };
}
