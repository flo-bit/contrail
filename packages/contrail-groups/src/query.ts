import type { IntegratedSpacesRuntime, SnapshotCursor, SnapshotRecord, SpaceFacts } from "@atmo-dev/contrail-spaces";
import { LABEL_COLLECTION, MEMBERSHIP_COLLECTION, SPACE_POLICY_COLLECTION, membersSpaceUri, membershipRkey, parseSpaceUri } from "@atmo-dev/groups";
import { decide, type Windows } from "./decision.js";
import { takenDown, type TakenDown } from "./rules.js";
import type { GroupsDatabase } from "./store.js";

export interface GroupQuery {
  /** Trusted application session. Check current DID, issuer, consent and local
   * write barriers synchronously, including after any external enrichment. */
  viewer: { did: string; session: string; allows(space: string, collection: string): boolean };
  spaces: readonly string[];
  collection: string;
  fromUs: number;
  limit?: number;
  cursor?: string;
}
export interface GroupPage {
  records: SnapshotRecord[];
  cursor?: string;
  partial: boolean;
  restart?: true;
}

type Source = { group: string; members: string; space: string };
type Stream = Source & { hidden: TakenDown; after?: SnapshotCursor; visible: SnapshotRecord[] };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const closed = (): GroupPage => ({ records: [], partial: true, restart: true });

// A continuation is a position, not a capability. Reauthorize every page.
async function cursorCodec(secret: unknown, binding: unknown) {
  if (typeof secret !== "string" || secret.length < 32) throw new TypeError("missing private cursor key");
  const key = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", encode(["groups/instant/v1", secret])), "AES-GCM", false, ["encrypt", "decrypt"]);
  const additionalData = encode(binding);
  return {
    async seal(position: SnapshotCursor & {coverage: number[]}) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, encode(position));
      return base64(new Uint8Array([...iv, ...new Uint8Array(bytes)]));
    },
    async open(cursor: string): Promise<SnapshotCursor & {coverage: number[]}> {
      if (cursor.length > 4096) throw new TypeError();
      const bytes = Uint8Array.from(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
      if (base64(bytes) !== cursor) throw new TypeError();
      return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData }, key, bytes.slice(12))));
    },
  };
}

/** Local, membership-only set query. Discovery and bounded miss repair belong
 * to the caller. Never select data from a scope on a shared sync grant. */
