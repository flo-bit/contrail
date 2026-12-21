/** Deterministic, skewed synthetic corpus for the scale suite.
 *
 * Everything is a pure function of (seed, size): events are produced by a
 * streaming generator, so memory stays bounded at any corpus size. Nothing here
 * touches a database or the network.
 */
import { createHash } from "node:crypto";

export const DATASET_VERSION = 1;
export const NAMESPACE = "bench.scale";
export const NSIDS = {
  post: `${NAMESPACE}.post`, comment: `${NAMESPACE}.comment`, reaction: `${NAMESPACE}.reaction`,
  profile: `${NAMESPACE}.profile`, follow: `${NAMESPACE}.follow`,
} as const;
/** Fixed clock: record timestamps never depend on when the suite runs. */
export const FIXED_NOW = Date.parse("2026-09-01T12:00:00.000Z");
export const CATEGORIES = [["notes", 0.55], ["photos", 0.30], ["links", 0.10], ["events", 0.045], ["rare", 0.005]] as const;
export const KINDS = [["like", 0.7], ["love", 0.2], ["laugh", 0.1]] as const;
export const COMMON_TERM = "update";
export const RARE_TERM = "zyxquartz";
const HOT_SHARE = 0.15;
/** Followers of the hot author (actors 2..n+1), bounded so feed fan-out per post stays fixed. */
export function celebrityFollowers(actors: number): number { return Math.min(50, Math.floor(actors / 4)); }

export interface DatasetOptions { records: number; seed: number }
export interface SyntheticEvent {
  did: string; collection: string; rkey: string; record: Record<string, unknown>; cid: string; timeUs: number; seq: number;
}
export interface DatasetPlan {
  records: number; seed: number; actors: number;
  profiles: number; follows: number; posts: number; comments: number; reactions: number;
}

export function validateDataset(options: DatasetOptions): DatasetOptions {
  if (!Number.isSafeInteger(options.records) || options.records < 200 || options.records > 2_000_000) {
    throw new Error(`Invalid records: ${options.records} (200..2,000,000)`);
  }
  if (!Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > 0xffff_ffff) throw new Error(`Invalid seed: ${options.seed}`);
  return options;
}

