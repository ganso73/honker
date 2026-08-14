/**
 * honker's Worker: JSON API + scheduled purges. The UI itself is served as
 * static assets by the platform; only /api/* reaches this code.
 *
 * Nothing is deleted except through POST /api/delete (after an explicit typed
 * confirmation in the UI) or a cron firing while auto.mode is "delete" —
 * which the UI keeps set to "off" until you arm it.
 */

import {
  ConfigError,
  DEFAULT_CONFIG,
  buildPolicy,
  keptReasons,
  normalizeConfig,
  plan,
} from "./rules.js";
import {
  RateLimitError,
  XApiError,
  XClient,
  credentialsFromEnv,
  missingCredentials,
} from "./x.js";
import {
  appendToRun,
  allRunEntries,
  getLedger,
  listRuns,
  putRun,
  saveLedger,
} from "./ledger.js";
import { CLEAR_COOKIE, checkPassword, isAuthed, issueCookie } from "./session.js";

const MAX_DELETE_BATCH = 25;
const ACCOUNT_TTL_MS = 24 * 3600 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      // Assets are matched before the Worker runs; anything that lands here
      // is an unknown path.
      return Response.redirect(new URL("/", url).toString(), 302);
    }
    try {
      return await route(request, env, url);
    } catch (err) {
      if (err instanceof ConfigError) return json({ error: err.message }, 400);
      if (err instanceof RateLimitError) {
        return json({ error: err.message, resetAt: err.resetAt }, 429);
      }
      if (err instanceof XApiError) {
        return json({ error: `the X API answered ${err.status}`, detail: String(err.body).slice(0, 300) }, 502);
      }
      console.error("unhandled", err);
      return json({ error: "internal error" }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  },
};

// ------------------------------------------------------------------ router

async function route(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/session" && method === "GET") {
    return json({ authed: await isAuthed(request, env), passwordSet: Boolean(env.ADMIN_PASSWORD) });
  }
  if (path === "/api/login" && method === "POST") return login(request, env);
  if (path === "/api/logout" && method === "POST") {
    return json({ ok: true }, 200, { "set-cookie": CLEAR_COOKIE });
  }

  // Everything below is gated.
  if (!(await isAuthed(request, env))) return json({ error: "not signed in" }, 401);
  if (["POST", "PUT"].includes(method)) {
    // Cheap CSRF backstop on top of SameSite=Strict: cross-site form posts
    // cannot carry this content type.
    const type = request.headers.get("content-type") || "";
    if (!type.includes("application/json")) return json({ error: "expected application/json" }, 415);
  }

  if (path === "/api/status" && method === "GET") return status(request, env, url);
  if (path === "/api/config" && method === "GET") return json(await loadConfig(env));
  if (path === "/api/config" && method === "PUT") return saveConfig(request, env);
  if (path === "/api/plan" && method === "POST") return planRun(request, env);
  if (path === "/api/delete" && method === "POST") return deleteRun(request, env);
  if (path === "/api/runs" && method === "GET") return json(await listRuns(env));
  if (path === "/api/ledger.jsonl" && method === "GET") return ledgerDownload(env);

  return json({ error: "not found" }, 404);
}

async function login(request, env) {
  if (!env.ADMIN_PASSWORD) {
    return json(
      { error: "No password is set yet. Run: npx wrangler secret put ADMIN_PASSWORD" },
      503,
    );
  }
  const { password } = await request.json().catch(() => ({}));
  if (typeof password !== "string" || !(await checkPassword(env, password))) {
    await sleep(400); // blunt the edge of online guessing
    return json({ error: "wrong password" }, 401);
  }
  return json({ ok: true }, 200, { "set-cookie": await issueCookie(env) });
}

// ------------------------------------------------------------------ config

async function loadConfig(env) {
  const stored = await env.STATE.get("config", "json");
  try {
    return normalizeConfig(stored || {});
  } catch {
    return { ...DEFAULT_CONFIG }; // a corrupt stored config never bricks the UI
  }
}

async function saveConfig(request, env) {
  const config = normalizeConfig(await request.json());
  await env.STATE.put("config", JSON.stringify(config));
  return json(config);
}

// ------------------------------------------------------------------ status

