/**
 * End-to-end tests of the Worker's fetch handler with an in-memory KV and a
 * stubbed X API. These lock down the safety guarantees: no API without login,
 * previews delete nothing, deletion respects protections and the ledger, and
 * the cron does nothing until armed.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";

// ------------------------------------------------------------- test doubles

class FakeKV {
  constructor() {
    this.store = new Map();
  }
  async get(key, type) {
    const value = this.store.get(key);
    if (value === undefined) return null;
    return type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) {
    this.store.set(key, String(value));
  }
  async list({ prefix = "" } = {}) {
    const keys = [...this.store.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((name) => ({ name }));
    return { keys };
  }
}

const deletedIds = [];
const realFetch = globalThis.fetch;

function stubXApi() {
  globalThis.fetch = async (url, options = {}) => {
    const { pathname } = new URL(url);
    if (pathname === "/2/users/me") {
      return Response.json({
        data: { id: "me", username: "goose", pinned_tweet_id: "4" },
      });
    }
    if (/^\/2\/users\/me\/tweets$/.test(pathname)) {
      return Response.json({ data: [], meta: {} });
    }
    const del = /^\/2\/tweets\/(\d+)$/.exec(pathname);
    if (del && options.method === "DELETE") {
      deletedIds.push(del[1]);
      return Response.json({ data: { deleted: true } });
    }
    throw new Error(`unexpected fetch: ${options.method || "GET"} ${url}`);
  };
}

let env;

beforeEach(() => {
  deletedIds.length = 0;
  stubXApi();
  env = {
    STATE: new FakeKV(),
    ADMIN_PASSWORD: "honk-honk",
    X_API_KEY: "k",
    X_API_SECRET: "s",
    X_ACCESS_TOKEN: "t",
    X_ACCESS_TOKEN_SECRET: "ts",
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

async function call(path, { method = "GET", body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const request = new Request(`https://honker.example${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await worker.fetch(request, env);
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    setCookie: response.headers.get("set-cookie"),
    raw: text,
  };
}

async function login() {
  const result = await call("/api/login", { method: "POST", body: { password: "honk-honk" } });
  assert.equal(result.status, 200);
  return result.setCookie.split(";")[0];
}

const archiveTweet = (id, overrides = {}) => ({
  id,
  createdAt: "2019-11-27T17:53:00Z",
  likeCount: 0,
  text: `honk ${id}`,
  origin: "archive",
  ...overrides,
});

const CRITERIA = { likeThreshold: 10, before: "2024-01-01", minAgeDays: 0 };

// -------------------------------------------------------------------- auth

test("everything but login is locked without a session", async () => {
  for (const [path, options] of [
    ["/api/status", {}],
    ["/api/config", {}],
    ["/api/plan", { method: "POST", body: {} }],
    ["/api/delete", { method: "POST", body: { tweets: [archiveTweet("1")] } }],
    ["/api/ledger.jsonl", {}],
  ]) {
    assert.equal((await call(path, options)).status, 401, path);
  }
  assert.equal(deletedIds.length, 0);
});

test("wrong password is rejected; right password sets a cookie that works", async () => {
  const bad = await call("/api/login", { method: "POST", body: { password: "duck" } });
  assert.equal(bad.status, 401);

  const cookie = await login();
  assert.match(cookie, /honker_session=/);
  assert.equal((await call("/api/status", { cookie })).status, 200);
});

test("a tampered cookie does not pass", async () => {
  const cookie = await login();
  const forged = cookie.replace(/\.(\w)/, ".f");
  assert.equal((await call("/api/status", { cookie: forged })).status, 401);
});

test("without ADMIN_PASSWORD the site fails closed", async () => {
  delete env.ADMIN_PASSWORD;
  const result = await call("/api/login", { method: "POST", body: { password: "" } });
  assert.equal(result.status, 503);
  assert.match(result.body.error, /ADMIN_PASSWORD/);
});

test("json content type is required on writes", async () => {
  const cookie = await login();
  const request = new Request("https://honker.example/api/delete", {
    method: "POST",
    headers: { cookie, "content-type": "text/plain" },
    body: "{}",
  });
  assert.equal((await worker.fetch(request, env)).status, 415);
});

// -------------------------------------------------------------- plan/delete

test("archive plan applies criteria and deletes nothing", async () => {
  const cookie = await login();
  await call("/api/config", { method: "PUT", cookie, body: CRITERIA });

  const plan = await call("/api/plan", {
    method: "POST",
    cookie,
    body: {
      source: "archive",
      tweets: [
        archiveTweet("1"),
        archiveTweet("2", { likeCount: 500 }),
        archiveTweet("3", { createdAt: "2025-01-01T00:00:00Z" }),
      ],
    },
  });
  assert.equal(plan.status, 200);
  assert.equal(plan.body.examined, 3);
  assert.deepEqual(plan.body.doomed.map((t) => t.id), ["1"]);
  assert.equal(deletedIds.length, 0); // planning never deletes
});

test("delete honors ledger, keep list, and pinned protection", async () => {
  const cookie = await login();
  await call("/api/config", { method: "PUT", cookie, body: { ...CRITERIA, keepIds: ["2"] } });
  await call("/api/status?refresh=1", { cookie }); // caches account with pinned id 4

  const result = await call("/api/delete", {
    method: "POST",
    cookie,
    body: { tweets: [archiveTweet("1"), archiveTweet("2"), archiveTweet("4")], runId: "run-A" },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.deleted, ["1"]);
  assert.equal(result.body.skipped.length, 2); // keep list + pinned
  assert.deepEqual(deletedIds, ["1"]);

  // A repeat attempt is stopped by the ledger, not another API call.
  const again = await call("/api/delete", {
    method: "POST",
    cookie,
    body: { tweets: [archiveTweet("1")], runId: "run-A" },
  });
  assert.deepEqual(again.body.deleted, []);
  assert.deepEqual(deletedIds, ["1"]);
});

test("oversized delete batches are refused", async () => {
  const cookie = await login();
  const tweets = Array.from({ length: 26 }, (_, i) => archiveTweet(String(i)));
  const result = await call("/api/delete", { method: "POST", cookie, body: { tweets } });
  assert.equal(result.status, 400);
});

test("runs and the ledger download reflect what happened", async () => {
  const cookie = await login();
  await call("/api/config", { method: "PUT", cookie, body: CRITERIA });
  await call("/api/delete", {
    method: "POST",
    cookie,
    body: { tweets: [archiveTweet("1")], runId: "run-B" },
  });

  const runs = await call("/api/runs", { cookie });
  assert.equal(runs.body.length, 1);
  assert.equal(runs.body[0].deletedCount, 1);
  assert.equal(runs.body[0].trigger, "manual");

  const ledger = await call("/api/ledger.jsonl", { cookie });
  const entries = ledger.raw.trim().split("\n").map(JSON.parse);
  assert.equal(entries[0].id, "1");
  assert.equal(entries[0].text, "honk 1"); // the private ledger keeps the text
});

// -------------------------------------------------------------------- cron

test("cron does nothing while automation is off", async () => {
  let waited;
  await worker.scheduled({}, env, { waitUntil: (p) => (waited = p) });
  await waited;
  assert.equal(deletedIds.length, 0);
  assert.equal((await env.STATE.list({ prefix: "runs:" })).keys.length, 0);
});

test("cron in dry-run mode reports without deleting", async () => {
  const cookie = await login();
  await call("/api/config", {
    method: "PUT",
    cookie,
    body: { ...CRITERIA, auto: { mode: "dry-run" } },
  });
  let waited;
  await worker.scheduled({}, env, { waitUntil: (p) => (waited = p) });
  await waited;
  assert.equal(deletedIds.length, 0);
  const runs = (await call("/api/runs", { cookie })).body;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].mode, "dry-run");
  assert.equal(runs[0].trigger, "cron");
});
