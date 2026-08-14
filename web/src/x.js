/**
 * A thin X API v2 client on fetch, with rate-limit awareness.
 *
 * Workers can't sleep out a 15-minute quota window, so a 429 surfaces as a
 * RateLimitError carrying the reset time; callers stop and resume later (the
 * ledger makes resuming cheap).
 */

import { authorizationHeader } from "./oauth.js";

const API_ROOT = "https://api.x.com/2";
const USER_AGENT = "honker/0.2 (+https://github.com/ganso73/honker)";

// Tweet fields honker needs to make a decision. `public_metrics` carries
// like_count, which is the whole point of the threshold.
const TWEET_FIELDS =
  "created_at,public_metrics,referenced_tweets,in_reply_to_user_id,attachments";

export const CRED_ENV_VARS = {
  consumerKey: "X_API_KEY",
  consumerSecret: "X_API_SECRET",
  accessToken: "X_ACCESS_TOKEN",
  accessTokenSecret: "X_ACCESS_TOKEN_SECRET",
};

export class XApiError extends Error {
  constructor(status, body, url) {
    super(`HTTP ${status} from ${url}: ${String(body).slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

export class RateLimitError extends Error {
  constructor(resetAt) {
    const when = resetAt ? new Date(resetAt).toISOString() : "unknown";
    super(`rate limited by X; quota resets at ${when}`);
    this.resetAt = resetAt ?? null;
  }
}

export function missingCredentials(env) {
  return Object.values(CRED_ENV_VARS).filter((name) => !String(env[name] || "").trim());
}

export function credentialsFromEnv(env) {
  const missing = missingCredentials(env);
  if (missing.length) {
    throw new Error(
      `missing X API credentials: ${missing.join(", ")}. ` +
        "Set each one with: npx wrangler secret put <NAME>",
    );
  }
  return Object.fromEntries(
    Object.entries(CRED_ENV_VARS).map(([field, name]) => [field, env[name].trim()]),
  );
}

export function normalizeApiTweet(raw) {
  const metrics = raw.public_metrics || {};
  const referenced = raw.referenced_tweets || [];
  return {
    id: String(raw.id),
    createdAt: new Date(raw.created_at).toISOString(),
    likeCount: Number(metrics.like_count) || 0,
    retweetCount: Number(metrics.retweet_count) || 0,
    text: raw.text || "",
    isRetweet: referenced.some((r) => r.type === "retweeted"),
    inReplyToUserId: raw.in_reply_to_user_id ? String(raw.in_reply_to_user_id) : null,
    hasMedia: Boolean(raw.attachments?.media_keys?.length),
    origin: "api",
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class XClient {
  constructor(creds) {
    this.creds = creds;
  }

  async request(method, path, { query = {}, body } = {}) {
    const url = API_ROOT + path;
    const search = new URLSearchParams(query).toString();

    for (let attempt = 1; ; attempt++) {
      const headers = {
        authorization: await authorizationHeader(method, url, this.creds, query),
        "user-agent": USER_AGENT,
      };
      if (body !== undefined) headers["content-type"] = "application/json";

      let response;
      try {
        response = await fetch(url + (search ? `?${search}` : ""), {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (err) {
        if (attempt >= 3) throw err;
        await sleep(1000 * attempt);
        continue;
      }

      if (response.status === 429) {
        const reset = Number(response.headers.get("x-rate-limit-reset"));
        throw new RateLimitError(reset ? reset * 1000 : Date.now() + 60_000);
      }
      if (response.status >= 500 && attempt < 3) {
        await sleep(1000 * attempt);
        continue;
      }

      const text = await response.text();
      if (!response.ok) throw new XApiError(response.status, text, url);
      return text ? JSON.parse(text) : {};
    }
  }

  /** The authenticated user, including their pinned tweet id. */
  async me() {
    const payload = await this.request("GET", "/users/me", {
      query: { "user.fields": "pinned_tweet_id,username" },
    });
    const data = payload.data || {};
    return {
      id: data.id ? String(data.id) : null,
      username: data.username || null,
      pinnedTweetId: data.pinned_tweet_id ? String(data.pinned_tweet_id) : null,
    };
  }

  /**
   * Read up to `maxPages` pages of the user's timeline, newest first.
   * X caps this endpoint at roughly the most recent 3,200 tweets regardless
   * of paging, which is why the archive source exists.
   */
  async timeline(userId, maxPages) {
    const tweets = [];
    let token = null;
    for (let page = 0; page < maxPages; page++) {
      const query = { max_results: "100", "tweet.fields": TWEET_FIELDS };
      if (token) query.pagination_token = token;
      const payload = await this.request("GET", `/users/${userId}/tweets`, { query });
      for (const raw of payload.data || []) tweets.push(normalizeApiTweet(raw));
      token = payload.meta?.next_token;
      if (!token) break;
    }
    return tweets;
  }

  /** Delete one tweet. Already-gone tweets count as success, not failure. */
  async deleteTweet(tweetId) {
    try {
      const payload = await this.request("DELETE", `/tweets/${tweetId}`);
      const deleted = Boolean(payload.data?.deleted);
      return { deleted, note: deleted ? "" : "API reported no deletion" };
    } catch (err) {
      if (err instanceof XApiError && (err.status === 403 || err.status === 404)) {
        return { deleted: true, note: "already gone or not deletable" };
      }
      throw err;
    }
  }
}