async function cachedAccount(env, { refresh = false } = {}) {
  let account = await env.STATE.get("account", "json");
  const stale = !account || Date.now() - (account.fetchedAt || 0) > ACCOUNT_TTL_MS;
  if ((refresh || stale) && missingCredentials(env).length === 0) {
    const fresh = await new XClient(credentialsFromEnv(env)).me();
    account = { ...fresh, fetchedAt: Date.now() };
    await env.STATE.put("account", JSON.stringify(account));
  }
  return account;
}

async function status(request, env, url) {
  const missing = missingCredentials(env);
  let account = null;
  let accountError = null;
  try {
    account = await cachedAccount(env, { refresh: url.searchParams.get("refresh") === "1" });
  } catch (err) {
    accountError =
      err instanceof XApiError && err.status === 401
        ? "X rejected the credentials (401). Check the four secrets — and remember the access token must be regenerated after enabling Read and Write."
        : err.message;
  }
  const [config, ledger] = await Promise.all([loadConfig(env), getLedger(env)]);
  return json({
    account,
    accountError,
    missingSecrets: missing,
    config,
    ledgerCount: ledger.size,
    cronSchedule: env.CRON_LABEL || "Sundays at 04:17 UTC",
  });
}

// -------------------------------------------------------------------- plan

function sanitizeTweet(raw) {
  if (!raw || raw.id == null) return null;
  const createdAt = new Date(raw.createdAt);
  if (Number.isNaN(createdAt.getTime())) return null;
  return {
    id: String(raw.id),
    createdAt: createdAt.toISOString(),
    likeCount: Math.max(0, Number(raw.likeCount) || 0),
    retweetCount: Math.max(0, Number(raw.retweetCount) || 0),
    text: String(raw.text || "").slice(0, 500),
    isRetweet: Boolean(raw.isRetweet),
    inReplyToUserId: raw.inReplyToUserId ? String(raw.inReplyToUserId) : null,
    hasMedia: Boolean(raw.hasMedia),
    origin: raw.origin === "archive" ? "archive" : "api",
  };
}

async function planRun(request, env) {
  const body = await request.json();
  const config = await loadConfig(env);

  let account = null;
  let tweets;
  let offlineNote = null;

  if (body.source === "archive") {
    tweets = (body.tweets || []).map(sanitizeTweet).filter(Boolean);
    try {
      account = await cachedAccount(env);
    } catch {
      /* planning works without credentials */
    }
    if (!account) {
      offlineNote =
        "Planning without account context: pinned-tweet and own-thread protection can't apply.";
    }
  } else {
    account = await cachedAccount(env, { refresh: true });
    if (!account) throw new ConfigError("X credentials are not configured yet");
    tweets = await new XClient(credentialsFromEnv(env)).timeline(account.id, config.maxPages);
  }

  const ledger = await getLedger(env);
  const fresh = tweets.filter((t) => !ledger.has(t.id));
  const policy = buildPolicy(config, account || {});
  const decisions = plan(fresh, policy);
  const doomed = decisions.filter((d) => d.delete);

  return json({
    account,
    offlineNote,
    criteria: { likeThreshold: policy.likeThreshold, before: policy.before.toISOString() },
    examined: tweets.length,
    alreadyDeleted: tweets.length - fresh.length,
    matched: doomed.length,
    doomed: doomed.map(({ tweet }) => ({
      id: tweet.id,
      createdAt: tweet.createdAt,
      likeCount: tweet.likeCount,
      text: tweet.text.slice(0, 200),
      origin: tweet.origin,
    })),
    keptReasons: keptReasons(decisions),
  });
}

// ------------------------------------------------------------------ delete

