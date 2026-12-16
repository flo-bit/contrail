import {
  getPdsEndpoint,
  getSigningDidKey,
  isValidDidDoc,
  type DidDocument,
} from "@atproto/common-web";
import { P256Keypair, formatDidKey, parseMultikey } from "@atproto/crypto";
import { isCidForBytes, parseCid } from "@atproto/lex-data";
import { jsonToLex } from "@atproto/lex-json";
import {
  COMMIT_MAC_PROFILE,
  CLOCK_SKEW_SEC,
  createSpaceSigHeaders,
  encapsulate,
  formatMacRequest,
  RECORD_MAC_PROFILE,
  SPACE_CREDENTIAL_MAX_AGE_SEC,
  SPACE_CREDENTIAL_TYP,
  verifyRecord,
  type SpaceCommit,
  type SpaceRecord,
} from "@atproto/space";
import type {
  DidString,
  NsidString,
  RecordKeyString,
  SpaceRefString,
} from "@atproto/syntax";
import { validateExternalUrl } from "@atmo-dev/contrail";
import { formatSpaceRecordUri, parseSpaceUri } from "./uri";

export interface ProtocolOptions {
  plcUrl?: string;
  fetch?: typeof globalThis.fetch;
  additionalAllowedHosts?: string[];
  /** Decide where an account's Space requests go. Called with the PDS its DID
   * document names; return that, another origin to use instead, or null to
   * refuse without a request. For an application that only talks to hosts it
   * has checked (a list of group hosts), or that pins an account to the host
   * it was approved at, so a DID document changed since cannot move its
   * reads. The result is not cached here. */
  hostFor?(
    did: string,
    resolved: string,
  ): string | null | Promise<string | null>;
}
const runtimeFetch: typeof globalThis.fetch = (input, init) =>
  globalThis.fetch(input, init);

/** What a failed request means for the person and the Space.
 *
 * - `refused`: the host said this account or credential may not read the
 *   Space. Only a membership or access code in a 4xx XRPC error body counts.
 * - `reauthorize`: a token, scope or consent problem. The person should sign
 *   in again or grant more; nothing is revoked or paused for it.
 * - `unavailable`: anything else, including a bare 401/403 without a known
 *   XRPC error, an HTML error page, 5xx and network errors. Back off; data
 *   and grants are kept. */
export type SpaceFailureOutcome = "refused" | "reauthorize" | "unavailable";

const REFUSAL_CODES = new Set([
  "SpaceNotFound", // The authority conceals unauthorized spaces.
  "AccountNotAuthorized",
  "UserNotAuthorized",
  "AppNotAuthorized",
  "NotAuthorized",
  "CredentialRevoked",
  // Local answers about the authority's published policy.
  "PolicyNotPublished",
  "PolicyMismatch",
  "PolicyVerificationFailed",
  "PolicyChanged",
]);
const REAUTHORIZE_CODES = new Set([
  "InvalidDelegationToken",
  "InvalidClientAttestation",
  "AuthRequired",
  "AuthenticationRequired",
  // A group host's name for a session whose scope does not cover the Space.
  "ScopeMissing",
  "InsufficientScope",
  "InvalidToken",
  "ExpiredToken",
  "MissingJwt",
  "JwtExpired",
  "BadJwt",
  "BadJwtSignature",
  "BadJwtType",
  // A host's view of a credential it was shown: ours, or one it cannot check.
  "CredentialExpired",
  "InvalidCredential",
  "BadSpaceSignature",
  "BadSpaceAudience",
]);

export class SpaceProtocolError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message = code,
  ) {
    super(message);
    this.name = "SpaceProtocolError";
  }
  get outcome(): SpaceFailureOutcome {
    if (this.status < 400 || this.status >= 500) return "unavailable";
    if (this.deleted || REFUSAL_CODES.has(this.code)) return "refused";
    if (REAUTHORIZE_CODES.has(this.code)) return "reauthorize";
    return "unavailable";
  }
  get clientError(): boolean {
    return this.status >= 400 && this.status < 500;
  }
  get deleted(): boolean {
    return this.clientError && this.code === "SpaceDeleted";
  }
  get notFound(): boolean {
    return (this.clientError && this.code === "SpaceNotFound") || this.status === 404;
  }
  get repoNotFound(): boolean {
    return this.clientError && this.code === "RepoNotFound";
  }
}

/** This service holds no unexpired credential for the Space. Local, and
 * never a host's answer: a host's `CredentialExpired` is a `SpaceProtocolError`. */
