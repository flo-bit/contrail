import { formatServiceOAuthScope } from "@atmo-dev/contrail";
import { formatSpaceRecordUri, formatSpaceUri, parseSpaceUri } from "./uri";
import type { SpacePolicy } from "./policy";
export type { SpacePolicy } from "./policy";

export interface AuthenticatedPdsSession {
  did: string;
  handle(pathname: string, init?: RequestInit): Promise<Response>;
}

export interface SpacePermissionScopeInput {
  type: string;
  authority?: string;
  skey?: string;
  collections: readonly string[];
  actions?: readonly ("read" | "read_self" | "create" | "update" | "delete")[];
  manage?: readonly ("create" | "update" | "delete")[];
}

/** Build the current alpha permission token without requiring consumer apps to
 * install the alpha scope parser alongside @svelte-atproto/oauth. */
export function formatSpacePermissionScope(
  input: SpacePermissionScopeInput,
): string {
  const params = new URLSearchParams();
  params.set("authority", input.authority ?? "*");
  if (input.skey) params.set("skey", input.skey);
  for (const collection of input.collections)
    params.append("collection", collection);
  for (const action of input.actions ?? [
    "read",
    "create",
    "update",
    "delete",
  ]) {
    params.append("action", action);
  }
  for (const manage of input.manage ?? ["create", "update", "delete"]) {
    params.append("manage", manage);
  }
  return `space:${input.type}?${params.toString()}`;
}

export interface SpacesOAuthScopeInput {
  collections: readonly string[];
  spaceType: string;
  skey?: string;
}

/** OAuth scopes for an integrated application. User-facing Contrail calls are
 * authenticated by the application's own session rather than AT service JWTs. */
export function spacesIntegratedOAuthScopes(
  input: SpacesOAuthScopeInput,
): string[] {
  return [
    "atproto",
    formatSpacePermissionScope({
      type: input.spaceType,
      skey: input.skey,
      collections: input.collections,
    }),
  ];
}

/** OAuth scopes for the optional standalone service-auth adapter. */
export function spacesConsumerOAuthScopes(
  input: SpacesOAuthScopeInput & {
    audience: string;
    namespace: string;
  },
): string[] {
  const methods = [
    `${input.namespace}.authorizeSpace`,
    `${input.namespace}.syncSpace`,
    `${input.namespace}.listSpaces`,
    `${input.namespace}.subscribeSpace`,
    ...input.collections.flatMap((collection) => {
      const short = collection.split(".").at(-1)!;
      return [
        `${input.namespace}.${short}.listSpaceRecords`,
        `${input.namespace}.${short}.getSpaceRecord`,
      ];
    }),
  ];
  return [
    ...spacesIntegratedOAuthScopes(input),
    formatServiceOAuthScope(input.audience as never, methods),
  ];
}

async function readJson<T>(response: Response): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const object =
      body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const code =
      typeof object.error === "string"
        ? object.error
        : `HTTP${response.status}`;
    const message = typeof object.message === "string" ? object.message : code;
    throw new PdsRequestError(response.status, code, message);
  }
  return body as T;
}

export class PdsRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message = code,
  ) {
    super(message);
    this.name = "PdsRequestError";
  }
}

export async function pdsQuery<T>(
  session: AuthenticatedPdsSession,
  method: string,
  params: Record<string, string>,
): Promise<T> {
  const query = new URLSearchParams(params);
  const response = await session.handle(`/xrpc/${method}?${query}`, {
    headers: { accept: "application/json" },
  });
  return readJson<T>(response);
}