export async function queryGroups(runtime: IntegratedSpacesRuntime, db: GroupsDatabase, windows: Omit<Windows, "now">, secret: unknown, input: GroupQuery): Promise<GroupPage> {
  const { viewer, collection, fromUs, limit = 10 } = input;
  const { did, session } = viewer;
  if (!session || !Number.isSafeInteger(fromUs) || !Number.isInteger(limit) || limit < 1 || limit > 20 || input.spaces.length > 50)
    throw new TypeError("invalid group query");
  const wanted = [...new Set(input.spaces)].sort();
  const sources = wanted.map(space => {
    const group = parseSpaceUri(space)?.authority;
    if (!group || group === did || space === membersSpaceUri(group)) throw new TypeError("invalid group target");
    return { group, members: membersSpaceUri(group), space };
  });
  const allowed = ({ members, space }: Source) => viewer.did === did && viewer.session === session &&
    viewer.allows(members, MEMBERSHIP_COLLECTION) === true && viewer.allows(space, collection) === true;
  const selected = sources.filter(allowed);
  if (!selected.length) return input.cursor === undefined ? { records: [], partial: wanted.length > 0 } : closed();
  const scopes = [...new Map(selected.flatMap(s => [s.members, s.space].map(space => [space, s.group] as const))).entries()];
  const spaces = scopes.map(([space]) => space);
  const base = { authorityDid: null, spaces, userDid: did } as const;
  const addresses = scopes.map(([space]) => ({ space, collection: SPACE_POLICY_COLLECTION, rkeys: ["self"] }));
  const rosters = [...new Set(selected.map(s => s.members))];
  addresses.push(...rosters.map(space => ({ space, collection: MEMBERSHIP_COLLECTION, rkeys: [membershipRkey(did)] })));
  const kept = () => db.prepare(`WITH wanted AS (SELECT json_extract(value,'$[0]') AS uri, json_extract(value,'$[1]') AS owner FROM json_each(?))
    SELECT x.uri,p.proven_at,p.epoch,a.epoch AS accepted_epoch,a.evidence,g.wrote_at,f.refused_at
    FROM wanted x LEFT JOIN groups_spaces g ON g.space_uri=x.uri
    LEFT JOIN groups_proofs p ON p.group_did=x.owner AND p.user_did=?
    LEFT JOIN groups_acceptances a ON a.space_uri=x.uri AND a.user_did=?
    LEFT JOIN groups_refusals f ON f.space_uri=x.uri AND f.user_did=?`).bind(JSON.stringify(scopes), did, did, did);
  const codec = await cursorCodec(secret, [did, session, collection, fromUs, limit, wanted]);
  const position = input.cursor === undefined ? undefined : await codec.open(input.cursor).catch(() => null);
  if (position === null) return closed();
  // One snapshot: exact access facts, all moderation and a bounded prefix
  // of *keys* per source. Two spare rows absorb a hidden head and lookahead.
  const found = await runtime.snapshot({ ...base, records: addresses, also: [kept() as never], lists: [
    ...scopes.map(([space, group]) => ({ space, collection: LABEL_COLLECTION, did: group, limit: 200 })),
    ...selected.map(({space}) => ({ space, collection, fromUs, limit: limit+2, after: position })),
  ] });
  const streams: Stream[] = [];
  const sameCopy = (uri: string, facts: SpaceFacts | null) => {
    const prior = found.spaces[spaces.indexOf(uri)];
    return facts && prior && prior.generation === facts.generation && prior.clock === facts.clock && prior.rebuilds === facts.rebuilds;
  };
  const admitted: Source[] = [];
  const now = Date.now();
  const rows = new Map((found.also[0] as Record<string, unknown>[]).map(row => [row.uri, row]));
  for (const source of selected) {
    const { space, members } = source;
    if (!allowed(source)) continue;
    const membership = found.records[spaces.length + rosters.indexOf(members)]?.[0]?.value;
    const roster = found.spaces[spaces.indexOf(members)];
    const times = (uri: string, facts: SpaceFacts) => ({ at: facts.authoritySyncedAt, row: { visitedAt: 0, wroteAt: Number(rows.get(uri)?.wrote_at ?? 0) } });
    const proof = [members, space].map(uri => {
      const i = spaces.indexOf(uri);
      const facts = found.spaces[i];
      const row = rows.get(uri);
      if (!row || !roster || !facts?.clock || !facts.lease || facts.policy !== "authority" || facts.failing || facts.lease.expiresAt <= now) return null;
      const decision = decide({ person: { epoch: Number(row.epoch ?? 0), refused: row.refused_at != null,
        provenAt: row.proven_at == null ? null : Number(row.proven_at),
        accepted: typeof row.evidence === "string" ? { epoch: Number(row.accepted_epoch), evidence: row.evidence } : null },
        roster: roster.generation, target: facts.generation, membership, policy: found.records[i]?.[0],
        times: times(uri, facts), members: times(members, roster), hasLease: true, windows: { ...windows, now } });
      if (!decision.read || !decision.found?.allowed) return null;
      return true;
    });
    if (proof.every(Boolean)) admitted.push(source);
  }
  // Page only admitted moderation scopes. A changed copy or a fifth page
  // with a tail withholds its stream, not the rest of the first page.
  const labels = found.lists.slice(0, spaces.length);
  const authorized = new Set(admitted.flatMap(s => [s.members, s.space]));
  for (let round = 1; round < 5; round++) {
    const pending = spaces.filter((uri, i) => authorized.has(uri) && labels[i]?.after);
    if (!pending.length) break;
    const more = await runtime.snapshot({ ...base, spaces: pending, lists: pending.map(space => {
      const i = spaces.indexOf(space);
      return { space, collection: LABEL_COLLECTION, did: scopes[i][1], limit: 200, after: labels[i]!.after };
    }) });
    for (const [j, uri] of pending.entries()) {
      const page = more.lists[j], i = spaces.indexOf(uri);
      if (!page || !sameCopy(uri, more.spaces[j])) authorized.delete(uri);
      else labels[i] = { records: [...labels[i]!.records, ...page.records], after: page.after };
    }
  }
  for (const source of admitted) {
    const { space, members } = source;
    const index = selected.indexOf(source);
    const here = labels[spaces.indexOf(space)], everywhere = labels[spaces.indexOf(members)];
    const first = found.lists[spaces.length+index];
    if (!first || !here || !everywhere || here.after || everywhere.after) continue;
    const hidden = takenDown(source.group, here.records, everywhere.records, now);
    streams.push({ ...source, hidden, after: first.after, visible: first.records.filter(r => r.cid && !hidden.hides(r.uri, r.did, r.cid)) });
  }
  const coverage = streams.map(s => wanted.indexOf(s.space));
  if (position && JSON.stringify(position.coverage) !== JSON.stringify(coverage)) return closed();
  const needsMore = (s: Stream) => !!s.after && s.visible.length <= limit;
  let pending = streams.filter(needsMore);
  for (let round = 1; pending.length && round < 4; round++) {
    const page = await runtime.snapshot({ ...base, spaces: pending.map(s => s.space),
      lists: pending.map(s => ({ space: s.space, collection, fromUs, limit: 64, after: s.after })) });
    for (const [i,s] of pending.entries()) {
      const list = page.lists[i];
      if (!list || !sameCopy(s.space, page.spaces[i])) return closed();
      s.visible.push(...list.records.filter(r => r.cid && !s.hidden.hides(r.uri, r.did, r.cid)));
      s.after = list.after;
    }
    pending = pending.filter(needsMore);
  }
  if (position && pending.length) return closed();
  const complete = streams.filter(s => !pending.includes(s));
  const ranked = complete.flatMap(s => s.visible.map(row => ({ space: s.space, row })))
    .sort((a,b) => a.row.timeUs - b.row.timeUs || (a.row.uri < b.row.uri ? -1 : a.row.uri > b.row.uri ? 1 : 0));
  const winners = ranked.slice(0, limit);
  const last = winners.at(-1)?.row;
  const cursor = last && ranked.length > limit && complete.length === streams.length
    ? await codec.seal({ timeUs: last.timeUs, uri: last.uri, coverage }) : undefined;
  const partial = complete.length !== wanted.length;
  if (!winners.length) return { records: [], partial };
  const hydrate = [...new Set(winners.map(w => w.space))];
  const end = await runtime.snapshot({ ...base, spaces: hydrate,
    records: winners.map(({space,row}) => ({space, collection, writer: row.did, rkeys: [row.rkey]})) });
  if (hydrate.some((uri,i) => !sameCopy(uri, end.spaces[i]))) return closed();
  const records: SnapshotRecord[] = [];
  for (const [i, { row }] of winners.entries()) {
    const body = end.records[i]?.[0];
    if (!body || body.uri !== row.uri || body.cid !== row.cid || body.did !== row.did) return closed();
    records.push({ ...body, timeUs: row.timeUs });
  }
  return { records, partial, ...(cursor ? { cursor } : {}) };
}