export class SpaceCredentialMissingError extends Error {
  readonly code = "CredentialMissing";
  constructor() {
    super("No unexpired Space credential");
    this.name = "SpaceCredentialMissingError";
  }
}

/** What an authenticated answer said was wrong, as opposed to an answer that
 * never arrived. */
export class SpaceVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpaceVerificationError";
  }
}

/** A short description of a failure for logs: its code or class, never its
 * message. Messages can carry DIDs, Space URIs and request URLs, and logs
 * must not say who is in which Space. */
export function describeFailure(error: unknown): string {
  if (error instanceof SpaceProtocolError)
    return `${error.code} (${error.status})`;
  return error instanceof Error ? error.name : "unknown failure";
}

/** How long a fetched DID document counts as fresh: a failure within this
 * window is not worth another lookup. */
const IDENTITY_FRESH_MS = 10_000;
const IDENTITY_TTL_MS = 5 * 60_000;
const IDENTITY_CACHE_SIZE = 1024;

/** An error that says nothing about the host a DID document named. */
function localFailure(error: unknown): boolean {
  return (
    error instanceof SpaceCredentialMissingError ||
    (error instanceof SpaceProtocolError && error.code === "HostNotAllowed") ||
    (error instanceof DOMException &&
      (error.name === "AbortError" || error.name === "TimeoutError"))
  );
}

