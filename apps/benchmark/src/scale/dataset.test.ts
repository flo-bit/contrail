import assert from "node:assert/strict";
import { test } from "node:test";
import { CATEGORIES, NSIDS, RARE_TERM, createDigest, generateEvents, planDataset, postUri, validateDataset, zipfRank } from "./dataset.ts";

function summarize(records: number, seed: number) {
  const plan = planDataset({ records, seed });
  const digest = createDigest();
  const byCollection: Record<string, number> = {};
  const uris = new Set<string>();
  const authors = new Map<string, number>();
  const children = new Map<string, number>();
  const categories: Record<string, number> = {};
  let rare = 0, previousSeq = 0;
  const postsSeen = new Set<string>();
  for (const event of generateEvents(plan)) {
    digest.add(event);
    assert.equal(event.seq, previousSeq + 1);
    previousSeq = event.seq;
    byCollection[event.collection] = (byCollection[event.collection] ?? 0) + 1;
    const uri = `at://${event.did}/${event.collection}/${event.rkey}`;
    assert.ok(!uris.has(uri), `duplicate ${uri}`);
    uris.add(uri);
    if (event.collection === NSIDS.post) {
      postsSeen.add(uri);
      authors.set(event.did, (authors.get(event.did) ?? 0) + 1);
      const category = event.record.category as string;
      categories[category] = (categories[category] ?? 0) + 1;
      if ((event.record.text as string).includes(RARE_TERM)) rare++;
    }
    if (event.collection === NSIDS.comment || event.collection === NSIDS.reaction) {
      const target = (event.record.subject as { uri: string }).uri;
      assert.ok(postsSeen.has(target), "children only reference posts that already exist");
      children.set(target, (children.get(target) ?? 0) + 1);
    }
  }
  return { plan, digest: digest.done(), byCollection, authors, children, categories, rare, total: previousSeq };
}

test("corpus is deterministic and exactly sized", () => {
  const a = summarize(5_000, 42), b = summarize(5_000, 42), c = summarize(5_000, 43);
  assert.equal(a.digest, b.digest);
  assert.notEqual(a.digest, c.digest);
  assert.equal(a.total, 5_000);
  const { plan, byCollection } = a;
  assert.deepEqual(byCollection, {
    [NSIDS.profile]: plan.profiles, [NSIDS.follow]: plan.follows, [NSIDS.post]: plan.posts,
    [NSIDS.comment]: plan.comments, [NSIDS.reaction]: plan.reactions,
  });
  assert.equal(plan.profiles + plan.follows + plan.posts + plan.comments + plan.reactions, 5_000);
});

test("corpus is skewed: hot author, hot relation, rare category and term", () => {
  const { plan, authors, children, categories, rare } = summarize(20_000, 42);
  const hotAuthor = Math.max(...authors.values());
  assert.ok(hotAuthor > plan.posts * 0.05, `hot author share ${hotAuthor}/${plan.posts}`);
  assert.ok([...authors.values()].filter((n) => n === 1).length > 10, "long tail of single-post authors");
  const hot = children.get(postUri(plan, 0))!;
  const total = plan.comments + plan.reactions;
  assert.ok(hot > total * 0.1 && hot < total * 0.25, `hot post children ${hot}/${total}`);
  assert.ok(plan.posts - children.size > plan.posts * 0.02, `cold posts without children ${plan.posts - children.size}/${plan.posts}`);
  assert.ok(categories.notes! > categories.photos! && categories.photos! > categories.links!);
  assert.ok(categories.rare! > 0 && categories.rare! < plan.posts * 0.02);
  assert.ok(CATEGORIES.every(([name]) => categories[name]! > 0));
  assert.ok(rare > 0 && rare < plan.posts * 0.01);
});

test("helpers validate input", () => {
  assert.throws(() => validateDataset({ records: 10, seed: 1 }));
  assert.throws(() => validateDataset({ records: 1000, seed: -1 }));
  assert.equal(zipfRank(0, 100), 0);
  assert.ok(zipfRank(0.999999, 100) >= 98 && zipfRank(1, 100) === 99);
});
