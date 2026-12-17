import type { IntegratedSpacesRuntime, SnapshotCursor, SnapshotRecord, SpaceFacts, SpaceSnapshotInput } from "@atmo-dev/contrail-spaces";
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
type Stream = Source & { fence: string; hidden: TakenDown; after?: SnapshotCursor; visible: SnapshotRecord[] };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const closed = (): GroupPage => ({ records: [], partial: true, restart: true });

// A continuation is a position, not a capability. Reauthorize every page.
async function cursorCodec(secret: unknown, binding: unknown) {
  if (typeof secret !== "string" || secret.length < 32) throw new TypeError("missing private cursor key");
  const key = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", encode(["groups/instant/v1", secret])), "AES-GCM", false, ["encrypt", "decrypt"]);
  const additionalData = encode(binding);
  return {
    async seal(position: SnapshotCursor) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, encode(position));
      return base64(new Uint8Array([...iv, ...new Uint8Array(bytes)]));
    },
    async open(cursor: string): Promise<SnapshotCursor> {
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
  if (!selected.length) return { records: [], partial: wanted.length > 0 };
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
  const inspect = async (winners?: { space: string; row: SnapshotRecord }[]) => {
    const found = await runtime.snapshot({ ...base,
      records: [...addresses, ...(winners ?? []).map(({ space, row }) => ({ space, collection, writer: row.did, rkeys: [row.rkey] }))],
      also: [kept() as never],
    });
    const now = Date.now();
    const rows = new Map((found.also[0] as Record<string, unknown>[]).map(row => [row.uri, row]));
    const fences = new Map<string, string>();
    const deadlines = new Map<string, number>();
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
        return [facts.generation, facts.rebuilds, facts.clock, facts.revocations, facts.lease.evidence, decision.evidence];
      });
      if (proof.every(Boolean)) {
        fences.set(space, JSON.stringify(proof));
        deadlines.set(space, Math.min(...[members, space].flatMap(uri => {
          const facts = found.spaces[spaces.indexOf(uri)]!;
          return [facts.lease!.expiresAt, facts.authoritySyncedAt! + windows.rosterMaxAgeMs,
            Number(rows.get(uri)?.proven_at) + windows.membersWarmMs];
        })));
      }
    }
    return { fences, deadlines, payload: found.records.slice(addresses.length) };
  };
  const start = await inspect();
  const admitted = selected.filter(s => start.fences.has(s.space));
  if (!admitted.length) return { records: [], partial: true };
  // Scoped caps: a label flood withholds just that group. No ignored tail.
  const labels = [...new Map(admitted.flatMap(s => [s.members, s.space].map(uri => [uri, s.group] as const))).entries()];
  const moderation = await runtime.snapshot({ ...base, lists: labels.map(([space, group]) => ({ space, collection: LABEL_COLLECTION, did: group, limit: 200 })) });
  const bySpace = new Map(labels.map(([uri], i) => [uri, moderation.lists[i]]));
  const streams: Stream[] = [];
  for (const source of admitted) {
    const here = bySpace.get(source.space), everywhere = bySpace.get(source.members);
    if (!here || !everywhere || here.after || everywhere.after) continue;
    streams.push({ ...source, fence: start.fences.get(source.space)!, hidden: takenDown(source.group, here.records, everywhere.records), visible: [] });
  }
  const codec = await cursorCodec(secret, [did, session, collection, fromUs, limit, wanted, streams.map(s => [s.space, s.fence])]);
  if (input.cursor !== undefined) {
    const after = await codec.open(input.cursor).catch(() => null);
    if (!after) return closed();
    for (const s of streams) s.after = after;
  }
  let pending = streams;
  for (let round = 0; pending.length && round < 4; round++) {
    const lists: SpaceSnapshotInput["lists"] = pending.map(s => ({ space: s.space, collection, fromUs, limit: round ? 64 : limit + 1, after: s.after }));
    const page = await runtime.snapshot({ ...base, lists });
    pending = pending.filter((s, i) => {
      const list = page.lists[i];
      if (!list) { s.visible = []; s.fence = ""; return false; }
      s.visible.push(...list.records.filter(r => r.cid && !s.hidden.hides(r.uri, r.did, r.cid)));
      s.after = list.after;
      return !!s.after && s.visible.length <= limit;
    });
  }
  const complete = streams.filter(s => s.fence && !pending.includes(s));
  const ranked = complete.flatMap(s => s.visible.map(row => ({ space: s.space, row })))
    .sort((a,b) => a.row.timeUs - b.row.timeUs || (a.row.uri < b.row.uri ? -1 : a.row.uri > b.row.uri ? 1 : 0));
  const winners = ranked.slice(0, limit);
  const last = winners.at(-1)?.row;
  const cursor = last && ranked.length > limit && complete.length === streams.length
    ? await codec.seal({ timeUs: last.timeUs, uri: last.uri }) : undefined;
  const end = await inspect(winners);
  if (complete.some(s => end.fences.get(s.space) !== s.fence)) return closed();
  const records: SnapshotRecord[] = [];
  for (const [i, { row }] of winners.entries()) {
    const body = end.payload[i]?.[0];
    if (!body || body.uri !== row.uri || body.cid !== row.cid || body.did !== row.did) return closed();
    records.push({ ...body, timeUs: row.timeUs });
  }
  if (complete.some(s => !allowed(s) || Date.now() >= end.deadlines.get(s.space)!)) return closed();
  return { records, partial: complete.length !== wanted.length, ...(cursor ? { cursor } : {}) };
}
