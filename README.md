# honker 🪿

Vibe coded companion app for Twitter, run by a goose.

Deletes your old honks that nobody liked — everything below a like threshold
and before a date. Runs automatically on a schedule, or on demand when you
press the button.

It comes in two forms that share the same rules and the same safety model:

- **A website** you host on Cloudflare Workers (`web/`) — password-protected
  dashboard, preview-then-delete flow, weekly automatic runs, deletion ledger.
- **A CLI** (`src/honker/`) — the same engine as a Python command, runnable
  locally or from GitHub Actions.

## Safety model (both forms)

Deleting tweets is irreversible, so the defaults lean paranoid:

- **Previews delete nothing.** You always see the full plan — what matches,
  what was kept and why — before anything happens.
- **Explicit confirmation.** The website makes you type `HONK`; the CLI makes
  you type `delete` (or pass `--execute --yes` for automation).
- **Automation starts disarmed.** Scheduled runs are off (website) or dry-run
  (Actions) until you explicitly arm them, so a bad config shows up in a log
  instead of in your timeline.
- **Strict criteria, tested at the boundary.** "Fewer than 10 likes" keeps a
  tweet sitting on exactly 10; "before 2024-01-01" keeps Jan 1 itself. Both
  must hold.
- **Protections:** pinned tweet, keep-lists by id, regex keep-patterns, media,
  replies, your own threads, and a hard minimum-age floor that survives even a
  mistyped date.
- **A ledger** records every deletion, so interrupted runs resume instead of
  repeating — and holds the only remaining record of each tweet.

## Costs

X API access is billed by usage — reading your timeline and deleting both
count. Two knobs bound spend: pages read per run and deletions per run.
Reading from your data archive costs nothing, and previews of an archive work
with no credentials at all. Cloudflare's free Workers tier is enough to host
the site.

---

# The website

A single Cloudflare Worker: static UI, JSON API, KV storage, and a cron
trigger. No framework, no build step, no third-party runtime dependencies.

**What it does**

- Password-protected dashboard (signed HttpOnly session cookie; the API fails
  closed if no password is configured).
- Criteria and protections editable in the UI, saved to KV, shared by manual
  and automatic runs alike.
- **Preview from timeline** — reads recent tweets from the X API with live
  like counts.
- **Preview from archive** — for history beyond the API's ~3,200-tweet reach,
  load `data/tweets.js` from your X export. It's parsed **in your browser**;
  the file (which contains your DMs) never leaves your machine — only minimal
  per-tweet fields go to your own Worker.
- Delete with a typed `HONK`, batched with a progress bar, resumable if X
  rate-limits mid-run.
- **Automatic weekly runs** with three positions: Off → Dry run (logs what it
  *would* delete) → Armed. Start with dry run, read the log, then arm.
- Run history and a downloadable JSONL ledger.

## Deploying it

You need a free Cloudflare account and Node 18+.

```bash
cd web

# 1. Create the storage namespace, then paste the id it prints
#    into wrangler.toml over REPLACE_WITH_YOUR_KV_NAMESPACE_ID:
npx wrangler kv namespace create STATE

# 2. Set the website password:
npx wrangler secret put ADMIN_PASSWORD

# 3. Set the four X API credentials (see "Getting X credentials" below):
npx wrangler secret put X_API_KEY
npx wrangler secret put X_API_SECRET
npx wrangler secret put X_ACCESS_TOKEN
npx wrangler secret put X_ACCESS_TOKEN_SECRET

# 4. Ship it:
npx wrangler deploy
```

That prints your URL (`https://honker.<your-subdomain>.workers.dev`). Sign in
with the password, check the account chip shows your @handle, and preview away.

**Automatic runs** fire Sundays at 04:17 UTC (edit `crons` in `wrangler.toml`
to taste — and `CRON_LABEL` so the UI matches). They do nothing until you
switch automation on in the UI; use **Dry run** for a week first.