/** Stateless 32-bit mix: value i of independent stream `stream`. */
export function hash32(seed: number, stream: number, i: number): number {
  let h = (seed ^ Math.imul(stream + 1, 0x9e3779b1) ^ Math.imul(i + 1, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}
export function unit(seed: number, stream: number, i: number): number {
  return hash32(seed, stream, i) / 0x1_0000_0000;
}
/** Rank in [0, n) with P(rank) roughly proportional to 1/(rank+1): log-uniform sampling. */
export function zipfRank(u: number, n: number): number {
  if (n <= 1) return 0;
  return Math.min(n - 1, Math.floor(Math.pow(n, u)) - 1);
}
function weighted<T extends string>(table: readonly (readonly [T, number])[], u: number): T {
  let acc = 0;
  for (const [value, weight] of table) { acc += weight; if (u < acc) return value; }
  return table[table.length - 1]![0];
}

export function actorDid(index: number): string { return `did:plc:scale${String(index).padStart(8, "0")}`; }
export function actorHandle(index: number): string { return `scale${index}.example`; }
export function postUri(plan: DatasetPlan, index: number): string {
  return `at://${actorDid(postAuthor(plan, index))}/${NSIDS.post}/p${index}`;
}
/** Post authorship is Zipf-skewed: actor 0 is the hot author. */
export function postAuthor(plan: DatasetPlan, index: number): number {
  return zipfRank(unit(plan.seed, 1, index), plan.actors);
}

export function planDataset(input: DatasetOptions): DatasetPlan {
  const { records, seed } = validateDataset(input);
  const actors = Math.max(20, Math.round(records / 40));
  const profiles = actors;
  const follows = (actors - 1) + celebrityFollowers(actors);
  const body = records - profiles - follows;
  const posts = Math.floor(body / 5);
  const comments = posts;
  const reactions = body - posts - comments;
  return { records, seed, actors, profiles, follows, posts, comments, reactions };
}

const SYLLABLES = ["ka", "lo", "mi", "ren", "sa", "tu", "vel", "nor", "pix", "dra", "qui", "zen", "bor", "fa", "gil", "hu"];
function word(rank: number): string {
  let out = "", n = rank + 16;
  while (n > 0) { out += SYLLABLES[n % 16]; n = Math.floor(n / 16); }
  return out;
}
const VOCABULARY = 4000;

export function postRecord(plan: DatasetPlan, index: number): Record<string, unknown> {
  const { seed } = plan;
  const length = 8 + Math.floor(unit(seed, 2, index) * 32);
  const words: string[] = [];
  for (let w = 0; w < length; w++) words.push(word(zipfRank(unit(seed, 100 + w, index), VOCABULARY)));
  if (unit(seed, 3, index) < 0.3) words.splice(Math.floor(length / 2), 0, COMMON_TERM);
  if (hash32(seed, 4, index) % 1000 === 7) words.push(RARE_TERM);
  return {
    $type: NSIDS.post,
    text: words.join(" "),
    category: weighted(CATEGORIES, unit(seed, 5, index)),
    lang: weighted([["en", 0.7], ["de", 0.15], ["ja", 0.1], ["pt", 0.05]] as const, unit(seed, 6, index)),
    // Chronological with small out-of-order jitter, one post per ~3s of fixture time.
    createdAt: new Date(FIXED_NOW - (plan.posts - index) * 3000 - Math.floor(unit(seed, 7, index) * 2000)).toISOString(),
  };
}

/** Target post for child `childIndex` of stream `stream`, among posts that already exist.
 * HOT_SHARE of all children attach to post 0 (the hot relation); the rest favour recent posts. */
export function childTarget(plan: DatasetPlan, stream: number, childIndex: number, created: number): number {
  if (unit(plan.seed, stream, childIndex) < HOT_SHARE) return 0;
  return created - 1 - zipfRank(unit(plan.seed, stream + 1, childIndex), created);
}

/** Streaming corpus: profiles, follows, then interleaved posts/comments/reactions in source order. */
export function* generateEvents(plan: DatasetPlan): Generator<SyntheticEvent> {
  const { seed, actors } = plan;
  let seq = 0;
  const emit = (did: string, collection: string, rkey: string, record: Record<string, unknown>): SyntheticEvent => {
    seq++;
    return { did, collection, rkey, record, cid: `bafysynthetic${hash32(seed, 9, seq).toString(36)}x${seq.toString(36)}`,
      timeUs: (FIXED_NOW - 86_400_000) * 1000 + seq, seq };
  };
  for (let i = 0; i < actors; i++) {
    yield emit(actorDid(i), NSIDS.profile, "self", { $type: NSIDS.profile, displayName: `Person ${i}`, description: word(i) });
  }
  const createdAt = new Date(FIXED_NOW - 90 * 86_400_000).toISOString();
  for (let i = 1; i < actors; i++) {
    // Ring: every actor has exactly one "cold" follower.
    yield emit(actorDid(i), NSIDS.follow, "ring", { $type: NSIDS.follow, subject: actorDid(i - 1), createdAt });
    // Celebrity: a bounded set also follows the hot author (bounds feed fan-out per post).
    if (i >= 2 && i <= celebrityFollowers(actors) + 1) yield emit(actorDid(i), NSIDS.follow, "hot", { $type: NSIDS.follow, subject: actorDid(0), createdAt });
  }
  let posts = 0, comments = 0, reactions = 0;
  while (posts < plan.posts || comments < plan.comments || reactions < plan.reactions) {
    if (posts < plan.posts) {
      yield emit(actorDid(postAuthor(plan, posts)), NSIDS.post, `p${posts}`, postRecord(plan, posts));
      posts++;
    }
    if (comments < plan.comments) {
      const target = childTarget(plan, 20, comments, posts);
      yield emit(actorDid(zipfRank(unit(seed, 22, comments), actors)), NSIDS.comment, `c${comments}`, {
        $type: NSIDS.comment, subject: { uri: postUri(plan, target) }, text: `${word(comments % VOCABULARY)} reply ${comments}`,
        createdAt: new Date(FIXED_NOW - (plan.comments - comments) * 3000).toISOString(),
      });
      comments++;
    }
    const share = posts >= plan.posts ? plan.reactions - reactions : Math.min(plan.reactions - reactions, Math.ceil(plan.reactions / plan.posts));
    for (let r = 0; r < share; r++) {
      const target = childTarget(plan, 30, reactions, posts);
      yield emit(actorDid(zipfRank(unit(seed, 32, reactions), actors)), NSIDS.reaction, `r${reactions}`, {
        $type: NSIDS.reaction, subject: { uri: postUri(plan, target) }, kind: weighted(KINDS, unit(seed, 33, reactions)),
        createdAt: new Date(FIXED_NOW - (plan.reactions - reactions) * 1000).toISOString(),
      });
      reactions++;
    }
  }
}

/** Order-sensitive digest of the corpus, used to prove two runs saw identical data. */
export function createDigest() {
  const hash = createHash("sha256");
  return {
    add(event: SyntheticEvent) { hash.update(`${event.did}/${event.collection}/${event.rkey}|${event.cid}|${JSON.stringify(event.record)}\n`); },
    done() { return hash.digest("hex").slice(0, 32); },
  };
}