async function deleteBatch(env, client, tweets, { runId, trigger, config, account }) {
  const ledger = await getLedger(env);
  const keepIds = new Set((config.keepIds || []).map(String));
  const pinned = config.keepPinned !== false ? account?.pinnedTweetId : null;

  const outcome = { deleted: [], failed: [], skipped: [], rateLimited: null };
  try {
    for (const tweet of tweets) {
      if (ledger.has(tweet.id)) {
        outcome.skipped.push({ id: tweet.id, reason: "already deleted" });
        continue;
      }
      if (keepIds.has(tweet.id) || (pinned && tweet.id === pinned)) {
        outcome.skipped.push({ id: tweet.id, reason: "protected" });
        continue;
      }
      try {
        const result = await client.deleteTweet(tweet.id);
        if (result.deleted) {
          ledger.add(tweet.id);
          outcome.deleted.push({
            id: tweet.id,
            createdAt: tweet.createdAt,
            deletedAt: new Date().toISOString(),
            likeCount: tweet.likeCount,
            text: tweet.text,
            note: result.note || undefined,
          });
        } else {
          outcome.failed.push({ id: tweet.id, reason: result.note });
        }
      } catch (err) {
        if (err instanceof RateLimitError) {
          outcome.rateLimited = { resetAt: err.resetAt, message: err.message };
          break;
        }
        if (err instanceof XApiError) {
          outcome.failed.push({ id: tweet.id, reason: `HTTP ${err.status}` });
          continue;
        }
        throw err;
      }
    }
  } finally {
    // Persist whatever happened, even on an unexpected throw mid-batch.
    await saveLedger(env, ledger);
    await appendToRun(env, runId, {
      trigger,
      mode: "delete",
      criteria: { likeThreshold: config.likeThreshold, before: config.before },
      deleted: outcome.deleted,
      failed: outcome.failed.length,
      skipped: outcome.skipped.length,
      rateLimited: outcome.rateLimited,
    });
  }
  return outcome;
}

async function deleteRun(request, env) {
  const body = await request.json();
  const tweets = (body.tweets || []).map(sanitizeTweet).filter(Boolean);
  if (!tweets.length) return json({ error: "no tweets given" }, 400);
  if (tweets.length > MAX_DELETE_BATCH) {
    return json({ error: `send at most ${MAX_DELETE_BATCH} tweets per request` }, 400);
  }

  const config = await loadConfig(env);
  const client = new XClient(credentialsFromEnv(env));
  const account = await cachedAccount(env).catch(() => null);
  const runId = typeof body.runId === "string" && body.runId ? body.runId.slice(0, 64) : new Date().toISOString();

  const outcome = await deleteBatch(env, client, tweets, {
    runId,
    trigger: "manual",
    config,
    account,
  });
  return json({
    runId,
    deleted: outcome.deleted.map((e) => e.id),
    failed: outcome.failed,
    skipped: outcome.skipped,
    rateLimited: outcome.rateLimited,
  });
}

// ------------------------------------------------------------------ ledger

async function ledgerDownload(env) {
  const entries = await allRunEntries(env);
  const body = entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length ? "\n" : "");
  return new Response(body, {
    headers: {
      "content-type": "application/x-ndjson",
      "content-disposition": 'attachment; filename="honker-ledger.jsonl"',
      "cache-control": "no-store",
    },
  });
}

// -------------------------------------------------------------------- cron

async function runScheduled(env) {
  const config = await loadConfig(env);
  const mode = config.auto?.mode || "off";
  if (mode === "off") return;

  const runId = new Date().toISOString();
  try {
    const client = new XClient(credentialsFromEnv(env));
    const account = await client.me();
    await env.STATE.put("account", JSON.stringify({ ...account, fetchedAt: Date.now() }));

    const tweets = await client.timeline(account.id, config.maxPages);
    const ledger = await getLedger(env);
    const fresh = tweets.filter((t) => !ledger.has(t.id));
    const decisions = plan(fresh, buildPolicy(config, account));
    const doomed = decisions.filter((d) => d.delete).map((d) => d.tweet);

    if (mode === "dry-run") {
      await putRun(env, runId, {
        startedAt: runId,
        finishedAt: new Date().toISOString(),
        trigger: "cron",
        mode: "dry-run",
        criteria: { likeThreshold: config.likeThreshold, before: config.before },
        examined: tweets.length,
        wouldDelete: doomed.length,
        sample: doomed.slice(0, 5).map((t) => ({ id: t.id, createdAt: t.createdAt, likeCount: t.likeCount })),
        deleted: [],
        failed: 0,
        skipped: 0,
      });
      return;
    }

    await deleteBatch(env, client, doomed.slice(0, config.maxDeletions), {
      runId,
      trigger: "cron",
      config,
      account,
    });
  } catch (err) {
    console.error("scheduled run failed", err);
    await putRun(env, runId, {
      startedAt: runId,
      finishedAt: new Date().toISOString(),
      trigger: "cron",
      mode,
      error: String(err?.message || err),
      deleted: [],
      failed: 0,
      skipped: 0,
    });
  }
}
