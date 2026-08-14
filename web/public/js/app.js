/**
 * honker's UI. No framework — state lives in a couple of module-level
 * variables and the DOM is updated directly.
 */

import { loadArchive } from "./archive.js";

const $ = (sel) => document.querySelector(sel);
const DELETE_BATCH = 25;

let archiveTweets = null; // parsed locally, never uploaded wholesale
let currentPlan = null;

// ------------------------------------------------------------------- api

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: options.body ? { "content-type": "application/json" } : {},
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (response.status === 401 && path !== "/api/login") {
    showLogin();
    throw new Error("signed out");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data.error || `HTTP ${response.status}`);
    err.status = response.status;
    err.resetAt = data.resetAt;
    throw err;
  }
  return data;
}

function toast(message, kind = "info") {
  const el = $("#toast");
  el.textContent = message;
  el.className = kind;
  el.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => (el.hidden = true), 5000);
}

const escapeless = (el, text) => {
  el.textContent = text; // textContent everywhere: tweet text is untrusted
};

// ------------------------------------------------------------------ views

function showLogin() {
  $("#login-view").hidden = false;
  $("#app-view").hidden = true;
  $("#login-password").focus();
}

async function showApp() {
  $("#login-view").hidden = true;
  $("#app-view").hidden = false;
  await refreshStatus();
  await refreshRuns();
}

async function refreshStatus(refresh = false) {
  const status = await api(`/api/status${refresh ? "?refresh=1" : ""}`);

  const chip = $("#account-chip");
  if (status.account?.username) {
    escapeless(chip, `@${status.account.username}`);
    chip.hidden = false;
  }

  const banner = $("#setup-banner");
  if (status.missingSecrets?.length) {
    escapeless(
      banner,
      `X credentials are not configured yet — set ${status.missingSecrets.join(", ")} with ` +
        `"npx wrangler secret put <NAME>". Archive previews work without them; deleting doesn't.`,
    );
    banner.hidden = false;
  } else if (status.accountError) {
    escapeless(banner, status.accountError);
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }

  $("#ledger-count").textContent = String(status.ledgerCount ?? 0);
  $("#cron-schedule").textContent = status.cronSchedule;
  fillForm(status.config);
}

// ----------------------------------------------------------------- config

function fillForm(config) {
  $("#like-threshold").value = config.likeThreshold;
  const relative = /^(\d+)d$/.exec(config.before || "");
  $("#before-mode").value = relative ? "relative" : "date";
  if (relative) $("#before-days").value = relative[1];
  else $("#before-date").value = String(config.before).slice(0, 10);
  syncBeforeMode();

  $("#keep-pinned").checked = config.keepPinned;
  $("#keep-media").checked = config.keepMedia;
  $("#keep-replies").checked = config.keepReplies;
  $("#keep-threads").checked = config.keepThreads;
  $("#include-retweets").checked = config.includeRetweets;
  $("#min-age").value = config.minAgeDays;
  $("#keep-ids").value = (config.keepIds || []).join("\n");
  $("#keep-patterns").value = (config.keepPatterns || []).join("\n");

  $("#max-pages").value = config.maxPages;
  $("#pages-note").textContent = config.maxPages;
  $("#max-deletions").value = config.maxDeletions;
  const mode = config.auto?.mode || "off";
  for (const radio of document.querySelectorAll('input[name="auto-mode"]')) {
    radio.checked = radio.value === mode;
  }
}

function gatherConfig() {
  const lines = (sel) => $(sel).value.split("\n").map((s) => s.trim()).filter(Boolean);
  const before =
    $("#before-mode").value === "relative"
      ? `${Math.max(1, Number($("#before-days").value) || 365)}d`
      : $("#before-date").value;
  if (!before) throw new Error("pick a cutoff date first");
  return {
    likeThreshold: Number($("#like-threshold").value),
    before,
    keepPinned: $("#keep-pinned").checked,
    keepMedia: $("#keep-media").checked,
    keepReplies: $("#keep-replies").checked,
    keepThreads: $("#keep-threads").checked,
    includeRetweets: $("#include-retweets").checked,
    minAgeDays: Number($("#min-age").value) || 0,
    keepIds: lines("#keep-ids"),
    keepPatterns: lines("#keep-patterns"),
    maxPages: Number($("#max-pages").value) || 3,
    maxDeletions: Number($("#max-deletions").value) || 25,
    auto: { mode: document.querySelector('input[name="auto-mode"]:checked')?.value || "off" },
  };
}

