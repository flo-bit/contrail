import type {} from "@atcute/atproto";
import {
  Client,
  simpleFetchHandler,
  type FetchHandler,
} from "@atcute/client";
import {
  isDid,
  type AtprotoAudience,
  type AtprotoDid,
  type Did,
  type Nsid,
} from "@atcute/lexicons/syntax";
import {
  isPublicServiceManifest,
  normalizePublicServiceEndpoint,
  type PublicServiceAuthContract,
} from "./public-service.js";
import {
  compareCanonical,
  formatServiceOAuthScope,
  parseServiceAudience,
  parseServiceOAuthScope,
  type ServiceOAuthScope,
} from "./service-auth-contract.js";

const DISCOVERY_TIMEOUT_MS = 15_000;
const TOKEN_EXPIRY_SKEW_MS = 5_000;

interface CachedToken {
  value: string;
  expiresAt: number;
}

class PublicServiceContractError extends Error {}

/** How long a prepared graph selection is not asked about again. The service
 * treats a graph as fresh for ten minutes; this only saves the round trip. */
const GRAPH_PREPARED_MS = 60_000;

export interface PublicServiceClientOptions {
  /** Canonical public Contrail HTTPS origin. */
  endpoint: string;
  /** Existing authenticated AT Protocol client used to mint service tokens.
   *  Omit when the consumer only needs anonymous methods. */
  authenticatedClient?: Client;
  /** Base receiving-service DID from the verified provider contract. Null and
   *  an omitted value both mean the provider serves no protected methods. */
  serviceDid?: AtprotoDid | null;
  /** Exact fragmented OAuth and JWT audience from the provider contract. */
  serviceAudience?: AtprotoAudience | null;
  /** Exact least-privilege OAuth permission from the provider contract. */
  scope?: ServiceOAuthScope | null;
  /** XRPC methods granted by the exact OAuth permission. */
  protectedMethods?: readonly Nsid[] | null;
  /** Exact XRPC methods served by this provider. Supplying the verified list
   *  lets authenticated clients route all other methods to the user's PDS. */
  serviceMethods?: readonly Nsid[];
  /** Record collections whose successful PDS writes should notify Contrail. */
  collections?: readonly Nsid[];
  /** Protected notification procedure advertised by the provider. */
  notifyMethod?: Nsid;
  /** Pipeline query methods that take `networkOf`. The generated
   *  `listRecords` methods are known; a custom one must be named here for
   *  its `networkOf` reads to prepare the caller's graphs first. */
  graphMethods?: readonly Nsid[];
  /** Browser, test, or instrumented fetch implementation. */
  fetch?: typeof globalThis.fetch;
  /** Permit plain HTTP only on a loopback host for local development. */
  allowInsecureHttp?: boolean;
}

export interface PublicServiceNotificationErrorContext {
  method: Nsid;
  uris: readonly string[];
}

export interface PublicServiceAuthenticatedOptions {
  onNotificationError?: (
    error: unknown,
    context: PublicServiceNotificationErrorContext,
  ) => void;
}

export type PublicServiceClient = Client & {
  /** Canonical public Contrail origin. */
  readonly endpoint: string;
  /** OAuth permission required by protected methods, or null when unconfigured. */
  readonly scope: ServiceOAuthScope | null;
  /** Record collections whose successful writes trigger notification. */
  readonly collections: readonly Nsid[];
  /** Combine this provider with an authenticated PDS client. Provider methods
   *  route to Contrail; other methods route to the PDS; successful tracked
   *  record writes notify Contrail before returning their original response. */
  authenticated(
    authenticatedClient: Client,
    options?: PublicServiceAuthenticatedOptions,
  ): PublicServiceClient;
};

export function publicServiceOAuthScope(
  audience: AtprotoAudience,
  protectedMethods: readonly Nsid[],
): ServiceOAuthScope {
  return formatServiceOAuthScope(audience, protectedMethods);
}

interface ConfiguredServiceAuth {
  serviceDid: AtprotoDid;
  audience: AtprotoAudience;
  scope: ServiceOAuthScope;
  protectedMethods: Nsid[];
}