export async function pdsProcedure<T>(
  session: AuthenticatedPdsSession,
  method: string,
  body: Record<string, unknown>,
): Promise<T> {
  const response = await session.handle(`/xrpc/${method}`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return readJson<T>(response);
}

export function createSpace(
  session: AuthenticatedPdsSession,
  input: { spaceType: string; skey?: string; policy: SpacePolicy },
): Promise<{ space: string }> {
  return pdsProcedure(session, "com.atproto.space.createSpace", { ...input });
}

/** Owner OAuth with read_self is required; a Space credential cannot call this. */
export function getSpace(
  session: AuthenticatedPdsSession,
  space: string,
): Promise<{ space: string; policy: SpacePolicy }> {
  parseSpaceUri(space);
  return pdsQuery(session, "com.atproto.space.getSpace", { space });
}

/** Replaces the complete policy. Changing $type discards the old policy's state,
 * including members. Read with getSpace before changing individual fields. */
export function updateSpacePolicy(
  session: AuthenticatedPdsSession,
  space: string,
  policy: SpacePolicy,
): Promise<Record<string, never>> {
  parseSpaceUri(space);
  return pdsProcedure(session, "com.atproto.space.updateSpace", {
    space,
    policy,
  });
}

export function deleteSpace(
  session: AuthenticatedPdsSession,
  space: string,
): Promise<Record<string, never>> {
  parseSpaceUri(space);
  return pdsProcedure(session, "com.atproto.space.deleteSpace", { space });
}

/** Remove an account from a space's writer set (needed for managed spaces when
 * revoking write access; memberspace member changes update the writer set automatically). */
export function removeSpaceWriter(
  session: AuthenticatedPdsSession,
  space: string,
  repo: string,
): Promise<Record<string, never>> {
  parseSpaceUri(space);
  return pdsProcedure(session, "com.atproto.space.removeWriter", {
    space,
    repo,
  });
}

export interface SpaceMember {
  did: string;
  read: boolean;
  write: boolean;
}

export function putSpaceMembers(
  session: AuthenticatedPdsSession,
  space: string,
  members: readonly SpaceMember[],
): Promise<Record<string, never>> {
  parseSpaceUri(space);
  return pdsProcedure(session, "com.atproto.memberspace.putMembers", {
    space,
    members: [...members],
  });
}

export function putSpaceMember(
  session: AuthenticatedPdsSession,
  space: string,
  did: string,
  access: { read: boolean; write: boolean },
): Promise<Record<string, never>> {
  return putSpaceMembers(session, space, [{ did, ...access }]);
}

export function removeSpaceMembers(
  session: AuthenticatedPdsSession,
  space: string,
  dids: readonly string[],
): Promise<Record<string, never>> {
  parseSpaceUri(space);
  return pdsProcedure(session, "com.atproto.memberspace.removeMembers", {
    space,
    dids: [...dids],
  });
}

export function removeSpaceMember(
  session: AuthenticatedPdsSession,
  space: string,
  did: string,
): Promise<Record<string, never>> {
  return removeSpaceMembers(session, space, [did]);
}

export function listSpaceMembers(
  session: AuthenticatedPdsSession,
  input: { space: string; cursor?: string; limit?: number },
): Promise<{
  members: SpaceMember[];
  cursor?: string;
}> {
  parseSpaceUri(input.space);
  return pdsQuery(session, "com.atproto.memberspace.listMembers", {
    space: input.space,
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.limit ? { limit: String(input.limit) } : {}),
  });
}

/** Spaces the account's own PDS lists for it: those it is the authority for
 * or has written in. It misses Spaces the account was added to and has not
 * written in yet, and keeps ones it was removed from. */