export class SpaceIdentityResolver {
  private readonly cache = new Map<
    string,
    { document: DidDocument; fetchedAt: number }
  >();
  constructor(readonly options: ProtocolOptions = {}) {}
  private async resolveDid(
    did: string,
    forceRefresh = false,
  ): Promise<DidDocument> {
    const cached = this.cache.get(did);
    if (!forceRefresh && cached && cached.fetchedAt + IDENTITY_TTL_MS > Date.now()) {
      // Least recently used goes first.
      this.cache.delete(did);
      this.cache.set(did, cached);
      return cached.document;
    }
    let url: URL;
    if (did.startsWith("did:plc:")) {
      url = new URL(
        `/${encodeURIComponent(did)}`,
        this.options.plcUrl ?? "https://plc.directory",
      );
    } else if (did.startsWith("did:web:")) {
      const parts = did.slice(8).split(":").map(decodeURIComponent);
      if (parts.length !== 1 || !parts[0])
        throw new Error(`Unsupported did:web identifier: ${did}`);
      url = new URL(`https://${parts[0]}/.well-known/did.json`);
      if (url.hostname === "localhost") url.protocol = "http:";
    } else throw new Error(`Unsupported DID method: ${did}`);
    if (!validateExternalUrl(url.href, this.options.additionalAllowedHosts)) {
      throw new Error(`${did} resolved through a disallowed identity endpoint`);
    }
    const response = await (this.options.fetch ?? runtimeFetch)(url, {
      redirect: "manual",
      headers: { accept: "application/did+ld+json,application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok)
      throw new Error(`Could not resolve ${did} (${response.status})`);
    const document: unknown = await response.json();
    if (!isValidDidDoc(document) || document.id !== did)
      throw new Error(`Invalid DID document for ${did}`);
    this.cache.delete(did);
    if (this.cache.size >= IDENTITY_CACHE_SIZE)
      this.cache.delete(this.cache.keys().next().value!);
    // A document is kept across calls, so a host the DID has left can answer
    // from it: `withPds` and `moved` look again before such an answer is
    // believed.
    this.cache.set(did, { document, fetchedAt: Date.now() });
    return document;
  }
  /** `did`'s PDS from a fresh DID document when it is no longer `used`,
   * else null. A document fetched moments ago counts as fresh. Throws when the DID cannot be resolved: an answer from a host it may
   * have left is then not to be acted on. */
  async movedFrom(did: string, used: string): Promise<string | null> {
    const cached = this.cache.get(did);
    const fresh =
      cached !== undefined && Date.now() - cached.fetchedAt < IDENTITY_FRESH_MS;
    const current = await this.resolvePds(did, !fresh);
    return current !== used ? current : null;
  }
  /** Call `did`'s host. When the call fails, check the DID document again
   * and, if the account moved, call its new host once. A refusal, deletion
   * or credential answer is thereby never taken from a host the DID left. */
  async withPds<T>(did: string, call: (pds: string) => Promise<T>): Promise<T> {
    const pds = await this.resolvePds(did);
    try {
      return await call(pds);
    } catch (error) {
      if (localFailure(error)) throw error;
      const moved = await this.movedFrom(did, pds);
      if (!moved) throw error;
      return call(moved);
    }
  }
  /** The PDS and the handle a DID document claims. The handle is a claim
   * only: verify that it resolves back to the DID before showing it. */
  async resolveIdentity(
    did: string,
    forceRefresh = false,
  ): Promise<{ pds: string; claimedHandle: string | null }> {
    const document = await this.resolveDid(did, forceRefresh);
    const alias = document.alsoKnownAs?.find((value) =>
      value.startsWith("at://"),
    );
    return {
      pds: await this.resolvePds(did),
      claimedHandle: alias ? alias.slice("at://".length).toLowerCase() : null,
    };
  }
  async resolvePds(did: string, forceRefresh = false): Promise<string> {
    const endpoint = getPdsEndpoint(await this.resolveDid(did, forceRefresh));
    if (
      !endpoint ||
      !validateExternalUrl(endpoint, this.options.additionalAllowedHosts)
    ) {
      throw new Error(`${did} has no allowed PDS endpoint`);
    }
    const resolved = endpoint.replace(/\/$/, "");
    if (!this.options.hostFor) return resolved;
    const chosen = await this.options.hostFor(did, resolved);
    if (
      !chosen ||
      !validateExternalUrl(chosen, this.options.additionalAllowedHosts)
    ) {
      // Not a host's answer about access: nothing is paused or revoked for it.
      throw new SpaceProtocolError(
        400,
        "HostNotAllowed",
        "This account's host is not one this service asks",
      );
    }
    return chosen.replace(/\/$/, "");
  }
  async resolveSigningKey(did: string, forceRefresh = false): Promise<string> {
    if (did.startsWith("did:key:")) return did;
    const key = getSigningDidKey(await this.resolveDid(did, forceRefresh));
    if (!key) throw new Error(`${did} has no AT Protocol signing key`);
    return key;
  }
  async resolveKemKey(did: string, forceRefresh = false): Promise<DidString> {
    let doc = await this.resolveDid(did, forceRefresh);
    const cached = this.cache.get(did);
    if (
      !forceRefresh &&
      !doc.verificationMethod?.some(
        (method) =>
          method.id === `${did}#atproto_kem` || method.id === "#atproto_kem",
      ) &&
      cached &&
      Date.now() - cached.fetchedAt >= IDENTITY_FRESH_MS
    )
      // A key added since this document was fetched.
      doc = await this.resolveDid(did, true);
    const key = doc.verificationMethod?.find(
      (method) =>
        method.id === `${did}#atproto_kem` || method.id === "#atproto_kem",
    );
    if (
      !key ||
      key.controller !== did ||
      key.type !== "Multikey" ||
      !key.publicKeyMultibase
    ) {
      throw new Error(`${did} has no published KEM key`);
    }
    const parsed = parseMultikey(key.publicKeyMultibase);
    if (parsed.jwtAlg !== "ES256") throw new Error("KEM key must be P-256");
    return formatDidKey(parsed.jwtAlg, parsed.keyBytes) as DidString;
  }
}

export interface StoredSpaceCredential {
  format: "http-signature-v1";
  token: string;
  privateKey: string;
  expiresAt: number;
  spaceRev?: string;
}
export class SpaceCredentialTransport {
  constructor(
    readonly token: string,
    readonly key: P256Keypair,
    readonly expiresAt: number,
    private readonly fetchImpl: typeof globalThis.fetch = runtimeFetch,
    readonly spaceRev?: string,
  ) {}
  static async restore(
    value: StoredSpaceCredential,
    fetchImpl = runtimeFetch,
  ): Promise<SpaceCredentialTransport> {
    if (value.format !== "http-signature-v1")
      throw new SpaceCredentialMissingError();
    return new SpaceCredentialTransport(
      value.token,
      await P256Keypair.import(decodeBase64(value.privateKey), {
        exportable: true,
      }),
      value.expiresAt,
      fetchImpl,
      value.spaceRev,
    );
  }
  async serialize(): Promise<StoredSpaceCredential> {
    return {
      format: "http-signature-v1",
      token: this.token,
      privateKey: btoa(String.fromCharCode(...(await this.key.export()))),
      expiresAt: this.expiresAt,
      spaceRev: this.spaceRev,
    };
  }
  fetch = async (
    input: string | URL | Request,
    init: RequestInit | undefined,
    audience: string,
  ): Promise<Response> => {
    if (Date.now() >= this.expiresAt) throw new SpaceCredentialMissingError();
    if (!audience?.startsWith("did:"))
      throw new TypeError("An exact account audience is required");
    const request = new Request(input, {
      ...init,
      redirect: "manual",
      signal: init?.signal ?? AbortSignal.timeout(20_000),
    });
    const { headers } = await createSpaceSigHeaders({
      authorization: `Atproto-Space-Credential ${this.token}`,
      audience: audience as DidString,
      keypair: this.key,
    });
    for (const [name, value] of Object.entries(headers))
      request.headers.set(name, value);
    return this.fetchImpl(request);
  };
}

function decodeBase64(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(
    atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")),
    (c) => c.charCodeAt(0),
  );
}
async function assertResponse<T>(response: Response): Promise<T> {
  let body: unknown;
  try {
    body = jsonToLex(await response.json());
  } catch {
    /* handled below */
  }
  if (!response.ok) {
    const object = body as Record<string, unknown> | undefined;
    throw new SpaceProtocolError(
      response.status,
      typeof object?.error === "string" ? object.error : "UpstreamFailure",
      typeof object?.message === "string" ? object.message : undefined,
    );
  }
  if (!body || typeof body !== "object")
    throw new SpaceProtocolError(502, "InvalidResponse");
  return body as T;
}
function xrpcUrl(service: string, method: string, params: object = {}): URL {
  const url = new URL(`/xrpc/${method}`, service);
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) url.searchParams.set(key, String(value));
  return url;
}

export interface NotifyRegistration {
  endpoint: string;
  token: string;
}

export async function authorizeSpaceSync(input: {
  authorityPds: string;
  spaceUri: string;
  delegationToken?: string;
  clientAttestation?: string;
  notify?: NotifyRegistration;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}): Promise<SpaceCredentialTransport> {
  const parsedSpace = parseSpaceUri(input.spaceUri);
  const key = await P256Keypair.create({ exportable: true });
  const response = await (input.fetch ?? runtimeFetch)(
    new Request(
      xrpcUrl(input.authorityPds, "com.atproto.space.authorizeSpaceSync"),
      {
        method: "POST",
        redirect: "manual",
        signal: input.signal ?? AbortSignal.timeout(20_000),
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          space: parsedSpace.uri,
          credentialKey: key.did(),
          ...(input.delegationToken !== undefined
            ? { delegationToken: input.delegationToken }
            : {}),
          ...(input.clientAttestation !== undefined
            ? { clientAttestation: input.clientAttestation }
            : {}),
          ...(input.notify !== undefined ? { notify: input.notify } : {}),
        }),
      },
    ),
  );
  const body = await assertResponse<{ credential: string; spaceRev?: string }>(
    response,
  );
  if (typeof body.credential !== "string")
    throw new SpaceProtocolError(502, "InvalidResponse");
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    const parts = body.credential.split(".");
    if (parts.length !== 3) throw new Error("expected compact JWT");
    header = JSON.parse(new TextDecoder().decode(decodeBase64(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(decodeBase64(parts[1])));
  } catch {
    throw new SpaceProtocolError(
      502,
      "InvalidResponse",
      "Malformed credential token",
    );
  }
  const cnf = claims.cnf as { kid?: unknown } | undefined;
  const exp = claims.exp;
  const iat = claims.iat;
  if (
    header.typ !== SPACE_CREDENTIAL_TYP ||
    header.kid !== "#atproto" ||
    claims.iss !== parsedSpace.authorityDid ||
    claims.sub !== parsedSpace.uri ||
    cnf?.kid !== key.did() ||
    typeof claims.jti !== "string" ||
    !claims.jti ||
    typeof exp !== "number" ||
    typeof iat !== "number" ||
    !Number.isFinite(exp) ||
    !Number.isFinite(iat) ||
    exp <= iat ||
    exp - iat > SPACE_CREDENTIAL_MAX_AGE_SEC ||
    iat > Date.now() / 1000 + CLOCK_SKEW_SEC ||
    exp * 1000 <= Date.now()
  ) {
    throw new SpaceProtocolError(
      502,
      "InvalidResponse",
      "Invalid credential claims",
    );
  }
  const spaceRev =
    typeof body.spaceRev === "string" && body.spaceRev.length > 0
      ? body.spaceRev
      : undefined;
  return new SpaceCredentialTransport(
    body.credential,
    key,
    exp * 1000,
    input.fetch ?? runtimeFetch,
    spaceRev,
  );
}

async function query<T>(
  transport: SpaceCredentialTransport,
  service: string,
  method: string,
  params: { space: string; repo?: string } & object,
): Promise<T> {
  return assertResponse<T>(
    await transport.fetch(
      xrpcUrl(service, method, params),
      {
        headers: { accept: "application/json" },
      },
      params.repo ?? parseSpaceUri(params.space).authorityDid,
    ),
  );
}

/** One record read live from its writer's host, with the record MAC, exact
 * URI and CID verified. Null when the host says the record is not there. */
export async function getVerifiedSpaceRecord(
  transport: SpaceCredentialTransport,
  writerPds: string,
  input: { space: string; repo: string; collection: string; rkey: string },
  options: { kemDidKey: string },
): Promise<{ uri: string; cid: string; value: SpaceRecord } | null> {
  const uri = formatSpaceRecordUri({
    spaceUri: input.space,
    writerDid: input.repo,
    collection: input.collection,
    rkey: input.rkey,
  });
  const { keyShare, sharedSecret } = await encapsulate(
    options.kemDidKey as DidString,
  );
  const response = await transport.fetch(
    xrpcUrl(writerPds, "com.atproto.space.getRecord", input),
    {
      headers: {
        accept: "application/json",
        "accept-signature": formatMacRequest(RECORD_MAC_PROFILE, keyShare),
      },
    },
    input.repo,
  );
  let record: { uri: string; cid: string; value: SpaceRecord };
  try {
    record = await assertResponse(response);
  } catch (error) {
    if (error instanceof SpaceProtocolError && error.clientError && error.code === "RecordNotFound")
      return null;
    throw error;
  }
  await verifyRecord(record, {
    uri,
    keyShare,
    sharedSecret,
    headers: response.headers,
  });
  return { uri, cid: String(record.cid), value: record.value };
}

/** Only the authority's published copy is authoritative. Never use getSpace
 * here: that method requires owner OAuth, not a Space credential. */
export async function getPublishedSpacePolicy(
  transport: SpaceCredentialTransport,
  authorityPds: string,
  spaceUri: string,
  options: { kemDidKey: string },
): Promise<unknown> {
  return (await getPublishedPolicyRecord(transport, authorityPds, spaceUri, options)).policy;
}

export async function getPublishedPolicyRecord(
  transport: SpaceCredentialTransport,
  authorityPds: string,
  spaceUri: string,
  options: { kemDidKey: string },
) {
  const collection = "com.atproto.space.policy";
  const record = await getVerifiedSpaceRecord(
    transport,
    authorityPds,
    {
      space: spaceUri,
      repo: parseSpaceUri(spaceUri).authorityDid,
      collection,
      rkey: "self",
    },
    options,
  );
  if (!record) throw new SpaceProtocolError(400, "RecordNotFound");
  if (record.value.$type !== collection) {
    throw new SpaceVerificationError(
      "Published policy record verification failed",
    );
  }
  return { policy: record.value.policy, cid: record.cid };
}

/** A blob cited by a record in a writer's Space repo, at most `maxBytes`,
 * checked against its CID. Null when the host says it is not there. */
export async function getSpaceBlob(
  transport: SpaceCredentialTransport,
  writerPds: string,
  input: { space: string; repo: string; cid: string; maxBytes: number },
): Promise<Uint8Array | null> {
  const cid = parseCid(input.cid);
  const response = await transport.fetch(
    xrpcUrl(writerPds, "com.atproto.space.getBlob", {
      space: input.space,
      repo: input.repo,
      cid: input.cid,
    }),
    { headers: { accept: "*/*" } },
    input.repo,
  );
  if (!response.ok) {
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    try {
      await assertResponse(response);
    } catch (error) {
      if (error instanceof SpaceProtocolError && error.code === "BlobNotFound")
        return null;
      throw error;
    }
  }
  if (Number(response.headers.get("content-length")) > input.maxBytes) {
    await response.body?.cancel();
    throw new SpaceProtocolError(413, "BlobTooLarge");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SpaceProtocolError(502, "InvalidResponse");
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > input.maxBytes) {
      void reader.cancel().catch(() => {});
      throw new SpaceProtocolError(413, "BlobTooLarge");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  // The host is not trusted for content: the bytes must hash to the CID the
  // verified record cites.
  if (!(await isCidForBytes(cid, bytes)))
    throw new SpaceProtocolError(502, "InvalidResponse", "Blob CID mismatch");
  return bytes;
}

export interface ListedWriterWrite {
  $type: "com.atproto.space.defs#repoWrite";
  repo: string;
  repoRev: string;
  data: Uint8Array;
  spaceRev: string;
}
export interface ListedWriterRemoved {
  $type: "com.atproto.space.defs#repoRemoved";
  repo: string;
  spaceRev: string;
}
export type ListedWriter = ListedWriterWrite | ListedWriterRemoved;
export interface ListWritersOutput {
  repos: ListedWriter[];
  cursor?: string;
}
export function listWriters(
  transport: SpaceCredentialTransport,
  authorityPds: string,
  input: { space: string; limit?: number; cursor?: string },
): Promise<ListWritersOutput> {
  return query(transport, authorityPds, "com.atproto.space.listWriters", input);
}

export interface RepoOp {
  rev: string;
  collection: NsidString;
  rkey: RecordKeyString;
  cid: string | null;
  prev: string | null;
  value?: SpaceRecord;
}
export interface ListRepoOpsOutput {
  ops: RepoOp[];
  commit: SpaceCommit;
  cursor?: string;
  keyShare: DidString;
  sharedSecret: Uint8Array;
  headers: Headers;
}
export async function listRepoOps(
  transport: SpaceCredentialTransport,
  writerPds: string,
  input: {
    space: SpaceRefString;
    repo: DidString;
    since: string;
    limit?: number;
    cursor?: string;
  },
  options: { signal?: AbortSignal; kemDidKey: string },
): Promise<ListRepoOpsOutput> {
  const { keyShare, sharedSecret } = await encapsulate(
    options.kemDidKey as DidString,
  );
  const response = await transport.fetch(
    xrpcUrl(writerPds, "com.atproto.space.listRepoOps", input),
    {
      headers: {
        accept: "application/json",
        "accept-signature": formatMacRequest(COMMIT_MAC_PROFILE, keyShare),
      },
      signal: options.signal,
    },
    input.repo,
  );
  const body = await assertResponse<
    Omit<ListRepoOpsOutput, "keyShare" | "sharedSecret" | "headers">
  >(response);
  return { ...body, keyShare, sharedSecret, headers: response.headers };
}

export async function getRepoStar(
  transport: SpaceCredentialTransport,
  writerPds: string,
  input: {
    space: string;
    repo: string;
    kemDidKey: string;
    maxBytes?: number;
    /** Longest wait for response headers or for the next chunk. */
    stallTimeoutMs?: number;
  },
): Promise<{
  bytes: Uint8Array;
  keyShare: DidString;
  sharedSecret: Uint8Array;
  headers: Headers;
}> {
  const { keyShare, sharedSecret } = await encapsulate(
    input.kemDidKey as DidString,
  );
  // An archive may legitimately take longer than one request timeout to
  // download. Bound the wait for headers and for each chunk instead of the
  // whole transfer; the byte limit below bounds the total.
  const stallMs = input.stallTimeoutMs ?? 20_000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStall!: (error: SpaceProtocolError) => void;
  const stall = new Promise<never>((_, reject) => (onStall = reject));
  stall.catch(() => {});
  const watchdog = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      onStall(
        new SpaceProtocolError(504, "UpstreamTimeout", "Repo archive stalled"),
      );
      controller.abort();
    }, stallMs);
  };
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  watchdog();
  try {
    const response = await Promise.race([
      transport.fetch(
        xrpcUrl(writerPds, "com.atproto.space.getRepo", {
          space: input.space,
          repo: input.repo,
        }),
        {
          headers: {
            accept: "application/vnd.dasl.star",
            "accept-signature": formatMacRequest(COMMIT_MAC_PROFILE, keyShare),
          },
          signal: controller.signal,
        },
        input.repo,
      ),
      stall,
    ]);
    if (!response.ok) await assertResponse(response);
    const maximum = input.maxBytes ?? 16 * 1024 * 1024;
    if (!Number.isSafeInteger(maximum) || maximum < 1)
      throw new TypeError("maxBytes must be positive");
    if (Number(response.headers.get("content-length")) > maximum) {
      await response.body?.cancel();
      throw new SpaceProtocolError(413, "RepoTooLarge");
    }
    reader = response.body?.getReader();
    if (!reader) throw new SpaceProtocolError(502, "InvalidResponse");
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      watchdog();
      const { done, value } = await Promise.race([reader.read(), stall]);
      if (done) break;
      length += value.length;
      if (length > maximum) throw new SpaceProtocolError(413, "RepoTooLarge");
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { bytes, keyShare, sharedSecret, headers: response.headers };
  } catch (error) {
    // Stop the transfer on any failure, including a stall or the size limit.
    void reader?.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