function sameMethods(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((method, index) => method === right[index])
  );
}

function configuredServiceAuth(
  options: PublicServiceClientOptions,
): ConfiguredServiceAuth | null {
  // A provider without protected methods is generated as absent keys, but the
  // untyped `lex.config.js` block spells the same thing as nulls and an empty
  // method list. Both mean anonymous-only, never a half-configured contract.
  const absent = (value: unknown) =>
    value === undefined ||
    value === null ||
    (Array.isArray(value) && value.length === 0);
  const supplied = [
    options.serviceDid,
    options.serviceAudience,
    options.scope,
    options.protectedMethods,
  ];
  if (supplied.every(absent)) return null;
  if (supplied.some(absent)) {
    throw new Error(
      "Contrail service auth configuration is incomplete; update the client service-auth configuration and reauthorize",
    );
  }

  try {
    const audience = parseServiceAudience(options.serviceAudience);
    const parsedScope = parseServiceOAuthScope(options.scope);
    const canonicalScope = formatServiceOAuthScope(
      audience.audience,
      options.protectedMethods!,
    );
    if (options.serviceDid !== audience.serviceDid) {
      throw new Error(
        `service DID ${options.serviceDid} does not match audience ${audience.audience}`,
      );
    }
    if (parsedScope.audience !== audience.audience) {
      throw new Error("OAuth scope targets a different service audience");
    }
    if (parsedScope.canonicalScope !== canonicalScope) {
      throw new Error("OAuth scope does not grant the exact protected methods");
    }
    return {
      serviceDid: audience.serviceDid,
      audience: audience.audience,
      scope: canonicalScope,
      protectedMethods: parsedScope.methods,
    };
  } catch (error) {
    throw new Error(
      `Contrail service auth configuration is invalid; update the client service-auth configuration and reauthorize: ${(error as Error).message}`,
    );
  }
}

function xrpcMethod(pathname: string): Nsid | null {
  const path = pathname.startsWith("http")
    ? new URL(pathname).pathname
    : new URL(pathname, "https://contrail.invalid").pathname;
  const prefix = "/xrpc/";
  if (!path.startsWith(prefix)) return null;
  try {
    const method = decodeURIComponent(path.slice(prefix.length));
    return method.includes("/") ? null : (method as Nsid);
  } catch {
    return null;
  }
}

function tokenExpiration(token: string): number {
  try {
    const part = token.split(".")[1];
    if (!part) return Date.now() + 30_000;
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(padded), (character) =>
      character.charCodeAt(0),
    );
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" && Number.isSafeInteger(payload.exp)
      ? payload.exp * 1_000
      : Date.now() + 30_000;
  } catch {
    return Date.now() + 30_000;
  }
}

function withBearer(init: RequestInit, token: string): RequestInit {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return { ...init, headers };
}

/** Fetch handler that keeps anonymous reads direct while automatically
 * discovering service auth and minting, caching, and attaching method-bound AT
 * Protocol service tokens after a protected route challenges the first request. */
