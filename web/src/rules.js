/**
 * Deciding which tweets to delete. Same semantics as the Python CLI, held to
 * the same boundary tests:
 *
 *  * `likeThreshold` is *strictly below*. A threshold of 10 deletes tweets
 *    with 0-9 likes and keeps a tweet sitting on exactly 10.
 *  * `before` is *strictly before*. "2024-01-01" deletes up to
 *    2023-12-31T23:59:59Z and keeps anything posted on Jan 1 itself.
 *
 * Both conditions must hold. Protections are checked after the criteria and
 * any single one is enough to spare a tweet.
 */

const DAY_MS = 86_400_000;

export class ConfigError extends Error {}

export const DEFAULT_CONFIG = {
  likeThreshold: 10,
  before: "365d",
  keepIds: [],
  keepPatterns: [],
  keepPinned: true,
  keepMedia: false,
  keepReplies: false,
  keepThreads: false,
  includeRetweets: true,
  minAgeDays: 30,
  maxPages: 3,
  maxDeletions: 25,
  auto: { mode: "off" }, // off | dry-run | delete
};

/** Accept "2024-01-01", a full ISO timestamp, or "<N>d" for N days ago.
 *  Everything without an explicit zone is read as UTC. */
export function parseBefore(value, now = new Date()) {
  const text = String(value ?? "").trim();

  const relative = /^(\d+)d$/.exec(text);
  if (relative) return new Date(now.getTime() - Number(relative[1]) * DAY_MS);

  let iso = text;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) iso += "T00:00:00Z";
  else if (/T\d/.test(iso) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(iso)) iso += "Z";

  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new ConfigError(
      `could not read "${value}" as a date. Use YYYY-MM-DD, a full ISO ` +
        "timestamp, or a relative age like 365d.",
    );
  }
  return parsed;
}

/** Validate and clamp a config object, filling gaps from the defaults. */
export function normalizeConfig(raw = {}) {
  const config = { ...DEFAULT_CONFIG, ...raw, auto: { ...DEFAULT_CONFIG.auto, ...(raw.auto || {}) } };

  config.likeThreshold = Math.trunc(Number(config.likeThreshold));
  if (!Number.isFinite(config.likeThreshold) || config.likeThreshold < 0) {
    throw new ConfigError("likeThreshold must be a non-negative integer");
  }
  parseBefore(config.before); // throws on nonsense

  config.keepIds = [...new Set((config.keepIds || []).map(String).filter(Boolean))];
  config.keepPatterns = (config.keepPatterns || []).map(String).filter(Boolean);
  for (const pattern of config.keepPatterns) {
    try {
      new RegExp(pattern, "iu");
    } catch {
      throw new ConfigError(`keep pattern is not a valid regex: ${pattern}`);
    }
  }

  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Math.trunc(Number(n) || lo)));
  config.minAgeDays = clamp(config.minAgeDays, 0, 36_500);
  config.maxPages = clamp(config.maxPages, 1, 10);
  config.maxDeletions = clamp(config.maxDeletions, 1, 500);

  for (const flag of ["keepPinned", "keepMedia", "keepReplies", "keepThreads", "includeRetweets"]) {
    config[flag] = Boolean(config[flag]);
  }
  if (!["off", "dry-run", "delete"].includes(config.auto.mode)) {
    throw new ConfigError("auto.mode must be off, dry-run, or delete");
  }
  return config;
}

/** Compile a config plus account context into an executable policy. */
export function buildPolicy(config, account = {}, now = new Date()) {
  return {
    likeThreshold: config.likeThreshold,
    before: parseBefore(config.before, now),
    keepIds: new Set((config.keepIds || []).map(String)),
    keepPatterns: (config.keepPatterns || []).map((p) => new RegExp(p, "iu")),
    keepPinned: config.keepPinned !== false,
    keepMedia: Boolean(config.keepMedia),
    keepReplies: Boolean(config.keepReplies),
    keepThreads: Boolean(config.keepThreads),
    includeRetweets: config.includeRetweets !== false,
    minAgeDays: Number(config.minAgeDays) || 0,
    pinnedTweetId: account.pinnedTweetId ? String(account.pinnedTweetId) : null,
    ownUserId: account.id ? String(account.id) : null,
  };
}

/** Judge one tweet. Returns { tweet, delete, reasons } where reasons lists
 *  everything that blocked deletion. */
export function evaluate(tweet, policy, now = new Date()) {
  const blockers = [];
  const created = new Date(tweet.createdAt);

  // --- criteria ---------------------------------------------------------
  if (tweet.likeCount >= policy.likeThreshold) {
    blockers.push(`has ${tweet.likeCount} likes (threshold is ${policy.likeThreshold})`);
  }
  if (created >= policy.before) {
    blockers.push(`posted ${created.toISOString().slice(0, 10)}, on or after the cutoff`);
  }

  // --- protections ------------------------------------------------------
  if (policy.keepIds.has(tweet.id)) blockers.push("on the keep list");
  if (policy.keepPinned && policy.pinnedTweetId && tweet.id === policy.pinnedTweetId) {
    blockers.push("pinned");
  }
  if (policy.keepMedia && tweet.hasMedia) blockers.push("has media");
  if (!policy.includeRetweets && tweet.isRetweet) blockers.push("is a retweet");
  if (policy.keepReplies && tweet.inReplyToUserId) blockers.push("is a reply");
  if (policy.keepThreads && policy.ownUserId && tweet.inReplyToUserId === policy.ownUserId) {
    blockers.push("part of your own thread");
  }
  if (policy.minAgeDays > 0 && created.getTime() > now.getTime() - policy.minAgeDays * DAY_MS) {
    blockers.push(`newer than the ${policy.minAgeDays}-day safety floor`);
  }
  for (const pattern of policy.keepPatterns) {
    if (pattern.test(tweet.text || "")) {
      blockers.push(`matches keep pattern /${pattern.source}/`);
      break;
    }
  }

  return { tweet, delete: blockers.length === 0, reasons: blockers };
}

/** Evaluate every tweet, oldest first so a capped run eats the oldest first. */
export function plan(tweets, policy, now = new Date()) {
  return tweets
    .map((tweet) => evaluate(tweet, policy, now))
    .sort((a, b) => new Date(a.tweet.createdAt) - new Date(b.tweet.createdAt));
}

/** Tally why the spared tweets were spared, for the "kept because" report. */
export function keptReasons(decisions) {
  const tally = {};
  for (const decision of decisions) {
    if (decision.delete) continue;
    for (const reason of decision.reasons) tally[reason] = (tally[reason] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(tally).sort(([, a], [, b]) => b - a));
}