function syncBeforeMode() {
  const relative = $("#before-mode").value === "relative";
  $("#before-days-field").hidden = !relative;
  $("#before-date-field").hidden = relative;
}

async function saveConfig(noteSel) {
  const config = await api("/api/config", { method: "PUT", body: gatherConfig() });
  fillForm(config);
  const note = $(noteSel);
  note.hidden = false;
  setTimeout(() => (note.hidden = true), 2500);
  return config;
}

// ------------------------------------------------------------------- plan

async function preview(source) {
  // Settings are saved first so the preview, the deletion, and the weekly
  // run all judge by the same rules you're looking at.
  await saveConfig("#save-note");

  const body = { source };
  if (source === "archive") {
    if (!archiveTweets) return toast("load an archive file first", "error");
    body.tweets = archiveTweets.map((t) => ({ ...t, text: t.text.slice(0, 300) }));
  }

  const plan = await api("/api/plan", { method: "POST", body });
  currentPlan = plan;
  renderPlan(plan);
}

function renderPlan(plan) {
  $("#plan-card").hidden = false;
  const before = plan.criteria.before.slice(0, 10);
  escapeless(
    $("#plan-summary"),
    `Criteria: fewer than ${plan.criteria.likeThreshold} likes and posted before ${before} (UTC). ` +
      `Examined ${plan.examined.toLocaleString()} tweets — ${plan.matched.toLocaleString()} match, ` +
      `${(plan.examined - plan.matched - plan.alreadyDeleted).toLocaleString()} kept` +
      (plan.alreadyDeleted ? `, ${plan.alreadyDeleted.toLocaleString()} already deleted earlier` : "") +
      ".",
  );

  const offline = $("#plan-offline");
  offline.hidden = !plan.offlineNote;
  if (plan.offlineNote) escapeless(offline, plan.offlineNote);

  const kept = $("#kept-reasons");
  kept.innerHTML = "";
  const reasons = Object.entries(plan.keptReasons || {});
  if (reasons.length) {
    const title = document.createElement("h3");
    title.textContent = "Kept because";
    kept.append(title);
    const list = document.createElement("ul");
    for (const [reason, count] of reasons.slice(0, 10)) {
      const item = document.createElement("li");
      item.textContent = `${count.toLocaleString()} — ${reason}`;
      list.append(item);
    }
    kept.append(list);
  }

  const table = $("#doomed-table");
  const tbody = table.querySelector("tbody");
  tbody.innerHTML = "";
  const shown = plan.doomed.slice(0, 50);
  for (const tweet of shown) {
    const row = document.createElement("tr");
    for (const value of [tweet.createdAt.slice(0, 10), `${tweet.likeCount}♥`, tweet.text || "(no text)"]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    tbody.append(row);
  }
  table.hidden = shown.length === 0;
  const more = $("#doomed-more");
  more.hidden = plan.doomed.length <= 50;
  if (!more.hidden) more.textContent = `… and ${(plan.doomed.length - 50).toLocaleString()} more, oldest first.`;

  $("#delete-controls").hidden = plan.matched === 0;
  $("#confirm-input").value = "";
  $("#delete-btn").disabled = true;
  $("#delete-progress").hidden = true;
  $("#delete-result").hidden = true;
  $("#plan-card").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ----------------------------------------------------------------- delete

async function runDeletion() {
  if (!currentPlan) return;
  const limit = Number($("#delete-limit").value) || currentPlan.doomed.length;
  const targets = currentPlan.doomed.slice(0, limit);
  const runId = new Date().toISOString();

  const progress = $("#delete-progress");
  const bar = $("#progress-bar");
  const note = $("#progress-note");
  const result = $("#delete-result");
  progress.hidden = false;
  result.hidden = true;
  $("#delete-btn").disabled = true;

  let deleted = 0;
  let failed = 0;
  let stopped = null;

  for (let i = 0; i < targets.length; i += DELETE_BATCH) {
    const batch = targets.slice(i, i + DELETE_BATCH);
    try {
      const outcome = await api("/api/delete", { method: "POST", body: { tweets: batch, runId } });
      deleted += outcome.deleted.length;
      failed += outcome.failed.length;
      if (outcome.rateLimited) {
        const when = outcome.rateLimited.resetAt
          ? new Date(outcome.rateLimited.resetAt).toLocaleTimeString()
          : "later";
        stopped = `X rate-limited the run — resume after ${when}. Progress is saved; re-preview and delete again to continue.`;
        break;
      }
    } catch (err) {
      stopped = err.message;
      break;
    }
    bar.style.width = `${Math.round(((i + batch.length) / targets.length) * 100)}%`;
    note.textContent = `${deleted.toLocaleString()} of ${targets.length.toLocaleString()} deleted…`;
  }

  bar.style.width = "100%";
  result.hidden = false;
  escapeless(
    result,
    `Deleted ${deleted.toLocaleString()}.` +
      (failed ? ` Failed ${failed}.` : "") +
      (stopped ? ` ${stopped}` : " 🪿"),
  );
  result.className = stopped || failed ? "error" : "success";

  currentPlan = null;
  $("#delete-controls").hidden = true;
  await refreshStatus();
  await refreshRuns();
}

// ------------------------------------------------------------------- runs

async function refreshRuns() {
  const runs = await api("/api/runs");
  const table = $("#runs-table");
  const tbody = table.querySelector("tbody");
  tbody.innerHTML = "";
  for (const run of runs) {
    const outcome = run.error
      ? `error: ${run.error}`
      : run.mode === "dry-run"
        ? `would delete ${run.wouldDelete ?? 0}`
        : `deleted ${run.deletedCount}` +
          (run.failed ? `, failed ${run.failed}` : "") +
          (run.rateLimited ? " (stopped by rate limit)" : "");
    const row = document.createElement("tr");
    for (const value of [
      new Date(run.startedAt || run.id).toLocaleString(),
      run.trigger,
      run.mode,
      outcome,
    ]) {
      const cell = document.createElement("td");
      cell.textContent = String(value ?? "");
      row.append(cell);
    }
    tbody.append(row);
  }
  table.hidden = runs.length === 0;
  $("#runs-empty").hidden = runs.length > 0;
}

// ---------------------------------------------------------------- archive

async function onArchiveFiles(files) {
  if (!files.length) return;
  const note = $("#archive-note");
  note.textContent = "parsing…";
  try {
    const contents = await Promise.all([...files].map((f) => f.text()));
    const { tweets, skipped } = loadArchive(contents);
    archiveTweets = tweets;
    note.textContent =
      `${tweets.length.toLocaleString()} tweets loaded` +
      (skipped ? ` (${skipped} unparseable records skipped)` : "") +
      " — parsed locally, nothing uploaded yet.";
    $("#preview-archive").hidden = false;
  } catch (err) {
    archiveTweets = null;
    note.textContent = `could not parse that file: ${err.message}`;
    $("#preview-archive").hidden = true;
  }
}

// ------------------------------------------------------------------ wire-up

function busy(button, fn) {
  return async () => {
    button.disabled = true;
    const original = button.textContent;
    button.textContent = "working…";
    try {
      await fn();
    } catch (err) {
      if (err.message !== "signed out") toast(err.message, "error");
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  };
}

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorEl = $("#login-error");
  errorEl.hidden = true;
  try {
    await api("/api/login", { method: "POST", body: { password: $("#login-password").value } });
    $("#login-password").value = "";
    await showApp();
  } catch (err) {
    escapeless(errorEl, err.message);
    errorEl.hidden = false;
  }
});

$("#logout").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST", body: {} }).catch(() => {});
  showLogin();
});

$("#before-mode").addEventListener("change", syncBeforeMode);
$("#save-config").addEventListener("click", busy($("#save-config"), () => saveConfig("#save-note")));
$("#save-auto").addEventListener("click", busy($("#save-auto"), () => saveConfig("#auto-note")));
$("#max-pages").addEventListener("input", () => ($("#pages-note").textContent = $("#max-pages").value));

$("#preview-api").addEventListener("click", busy($("#preview-api"), () => preview("api")));
$("#preview-archive").addEventListener("click", busy($("#preview-archive"), () => preview("archive")));
$("#pick-archive").addEventListener("click", () => $("#archive-files").click());
$("#archive-files").addEventListener("change", (event) => onArchiveFiles(event.target.files));

$("#confirm-input").addEventListener("input", () => {
  $("#delete-btn").disabled = $("#confirm-input").value.trim().toUpperCase() !== "HONK";
});
$("#delete-btn").addEventListener("click", busy($("#delete-btn"), runDeletion));

// -------------------------------------------------------------------- boot

(async () => {
  try {
    const session = await api("/api/session");
    if (session.authed) await showApp();
    else showLogin();
  } catch {
    showLogin();
  }
})();