export function publicServiceFetchHandler(
  options: PublicServiceClientOptions,
): FetchHandler {
  const endpoint = normalizePublicServiceEndpoint(options.endpoint, options);
  const configuredAuth = configuredServiceAuth(options);
  const fetcher = options.fetch ?? fetch;
  const base = simpleFetchHandler({ service: endpoint, fetch: fetcher });
  const tokens = new Map<string, CachedToken>();
  const pendingTokens = new Map<string, Promise<string>>();
  let serviceAuthPromise: Promise<PublicServiceAuthContract | null> | null = null;

  const discoverServiceAuth = () => {
    if (serviceAuthPromise) return serviceAuthPromise;
    const pending = (async () => {
      const response = await fetcher(`${endpoint}/.well-known/contrail`, {
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Contrail discovery failed: ${response.status}`);
      }
      if (response.url && new URL(response.url).origin !== endpoint) {
        throw new PublicServiceContractError(
          "Contrail discovery redirected to a different origin",
        );
      }
      const value: unknown = await response.json();
      if (!isPublicServiceManifest(value)) {
        throw new PublicServiceContractError(
          "response is not a supported Contrail service manifest",
        );
      }
      if (normalizePublicServiceEndpoint(value.endpoint, options) !== endpoint) {
        throw new PublicServiceContractError(
          "Contrail manifest endpoint mismatch",
        );
      }
      const serviceAuth = value.serviceAuth ?? null;
      if (!serviceAuth) {
        if (configuredAuth) {
          throw new PublicServiceContractError(
            `Contrail service DID mismatch: expected ${configuredAuth.serviceDid}, received none`,
          );
        }
        return null;
      }
      if (!configuredAuth) {
        throw new PublicServiceContractError(
          "Contrail protected methods are not configured; update the client service-auth configuration and reauthorize",
        );
      }
      if (serviceAuth.serviceDid !== configuredAuth.serviceDid) {
        throw new PublicServiceContractError(
          `Contrail service DID mismatch: expected ${configuredAuth.serviceDid}, received ${serviceAuth.serviceDid}`,
        );
      }
      if (serviceAuth.audience !== configuredAuth.audience) {
        throw new PublicServiceContractError(
          `Contrail service audience mismatch: expected ${configuredAuth.audience}, received ${serviceAuth.audience}`,
        );
      }
      if (serviceAuth.scope !== configuredAuth.scope) {
        throw new PublicServiceContractError(
          `Contrail OAuth scope mismatch: expected ${configuredAuth.scope}, received ${serviceAuth.scope}`,
        );
      }
      const discoveredMethods = serviceAuth.methods
        .map((method) => method.id)
        .sort(compareCanonical);
      if (!sameMethods(discoveredMethods, configuredAuth.protectedMethods)) {
        throw new PublicServiceContractError(
          "Contrail protected-method mismatch; update the client service-auth configuration and reauthorize",
        );
      }
      return serviceAuth;
    })();
    const cached = pending.catch((error: unknown) => {
      if (
        !(error instanceof PublicServiceContractError) &&
        serviceAuthPromise === cached
      ) {
        serviceAuthPromise = null;
      }
      throw error;
    });
    serviceAuthPromise = cached;
    return cached;
  };

  const protectedMethod = async (method: string) => {
    const auth = await discoverServiceAuth();
    return auth?.methods.some((candidate) => candidate.id === method)
      ? auth
      : null;
  };

  const tokenFor = async (
    method: Nsid,
    auth: PublicServiceAuthContract,
    force = false,
  ): Promise<string> => {
    if (!options.authenticatedClient) {
      throw new Error(
        `Contrail method ${method} requires an authenticated AT Protocol client`,
      );
    }
    const cached = tokens.get(method);
    if (!force && cached && cached.expiresAt > Date.now() + TOKEN_EXPIRY_SKEW_MS) {
      return cached.value;
    }
    if (!force) {
      const pending = pendingTokens.get(method);
      if (pending) return pending;
    }

    const pending = (async () => {
      const response = await options.authenticatedClient!.get(
        "com.atproto.server.getServiceAuth",
        {
          params: {
            aud: auth.audience,
            lxm: method,
          },
        },
      );
      if (!response.ok) {
        throw new Error(
          `Could not mint service token for ${method}: ${response.status}`,
        );
      }
      const token = response.data.token;
      tokens.set(method, { value: token, expiresAt: tokenExpiration(token) });
      return token;
    })();
    pendingTokens.set(method, pending);
    try {
      return await pending;
    } finally {
      if (pendingTokens.get(method) === pending) pendingTokens.delete(method);
    }
  };

  // Graph preparation. A `networkOf` read is public and is sent without a
  // token. Before it, a signed-in client asks the service, through the
  // protected `syncGraph` procedure and a token bound to that procedure, to
  // make its own graphs usable. The service decides whether the read is the
  // caller's own network; this client does not need to know its own DID.
  const syncMethod = configuredAuth?.protectedMethods.find((candidate) => candidate.endsWith(".syncGraph"));
  const graphNamespace = syncMethod?.slice(0, -"syncGraph".length);
  const graphMethods = new Set<string>(options.graphMethods ?? []);
  /** Selections prepared recently, and actors the service said are not us. */
  const prepared = new Map<string, number>();
  const preparing = new Map<string, Promise<Response | null>>();
  const notSelf = new Set<string>();
  const bounded = (collection: { size: number; clear(): void }) => {
    if (collection.size >= 200) collection.clear();
  };

  /** The read's graph selection, when this is a read that takes one. */
  const graphSelection = (method: Nsid, pathname: string, init: RequestInit) => {
    if (!syncMethod || !graphNamespace) return null;
    if ((init.method ?? "GET").toUpperCase() !== "GET") return null;
    // Only the generated list method of this namespace, or a method the
    // application listed. Never any path that merely shares the prefix.
    const lists = method.startsWith(graphNamespace) && method.endsWith(".listRecords");
    if (!lists && !graphMethods.has(method)) return null;
    const params = new URL(pathname, "https://contrail.invalid").searchParams;
    const actors = params.getAll("networkOf");
    if (actors.length !== 1 || !isDid(actors[0]!)) return null;
    return { actor: actors[0]!, graphs: [...new Set(params.getAll("graph"))].sort() };
  };

  /** Ask the service to prepare one selection. Resolves to a response only
   * when the read cannot be answered (a first sync failed); otherwise null. */
  const prepareGraphs = async (
    selection: { actor: string; graphs: string[] },
    signal: AbortSignal | null | undefined,
  ): Promise<Response | null> => {
    let auth: PublicServiceAuthContract | null;
    try {
      auth = await protectedMethod(syncMethod!);
      if (!auth) return null;
    } catch (error) {
      if (error instanceof PublicServiceContractError) throw error;
      return null;
    }
    const send = async (force: boolean) =>
      base(`/xrpc/${syncMethod}`, {
        method: "post",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${await tokenFor(syncMethod!, auth!, force)}`,
        },
        body: JSON.stringify({
          actor: selection.actor,
          read: true,
          ...(selection.graphs.length ? { graphs: selection.graphs } : {}),
        }),
        signal,
      });
    let response: Response;
    try {
      response = await send(false);
      if (response.status === 401) {
        await response.body?.cancel();
        tokens.delete(syncMethod!);
        response = await send(true);
      }
    } catch {
      // No token (permission not granted, PDS unreachable) or no answer: the
      // read is still public and uses what the service has stored.
      return null;
    }
    if (response.status === 403) {
      // Someone else's network. Remember, so it costs one request, once.
      bounded(notSelf);
      notSelf.add(selection.actor);
    }
    // Only a failed first sync blocks the read; keep its body for every waiter.
    const failure = response.status === 503 ? await response.text() : null;
    if (failure === null) await response.body?.cancel();
    return failure === null
      ? null
      : new Response(failure, { status: 503, headers: { "content-type": "application/json" } });
  };

  return async (pathname, init) => {
    const method = xrpcMethod(pathname);
    if (!method) return base(pathname, init);
    if (!options.authenticatedClient) return base(pathname, init);

    const selection = graphSelection(method, pathname, init);
    if (selection && !notSelf.has(selection.actor)) {
      const key = `${selection.actor}\0${selection.graphs.join("\0")}`;
      if ((prepared.get(key) ?? 0) <= Date.now()) {
        let pending = preparing.get(key);
        if (!pending) {
          pending = prepareGraphs(selection, init.signal).finally(() => preparing.delete(key));
          preparing.set(key, pending);
        }
        const failure = await pending;
        // The service could not fetch a graph it has never had: say so
        // instead of sending a read that cannot be answered.
        if (failure) return failure.clone();
        bounded(prepared);
        prepared.set(key, Date.now() + GRAPH_PREPARED_MS);
      }
      return base(pathname, init);
    }

    // Once discovery has been loaded, avoid the initial challenge on subsequent
    // protected calls.
    if (serviceAuthPromise) {
      const auth = await protectedMethod(method);
      if (auth) {
        const token = await tokenFor(method, auth);
        const response = await base(pathname, withBearer(init, token));
        if (response.status !== 401) return response;
        await response.body?.cancel();
        tokens.delete(method);
        const refreshed = await tokenFor(method, auth, true);
        return base(pathname, withBearer(init, refreshed));
      }
    }

    const response = await base(pathname, init);
    if (response.status !== 401) return response;
    const auth = await protectedMethod(method);
    if (!auth) return response;
    await response.body?.cancel();
    const token = await tokenFor(method, auth);
    return base(pathname, withBearer(init, token));
  };
}

interface UntypedRequestOptions {
  input?: unknown;
  [key: string]: unknown;
}

interface UntypedClientResponse {
  ok: boolean;
  status: number;
  headers: Headers;
  data: unknown;
}

type UntypedMethod = (
  name: string,
  options?: UntypedRequestOptions,
) => Promise<UntypedClientResponse>;
type UntypedCall = (
  schema: unknown,
  options?: UntypedRequestOptions,
) => Promise<UntypedClientResponse>;

const NOTIFIED_WRITE_METHODS = new Set([
  "com.atproto.repo.createRecord",
  "com.atproto.repo.putRecord",
  "com.atproto.repo.deleteRecord",
]);

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function writtenRecordUri(
  method: string,
  request: UntypedRequestOptions | undefined,
  response: UntypedClientResponse,
  collections: ReadonlySet<string>,
  resolveHandle: (handle: string) => Promise<Did>,
): Promise<string | null> {
  if (!response.ok || !NOTIFIED_WRITE_METHODS.has(method)) return null;
  const input = objectValue(request?.input);
  const collection = input?.collection;
  if (typeof collection !== "string" || !collections.has(collection)) {
    return null;
  }

  if (
    method === "com.atproto.repo.createRecord" ||
    method === "com.atproto.repo.putRecord"
  ) {
    const uri = objectValue(response.data)?.uri;
    return typeof uri === "string" ? uri : null;
  }

  const repo = input?.repo;
  const rkey = input?.rkey;
  if (typeof repo !== "string" || typeof rkey !== "string") return null;
  const did = isDid(repo) ? repo : await resolveHandle(repo);
  return `at://${did}/${collection}/${rkey}`;
}

function schemaNsid(schema: unknown): string | null {
  const namespace = objectValue(schema);
  const value = objectValue(namespace?.mainSchema) ?? namespace;
  return typeof value?.nsid === "string" ? value.nsid : null;
}

function createClient(
  options: PublicServiceClientOptions,
  authenticatedOptions: PublicServiceAuthenticatedOptions = {},
): PublicServiceClient {
  const endpoint = normalizePublicServiceEndpoint(options.endpoint, options);
  const serviceAuth = configuredServiceAuth(options);
  const authenticatedClients = new WeakMap<Client, PublicServiceClient>();
  const client = new Client({
    handler: publicServiceFetchHandler({ ...options, endpoint }),
  }) as PublicServiceClient;
  const scope = serviceAuth?.scope ?? null;
  const collections = Object.freeze([...(options.collections ?? [])]);

  Object.defineProperties(client, {
    endpoint: { value: endpoint, enumerable: true },
    scope: { value: scope, enumerable: true },
    collections: { value: collections, enumerable: true },
    authenticated: {
      enumerable: true,
      value(
        authenticatedClient: Client,
        childOptions: PublicServiceAuthenticatedOptions = {},
      ) {
        if (
          options.authenticatedClient === authenticatedClient &&
          !childOptions.onNotificationError
        ) {
          return client;
        }
        if (!childOptions.onNotificationError) {
          const existing = authenticatedClients.get(authenticatedClient);
          if (existing) return existing;
        }
        const created = createClient(
          { ...options, endpoint, authenticatedClient },
          childOptions,
        );
        if (!childOptions.onNotificationError) {
          authenticatedClients.set(authenticatedClient, created);
        }
        return created;
      },
    },
  });

  if (options.authenticatedClient && options.serviceMethods) {
    const serviceMethods = new Set<string>(options.serviceMethods);
    const trackedCollections = new Set<string>(collections);
    const serviceGet = client.get.bind(client) as unknown as UntypedMethod;
    const servicePost = client.post.bind(client) as unknown as UntypedMethod;
    const serviceCall = client.call.bind(client) as unknown as UntypedCall;
    const pdsGet = options.authenticatedClient.get.bind(
      options.authenticatedClient,
    ) as unknown as UntypedMethod;
    const pdsPost = options.authenticatedClient.post.bind(
      options.authenticatedClient,
    ) as unknown as UntypedMethod;
    const pdsCall = options.authenticatedClient.call.bind(
      options.authenticatedClient,
    ) as unknown as UntypedCall;

    const reportNotificationError = (
      error: unknown,
      method: string,
      uris: readonly string[],
    ) => {
      try {
        authenticatedOptions.onNotificationError?.(error, {
          method: method as Nsid,
          uris,
        });
      } catch {
        // A reporting callback must never turn a committed PDS write into a
        // failed write response.
      }
    };

    const resolveHandle = async (handle: string): Promise<Did> => {
      const response = await pdsGet("com.atproto.identity.resolveHandle", {
        params: { handle },
      });
      const did = objectValue(response.data)?.did;
      if (!response.ok || typeof did !== "string" || !isDid(did)) {
        throw new Error(`Could not resolve deleted record repo ${handle}`);
      }
      return did;
    };

    const notifyWrite = async (method: string, uri: string) => {
      if (!options.notifyMethod) return;
      try {
        const notified = await servicePost(options.notifyMethod, {
          input: { uris: [uri] },
        });
        if (!notified.ok) {
          throw new Error(
            `Contrail notification failed with status ${notified.status}`,
          );
        }
        const errors = objectValue(notified.data)?.errors;
        if (Array.isArray(errors) && errors.length > 0) {
          throw new Error(
            `Contrail notification reported errors: ${errors.join("; ")}`,
          );
        }
      } catch (error) {
        reportNotificationError(error, method, [uri]);
      }
    };

    Object.defineProperties(client, {
      get: {
        value: ((name: string, request?: UntypedRequestOptions) =>
          serviceMethods.has(name)
            ? serviceGet(name, request)
            : pdsGet(name, request)) as Client["get"],
      },
      post: {
        value: (async (name: string, request?: UntypedRequestOptions) => {
          if (serviceMethods.has(name)) return servicePost(name, request);
          const response = await pdsPost(name, request);
          if (options.notifyMethod) {
            try {
              const uri = await writtenRecordUri(
                name,
                request,
                response,
                trackedCollections,
                resolveHandle,
              );
              if (uri) await notifyWrite(name, uri);
            } catch (error) {
              reportNotificationError(error, name, []);
            }
          }
          return response;
        }) as Client["post"],
      },
      call: {
        value: (async (schema: unknown, request?: UntypedRequestOptions) => {
          const method = schemaNsid(schema);
          if (method && serviceMethods.has(method)) {
            return serviceCall(schema, request);
          }
          const response = await pdsCall(schema, request);
          if (method && options.notifyMethod) {
            try {
              const uri = await writtenRecordUri(
                method,
                request,
                response,
                trackedCollections,
                resolveHandle,
              );
              if (uri) await notifyWrite(method, uri);
            } catch (error) {
              reportNotificationError(error, method, []);
            }
          }
          return response;
        }) as Client["call"],
      },
    });
  }

  return client;
}

/** Create a typed Atcute client for anonymous and service-auth Contrail methods.
 *  Generated Lexicon imports still supply the method-specific TypeScript API. */
export function createPublicServiceClient(
  options: PublicServiceClientOptions & {
    serviceDid: AtprotoDid;
    serviceAudience: AtprotoAudience;
    scope: ServiceOAuthScope;
    protectedMethods: readonly Nsid[];
  },
): PublicServiceClient & { readonly scope: ServiceOAuthScope };
export function createPublicServiceClient(
  options: PublicServiceClientOptions,
): PublicServiceClient;
export function createPublicServiceClient(
  options: PublicServiceClientOptions,
): PublicServiceClient {
  return createClient(options);
}
