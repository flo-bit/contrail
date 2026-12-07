import { parseCidSafe } from "@atproto/lex-data";
import {
  validateExternalUrl,
  type Database,
} from "@atmo-dev/contrail";
import type { ProtocolOptions, SpaceIdentityResolver } from "./protocol";
import {
  loadSpacePeople,
  saveSpacePeople,
  type StoredSpacePerson,
} from "./storage";

/** What a page shows of someone it knows only by DID. All of it is public
 * data; none of it says which Space the person was seen in. */
export interface SpacePerson {
  did: string;
  /** Only a handle that resolves back to the DID. */
  handle?: string;
  displayName?: string;
  /** The profile picture's blob in the person's public repo. */
  avatar?: { cid: string; mimeType: string };
}

export interface SpacePeopleOptions<Context = unknown> {
  /** Names the application already has, for example from its public index,
   * read without fetching anything. Leave out a DID it does not know. Reading
   * here must not write to the public index: that would record there who
   * appears in private Spaces. */
  lookup?(
    dids: readonly string[],
    context: Context,
  ):
    | Promise<Record<string, Omit<SpacePerson, "did"> | undefined>>
    | Record<string, Omit<SpacePerson, "did"> | undefined>;
  /** The DID a handle resolves to, or null. Defaults to the handle's own
   * `/.well-known/atproto-did`, then its `_atproto` DNS record over HTTPS. */
  resolveHandle?(handle: string, context: Context): Promise<string | null>;
  /** DNS-over-HTTPS JSON endpoint for the default handle check. */
  dohUrl?: string;
  /** Public profile record to read (default `app.bsky.actor.profile`). */
  profileCollection?: string;
  /** How long a stored name is used before it is looked up again (default
   * one hour). */
  ttlMs?: number;
  /** How long one call waits for names it does not have (default 3 s).
   * People not named in time come back with their DID only, or with their
   * last stored name. */
  timeoutMs?: number;
}

const DID_PATTERN = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/;
const HANDLE_PATTERN =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_PEOPLE = 200;
const CONCURRENCY = 8;

function toPerson(stored: StoredSpacePerson): SpacePerson {
  return {
    did: stored.did,
    ...(stored.handle ? { handle: stored.handle } : {}),
    ...(stored.displayName ? { displayName: stored.displayName } : {}),
    ...(stored.avatarCid && stored.avatarMime
      ? { avatar: { cid: stored.avatarCid, mimeType: stored.avatarMime } }
      : {}),
  };
}

function toStored(person: SpacePerson, fetchedAt: number): StoredSpacePerson {
  return {
    did: person.did,
    handle: person.handle ?? null,
    displayName: person.displayName ?? null,
    avatarCid: person.avatar?.cid ?? null,
    avatarMime: person.avatar?.mimeType ?? null,
    fetchedAt,
  };
}

export interface PeopleRuntime<Context> {
  db: Database;
  identities: SpaceIdentityResolver;
  protocol?: ProtocolOptions;
  context: Context;
}