export function listAccountSpaces(
  session: AuthenticatedPdsSession,
  input: {
    spaceType?: string;
    /** Only Spaces with this authority. */
    authority?: string;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<{
  spaces: Array<{ space: string; repoRev?: string; spaceRev?: string }>;
  cursor?: string;
}> {
  return pdsQuery(session, "com.atproto.space.listSpaces", {
    ...(input.spaceType ? { spaceType: input.spaceType } : {}),
    ...(input.authority ? { spaceDid: input.authority } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.limit ? { limit: String(input.limit) } : {}),
  });
}

export function createSpaceRecord(
  session: AuthenticatedPdsSession,
  input: {
    space: string;
    collection: string;
    record: Record<string, unknown>;
    rkey?: string;
    validate?: boolean;
  },
): Promise<{ uri: string; cid: string }> {
  parseSpaceUri(input.space);
  return pdsProcedure(session, "com.atproto.space.createRecord", {
    space: input.space,
    repo: session.did,
    collection: input.collection,
    ...(input.rkey ? { rkey: input.rkey } : {}),
    ...(input.validate !== undefined ? { validate: input.validate } : {}),
    record: input.record,
  });
}

export function putSpaceRecord(
  session: AuthenticatedPdsSession,
  input: {
    space: string;
    collection: string;
    rkey: string;
    record: Record<string, unknown>;
    validate?: boolean;
  },
): Promise<{ uri: string; cid: string }> {
  parseSpaceUri(input.space);
  return pdsProcedure(session, "com.atproto.space.putRecord", {
    space: input.space,
    repo: session.did,
    collection: input.collection,
    rkey: input.rkey,
    ...(input.validate !== undefined ? { validate: input.validate } : {}),
    record: input.record,
  });
}

export function deleteSpaceRecord(
  session: AuthenticatedPdsSession,
  input: { space: string; collection: string; rkey: string },
): Promise<Record<string, never>> {
  parseSpaceUri(input.space);
  return pdsProcedure(session, "com.atproto.space.deleteRecord", {
    space: input.space,
    repo: session.did,
    collection: input.collection,
    rkey: input.rkey,
  });
}

export async function getDelegationToken(
  session: AuthenticatedPdsSession,
  space: string,
): Promise<string> {
  parseSpaceUri(space);
  const result = await pdsQuery<{ token: string }>(
    session,
    "com.atproto.space.getDelegationToken",
    { space },
  );
  if (!result.token) throw new Error("PDS returned no delegation token");
  return result.token;
}

export async function getServiceAuthToken(
  session: AuthenticatedPdsSession,
  input: { audience: string; method: string },
): Promise<string> {
  const result = await pdsQuery<{ token: string }>(
    session,
    "com.atproto.server.getServiceAuth",
    { aud: input.audience, lxm: input.method },
  );
  if (!result.token) throw new Error("PDS returned no service-auth token");
  return result.token;
}

const runtimeFetch: typeof globalThis.fetch = (input, init) =>
  globalThis.fetch(input, init);

export interface SpacesProviderClientOptions {
  endpoint: string;
  audience: string;
  namespace: string;
  session: AuthenticatedPdsSession;
  fetch?: typeof globalThis.fetch;
}

export class SpacesProviderClient {
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(readonly options: SpacesProviderClientOptions) {
    this.fetchImpl = options.fetch ?? runtimeFetch;
  }

  private async call<T>(
    method: string,
    init: RequestInit & { params?: URLSearchParams },
  ): Promise<T> {
    const token = await getServiceAuthToken(this.options.session, {
      audience: this.options.audience,
      method,
    });
    const url = new URL(`/xrpc/${method}`, this.options.endpoint);
    if (init.params) url.search = init.params.toString();
    const headers = new Headers(init.headers);
    headers.set("accept", "application/json");
    headers.set("authorization", `Bearer ${token}`);
    const response = await this.fetchImpl(url, { ...init, headers });
    return readJson<T>(response);
  }

  async authorizeSpace(
    space: string,
    options: { rediscover?: boolean } = {},
  ): Promise<{ space: string; generation: number; accessExpiresAt: string }> {
    const delegation = await getDelegationToken(this.options.session, space);
    return this.call(`${this.options.namespace}.authorizeSpace`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space,
        delegation,
        rediscover: options.rediscover,
      }),
    });
  }

  syncSpace(space: string, repo?: string): Promise<{ queued: boolean }> {
    return this.call(`${this.options.namespace}.syncSpace`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ space, repo }),
    });
  }

  subscribeSpace(space: string): Promise<{ url: string; expiresAt: string }> {
    return this.call(`${this.options.namespace}.subscribeSpace`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ space }),
    });
  }

  listSpaces(options: { cursor?: string; limit?: number } = {}): Promise<{
    spaces: Array<{ uri: string; authorityDid: string; type: string }>;
    cursor?: string;
    truncated: boolean;
  }> {
    const params = new URLSearchParams();
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.limit) params.set("limit", String(options.limit));
    return this.call(`${this.options.namespace}.listSpaces`, {
      method: "GET",
      params,
    });
  }

  listSpaceRecords<T = Record<string, unknown>>(input: {
    space: string;
    collection: string;
    limit?: number;
    cursor?: string;
    search?: string;
    did?: string;
    filters?: Record<string, string>;
  }): Promise<{
    records: T[];
    cursor?: string;
    references: Record<string, Record<string, unknown>>;
  }> {
    const short = input.collection.split(".").at(-1)!;
    const params = new URLSearchParams({ space: input.space });
    if (input.limit) params.set("limit", String(input.limit));
    if (input.cursor) params.set("cursor", input.cursor);
    if (input.search) params.set("search", input.search);
    if (input.did) params.set("did", input.did);
    for (const [key, value] of Object.entries(input.filters ?? {})) {
      params.set(key, value);
    }
    return this.call(`${this.options.namespace}.${short}.listSpaceRecords`, {
      method: "GET",
      params,
    });
  }

  getSpaceRecord<T = Record<string, unknown>>(input: {
    space: string;
    collection: string;
    uri: string;
  }): Promise<{
    record: T;
    references: Record<string, Record<string, unknown>>;
  }> {
    const short = input.collection.split(".").at(-1)!;
    const params = new URLSearchParams({ space: input.space, uri: input.uri });
    return this.call(`${this.options.namespace}.${short}.getSpaceRecord`, {
      method: "GET",
      params,
    });
  }
}

export { formatSpaceRecordUri, formatSpaceUri };