**Push-to-deploy** (optional): add `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` as GitHub Actions secrets and every push to `main`
that touches `web/` redeploys via `.github/workflows/deploy.yml`. Without
those secrets the workflow skips quietly.

**Local development**: `cp .dev.vars.example .dev.vars`, fill it in, then
`npm run dev`.

**Hardening** (optional but recommended for anything long-lived): put the
Worker behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/)
so requests are authenticated before they ever reach the app. The built-in
password remains as a second layer.

## Security notes

- Sessions are HttpOnly, Secure, SameSite=Strict cookies signed with a key
  derived from the password — rotating the password invalidates every session.
- All state-changing requests require `application/json`, closing the
  cross-site form-post hole SameSite already guards.
- Static responses carry a strict CSP; nothing is loaded from third parties.
- The ledger (KV) keeps deleted tweets' text — that's private storage on your
  account, and deliberately so: it's the only record left once a tweet is gone.

---

# The CLI

The same engine as a Python command. Full details in the sections below; the
short version:

```bash
pip install -e .
honker whoami                                            # check credentials
honker purge --like-threshold 10 --before 2024-01-01     # dry run
honker purge --like-threshold 10 --before 2024-01-01 --execute
```

`--before` also takes a relative age (`--before 365d`), better for schedules
since the window rolls forward on its own. Defaults live in
[`honker.toml`](honker.toml); flags override them. Credentials come from the
environment (see `.env.example`).

### Reaching your whole history

The X API only serves roughly your most recent 3,200 tweets. For older
history, request your archive (**Settings → Your account → Download an
archive of your data**) and point honker at it:

```bash
honker purge --source archive --archive ~/Downloads/twitter-archive/ \
  --like-threshold 10 --before 2024-01-01 --execute

# Archive for reach, live API counts where they overlap:
honker purge --source both --archive ~/Downloads/twitter-archive/ ...
```

Archive like counts are frozen at export time; `--source both` prefers live
counts wherever the sources overlap. Planning works offline with no
credentials, so you can tune criteria before spending any quota. Your archive
contains DMs — `.gitignore` already excludes it from the repo.

### Protections

```bash
honker purge --like-threshold 10 --before 365d \
  --keep-pattern '\b(wedding|job offer)\b' \
  --keep-id 1234567890 \
  --keep-media --keep-threads --min-age-days 90
```

`--keep-threads` spares replies to yourself, so multi-tweet threads don't get
punched full of holes when only some parts cleared the like threshold.

### GitHub Actions automation

`.github/workflows/honker.yml` runs the CLI weekly and on demand (with per-run
overrides). Add the four X secrets under *Settings → Secrets and variables →
Actions*; scheduled runs stay dry until you set a repository variable
`HONKER_ARMED` to `true`. The run summary lands on the Actions page and the
ledger is committed back to `state/deleted.jsonl` (ids and counts only — no
tweet text, since committing that would republish what was just deleted).

> **Pick one automation path.** The website's cron and the Actions cron are
> independent; running both armed means paying for the same work twice. The
> website is the recommended one — leave `HONKER_ARMED` unset if you use it.

---

# Getting X credentials

At [developer.x.com](https://developer.x.com), create an app, then:

1. Set the app's permissions to **Read and Write**.
2. **Regenerate the access token afterwards.** A token minted while the app
   was read-only stays read-only, and every delete comes back `403`. This is
   the single most common reason honker appears broken.
3. Copy the four values — API key/secret identify the app, access
   token/secret identify you.

# Development

```bash
# CLI (Python 3.11+, stdlib only)
pip install -e . pytest
python -m pytest -q

# Website (Node 18+, no dependencies)
cd web && node --test
```

Both suites pin the same semantics: threshold and date boundaries, every
protection rule, source parsing, ledger behavior, and end-to-end runs against
a fake X API — including that previews never delete and that automation does
nothing until armed. OAuth 1.0a signing is checked against X's own documented
reference signature in both languages.
