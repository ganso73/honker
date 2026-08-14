/**
 * A durable record of what honker has deleted, in Workers KV.
 *
 * Two structures:
 *  * `ledger` — a flat array of deleted tweet ids. The dedupe set: it stops
 *    repeat runs from re-attempting (and re-paying for) the same deletions.
 *  * `runs:<iso>` — one report per run, holding the full deletion entries
 *    (id, dates, counts, text). KV is private to the account, so keeping the
 *    text here is a feature, not a leak: it's the only record left of a tweet
 *    once it's gone.
 */

const RUNS_PREFIX = "runs:";
const RUNS_LISTED = 1000; // KV list page size; ample for years of weekly runs

export async function getLedger(env) {
  const ids = await env.STATE.get("ledger", "json");
  return new Set(ids || []);
}

export async function saveLedger(env, ids) {
  await env.STATE.put("ledger", JSON.stringify([...ids]));
}

export async function getRun(env, runId) {
  return env.STATE.get(RUNS_PREFIX + runId, "json");
}

export async function putRun(env, runId, report) {
  await env.STATE.put(RUNS_PREFIX + runId, JSON.stringify({ id: runId, ...report }));
}

/** Merge one batch's outcome into a run report (manual runs arrive in
 *  batches of 25; they should read as a single run). */
export async function appendToRun(env, runId, { trigger, mode, criteria, deleted, failed, skipped, rateLimited }) {
  const existing = (await getRun(env, runId)) || {
    id: runId,
    startedAt: runId,
    trigger,
    mode,
    criteria,
    deleted: [],
    failed: 0,
    skipped: 0,
  };
  existing.deleted.push(...deleted);
  existing.failed += failed;
  existing.skipped += skipped;
  if (rateLimited) existing.rateLimited = rateLimited;
  existing.finishedAt = new Date().toISOString();
  await putRun(env, runId, existing);
  return existing;
}

/** Recent run reports, newest first, with entry lists trimmed for display. */
export async function listRuns(env, limit = 15) {
  const { keys } = await env.STATE.list({ prefix: RUNS_PREFIX, limit: RUNS_LISTED });
  const recent = keys.slice(-limit).reverse();
  const runs = await Promise.all(recent.map(({ name }) => env.STATE.get(name, "json")));
  return runs
    .filter(Boolean)
    .map((run) => ({ ...run, deletedCount: run.deleted?.length ?? 0, deleted: undefined }));
}

/** Every deletion entry across all runs, oldest first — the downloadable ledger. */
export async function allRunEntries(env) {
  const { keys } = await env.STATE.list({ prefix: RUNS_PREFIX, limit: RUNS_LISTED });
  const entries = [];
  for (const { name } of keys) {
    const run = await env.STATE.get(name, "json");
    for (const entry of run?.deleted || []) {
      entries.push({ ...entry, run: run.id, trigger: run.trigger });
    }
  }
  return entries;
}
