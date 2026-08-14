import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ConfigError,
  buildPolicy,
  evaluate,
  keptReasons,
  normalizeConfig,
  parseBefore,
  plan,
} from "../src/rules.js";

const tweet = (overrides = {}) => ({
  id: "1",
  createdAt: "2020-05-01T00:00:00Z",
  likeCount: 0,
  text: "",
  isRetweet: false,
  inReplyToUserId: null,
  hasMedia: false,
  ...overrides,
});

const policy = (overrides = {}, account = {}) =>
  buildPolicy(normalizeConfig({ likeThreshold: 10, before: "2024-01-01", minAgeDays: 0, ...overrides }), account);

// ---------------------------------------------------------------- criteria

test("like threshold is strictly below", () => {
  for (const [likes, expected] of [[0, true], [9, true], [10, false], [11, false]]) {
    assert.equal(evaluate(tweet({ likeCount: likes }), policy()).delete, expected, `likes=${likes}`);
  }
});

test("before is strictly before, in UTC", () => {
  for (const [when, expected] of [
    ["2023-12-31T23:59:59Z", true],
    ["2024-01-01T00:00:00Z", false],
    ["2024-01-01T00:00:01Z", false],
  ]) {
    assert.equal(evaluate(tweet({ createdAt: when }), policy()).delete, expected, when);
  }
});

test("both criteria must hold", () => {
  assert.equal(evaluate(tweet({ likeCount: 500 }), policy()).delete, false);
  assert.equal(evaluate(tweet({ createdAt: "2025-01-01T00:00:00Z" }), policy()).delete, false);
});

test("parseBefore accepts relative ages", () => {
  const now = new Date("2024-06-01T00:00:00Z");
  assert.equal(parseBefore("365d", now).toISOString(), "2023-06-02T00:00:00.000Z");
});

test("parseBefore rejects nonsense with a useful message", () => {
  assert.throws(() => parseBefore("soonish"), ConfigError);
  assert.throws(() => parseBefore("soonish"), /365d/);
});

// -------------------------------------------------------------- protections

test("keep ids win over criteria", () => {
  const decision = evaluate(tweet(), policy({ keepIds: ["1"] }));
  assert.equal(decision.delete, false);
  assert.match(decision.reasons.join(), /keep list/);
});

test("pinned tweet is protected by default and only by choice", () => {
  assert.equal(evaluate(tweet(), policy({}, { pinnedTweetId: "1" })).delete, false);
  assert.equal(evaluate(tweet(), policy({ keepPinned: false }, { pinnedTweetId: "1" })).delete, true);
});

test("media, retweet, and reply protections", () => {
  assert.equal(evaluate(tweet({ hasMedia: true }), policy({ keepMedia: true })).delete, false);
  assert.equal(evaluate(tweet({ isRetweet: true }), policy({ includeRetweets: false })).delete, false);
  assert.equal(evaluate(tweet({ isRetweet: true }), policy()).delete, true);
  assert.equal(evaluate(tweet({ inReplyToUserId: "999" }), policy({ keepReplies: true })).delete, false);
});

test("own-thread protection needs a known user id", () => {
  const reply = tweet({ inReplyToUserId: "me" });
  assert.equal(evaluate(reply, policy({ keepThreads: true }, { id: "me" })).delete, false);
  assert.equal(evaluate(reply, policy({ keepThreads: true })).delete, true);
  assert.equal(evaluate(tweet({ inReplyToUserId: "999" }), policy({ keepThreads: true }, { id: "me" })).delete, true);
});

test("keep patterns are case-insensitive", () => {
  const spared = policy({ keepPatterns: ["\\bwedding\\b"] });
  assert.equal(evaluate(tweet({ text: "our Wedding day" }), spared).delete, false);
  assert.equal(evaluate(tweet({ text: "a normal honk" }), spared).delete, true);
});

test("min-age safety floor", () => {
  const now = new Date("2024-06-01T00:00:00Z");
  const p = buildPolicy(
    normalizeConfig({ likeThreshold: 10, before: "2025-01-01", minAgeDays: 30 }),
    {},
    now,
  );
  assert.equal(evaluate(tweet({ createdAt: "2024-05-22T00:00:00Z" }), p, now).delete, false);
  assert.equal(evaluate(tweet({ createdAt: "2024-03-01T00:00:00Z" }), p, now).delete, true);
});

// ----------------------------------------------------------------- planning

test("plan is oldest first so caps take the oldest", () => {
  const tweets = [
    tweet({ id: "new", createdAt: "2023-12-01T00:00:00Z" }),
    tweet({ id: "old", createdAt: "2015-01-01T00:00:00Z" }),
    tweet({ id: "mid", createdAt: "2019-06-01T00:00:00Z" }),
  ];
  assert.deepEqual(plan(tweets, policy()).map((d) => d.tweet.id), ["old", "mid", "new"]);
});

test("keptReasons tallies every blocking reason", () => {
  const decisions = plan(
    [tweet({ likeCount: 99 }), tweet({ id: "2", likeCount: 500 }), tweet({ id: "3" })],
    policy(),
  );
  const tally = keptReasons(decisions);
  assert.equal(Object.values(tally).reduce((a, b) => a + b, 0), 2);
});

// ------------------------------------------------------------------- config

test("normalizeConfig fills defaults and clamps", () => {
  const config = normalizeConfig({ likeThreshold: 5, before: "100d", maxPages: 99, maxDeletions: 0 });
  assert.equal(config.maxPages, 10);
  assert.equal(config.maxDeletions, 1);
  assert.equal(config.auto.mode, "off");
  assert.equal(config.keepPinned, true);
});

test("normalizeConfig rejects bad values", () => {
  assert.throws(() => normalizeConfig({ likeThreshold: -1, before: "2024-01-01" }), ConfigError);
  assert.throws(() => normalizeConfig({ likeThreshold: 5, before: "whenever" }), ConfigError);
  assert.throws(() => normalizeConfig({ likeThreshold: 5, before: "1d", keepPatterns: ["("] }), ConfigError);
  assert.throws(
    () => normalizeConfig({ likeThreshold: 5, before: "1d", auto: { mode: "yolo" } }),
    ConfigError,
  );
});