async function defaultResolveHandle(
  handle: string,
  options: SpacePeopleOptions<never>,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<string | null> {
  const wellKnown = `https://${handle}/.well-known/atproto-did`;
  if (validateExternalUrl(wellKnown)) {
    try {
      const response = await fetchImpl(wellKnown, {
        redirect: "manual",
        signal,
      });
      if (response.ok) {
        const did = (await response.text()).trim();
        if (DID_PATTERN.test(did)) return did;
      } else await response.body?.cancel();
    } catch {
      // Fall through to DNS.
    }
  }
  try {
    const url = new URL(options.dohUrl ?? "https://cloudflare-dns.com/dns-query");
    url.searchParams.set("name", `_atproto.${handle}`);
    url.searchParams.set("type", "TXT");
    const response = await fetchImpl(url, {
      headers: { accept: "application/dns-json" },
      signal,
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      Answer?: Array<{ data?: unknown }>;
    };
    for (const answer of body.Answer ?? []) {
      const text = String(answer.data ?? "").replaceAll('"', "");
      if (text.startsWith("did=") && DID_PATTERN.test(text.slice(4)))
        return text.slice(4);
    }
  } catch {
    // Unverified.
  }
  return null;
}

async function fetchPerson<Context>(
  did: string,
  options: SpacePeopleOptions<Context>,
  runtime: PeopleRuntime<Context>,
  signal: AbortSignal,
): Promise<SpacePerson> {
  const fetchImpl: typeof globalThis.fetch =
    runtime.protocol?.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const person: SpacePerson = { did };
  const { pds, claimedHandle } = await runtime.identities.resolveIdentity(did);
  await Promise.all([
    (async () => {
      if (!claimedHandle || !HANDLE_PATTERN.test(claimedHandle)) return;
      const resolved = options.resolveHandle
        ? await options.resolveHandle(claimedHandle, runtime.context)
        : await defaultResolveHandle(
            claimedHandle,
            options as SpacePeopleOptions<never>,
            fetchImpl,
            signal,
          );
      if (resolved === did) person.handle = claimedHandle;
    })().catch(() => {}),
    (async () => {
      const url = new URL("/xrpc/com.atproto.repo.getRecord", pds);
      url.searchParams.set("repo", did);
      url.searchParams.set(
        "collection",
        options.profileCollection ?? "app.bsky.actor.profile",
      );
      url.searchParams.set("rkey", "self");
      const response = await fetchImpl(url, { redirect: "manual", signal });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const { value } = (await response.json()) as {
        value?: {
          displayName?: unknown;
          avatar?: { ref?: { $link?: unknown }; mimeType?: unknown };
        };
      };
      if (typeof value?.displayName === "string" && value.displayName.trim())
        person.displayName = value.displayName.trim().slice(0, 640);
      const cid = value?.avatar?.ref?.$link;
      const mimeType = value?.avatar?.mimeType;
      // The CID ends up in image addresses: keep only a well-formed one.
      if (
        typeof cid === "string" &&
        typeof mimeType === "string" &&
        /^image\/[a-z0-9.+-]{1,40}$/.test(mimeType) &&
        parseCidSafe(cid)
      )
        person.avatar = { cid, mimeType };
    })().catch(() => {}),
  ]);
  return person;
}

/** Name people by DID from, in order: names stored beside the private
 * projection, the application's `lookup`, and each person's own public
 * profile on their PDS. Never throws for a person it cannot name. */
export async function nameSpacePeople<Context>(
  dids: readonly string[],
  options: SpacePeopleOptions<Context>,
  runtime: PeopleRuntime<Context>,
): Promise<Record<string, SpacePerson>> {
  const unique = [...new Set(dids)].filter((did) => DID_PATTERN.test(did));
  if (unique.length > MAX_PEOPLE)
    throw new TypeError(`at most ${MAX_PEOPLE} people per call`);
  const now = Date.now();
  const ttl = options.ttlMs ?? 60 * 60_000;
  const stored = await loadSpacePeople(runtime.db, unique);
  const result: Record<string, SpacePerson> = {};
  let missing: string[] = [];
  for (const did of unique) {
    const known = stored.get(did);
    // A stale name is still better than none if the lookup is too slow.
    result[did] = known ? toPerson(known) : { did };
    if (!known || now - known.fetchedAt >= ttl) missing.push(did);
  }
  if (!missing.length) return result;

  const fresh: SpacePerson[] = [];
  if (options.lookup) {
    try {
      const known = await options.lookup(missing, runtime.context);
      missing = missing.filter((did) => {
        const entry = known[did];
        if (!entry || (!entry.handle && !entry.displayName)) return true;
        fresh.push({ ...entry, did });
        return false;
      });
    } catch {
      // The application's own source is optional.
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 3_000,
  );
  try {
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, missing.length) }, async () => {
        while (next < missing.length && !controller.signal.aborted) {
          const did = missing[next++];
          try {
            const person = await fetchPerson(
              did,
              options,
              runtime,
              controller.signal,
            );
            if (!controller.signal.aborted) fresh.push(person);
          } catch {
            // Unresolvable right now: the DID stands in.
          }
        }
      }),
    );
  } finally {
    clearTimeout(timer);
  }
  for (const person of fresh) result[person.did] = person;
  // Someone nothing was found for is asked about again next time, so a host
  // that was briefly unreachable does not leave them unnamed for an hour.
  await saveSpacePeople(
    runtime.db,
    fresh
      .filter((person) => person.handle || person.displayName || person.avatar)
      .map((person) => toStored(person, now)),
  );
  return result;
}
