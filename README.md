# honker

Vibe coded companion app for Twitter.

Deletes your old tweets that nobody liked — everything below a like threshold
and before a date. Runs on a schedule, or on demand when you press the button.

```
Criteria: fewer than 10 likes and posted before 2024-01-01 00:00 UTC
Examined 3,184 tweets — 812 match, 2,372 kept.

To delete (oldest first):
  2013-01-15     0♥ 4  RT @someone: an ancient retweet
  2019-11-27     0♥ 1  nobody liked this one
  … and 810 more

Kept because:
    1204  has 5000 likes (threshold is 10)
     938  posted 2024-03-04, on or after the cutoff
     229  newer than the 30-day safety floor
       1  pinned
```

## Safety model

Deleting tweets is irreversible, so the defaults lean paranoid:

- **Dry run unless you say otherwise.** `honker purge` prints the plan and
  deletes nothing. Only `--execute` deletes.
- **Interactive confirmation.** With `--execute` on a terminal, you type
  `delete` to proceed. `--yes` skips it for automation.
- **The scheduled job starts disarmed.** It dry-runs until you set the
  `HONKER_ARMED` repository variable to `true`, so a bad config shows up in a
  log instead of in your timeline.
- **A per-run cap.** `max_deletions` bounds the blast radius of any single run.
- **A hard age floor.** `min_age_days` means a mistyped date still can't touch
  anything recent.
- **The pinned tweet is protected** unless you pass `--delete-pinned`.
- **A ledger.** Every deletion is recorded, so runs resume instead of repeating.

## Setup

### 1. Get API credentials

At [developer.x.com](https://developer.x.com), create an app, then:

1. Set the app's permissions to **Read and Write**.
2. **Regenerate the access token afterwards.** A token minted while the app was
   read-only stays read-only, and every delete comes back `403`. This is the
   single most common reason honker appears broken.
3. Copy the four values into `.env` (see `.env.example`).

API access is billed by usage — both reading your timeline and deleting count
against what you're metered for, so check current pricing before pointing this
at a large backlog. Two knobs matter for cost: `max_pages` bounds reads, and
`max_deletions` bounds writes. Reading from an archive file costs nothing.

### 2. Install

```bash
pip install -e .
honker whoami          # confirms the credentials work
```

Python 3.11+, no third-party dependencies.

## Usage

```bash
# See what would go. Deletes nothing.
honker purge --like-threshold 10 --before 2024-01-01

# Actually do it.
honker purge --like-threshold 10 --before 2024-01-01 --execute
```

Both criteria must hold, and both are **strict**:

| Flag | Meaning |
| --- | --- |
| `--like-threshold 10` | deletes 0–9 likes; a tweet on exactly 10 survives |
| `--before 2024-01-01` | deletes up to 2023-12-31T23:59:59Z; Jan 1 survives |

`--before` also takes a relative age: `--before 365d` means "older than a
year". That's the better choice for the scheduled job, since the window rolls
forward on its own instead of freezing at a date you have to remember to edit.

### Protecting things

```bash
honker purge --like-threshold 10 --before 365d \
  --keep-pattern '\b(wedding|job offer)\b' \
  --keep-id 1234567890 \
  --keep-media \
  --keep-threads \
  --min-age-days 90
```

`--keep-threads` spares replies to yourself, so multi-tweet threads don't get
punched full of holes when only some parts cleared the like threshold.

### Reaching your whole history

The X API only serves roughly your **most recent 3,200 tweets**. Paging harder
doesn't help — that's the endpoint's limit. For anything older, use your data
archive: **Settings → Your account → Download an archive of your data**. X
takes a day or two to prepare it.

```bash
# Everything, using the archive for reach.
honker purge --source archive --archive ~/Downloads/twitter-archive/ \
  --like-threshold 10 --before 2024-01-01 --execute

# Archive for reach, live API counts where they overlap.
honker purge --source both --archive ~/Downloads/twitter-archive/ ...
```

Point `--archive` at the unzipped folder or at `data/tweets.js` directly.

One caveat worth understanding: **archive like counts are frozen at export
time.** A tweet that got popular after you requested the export still looks
unpopular to an archive-only run. `--source both` avoids this for recent
tweets by preferring live API counts wherever the two sources overlap.

Your archive contains your DMs and personal data. `.gitignore` already excludes
it; keep it that way.

Planning works offline with no credentials at all — handy for tuning criteria
before spending any API quota:

```bash
honker purge --source archive --archive ~/Downloads/twitter-archive/ \
  --like-threshold 10 --before 2024-01-01
```

## Automation

`.github/workflows/honker.yml` runs weekly and on demand.

**Setup.** Under *Settings → Secrets and variables → Actions*, add four
secrets: `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET`.

**Manual trigger.** *Actions → honker → Run workflow*. It defaults to a dry
run; switch **mode** to `delete` to actually delete. You can override the
threshold, date and cap per run without editing anything.

**Automatic runs.** Scheduled runs dry-run until you add a repository
*variable* (not a secret) named `HONKER_ARMED` set to `true`. Let a scheduled
dry run happen first, read the log, then arm it. To pause the automation later,
set the variable to anything else.

Every run posts a summary to the Actions run page and commits the ledger back
to the repo. Runs are serialized, so a queued run can't race one already
deleting.

Edit the cadence in the workflow's `cron:`, and the criteria in `honker.toml`.

## The ledger

`state/deleted.jsonl` records every deletion — id, dates, and counts. It lets
runs resume where they stopped instead of re-attempting the same tweets, which
matters when a run stops early on a rate limit.

It deliberately contains **no tweet text**: committing the text of tweets you
just deleted would republish the very thing you were trying to remove. If you
do want a personal record of what was said, set `transcript` in `honker.toml`
to a path under `private/` — already gitignored.

## Configuration

`honker.toml` holds the defaults for every run, including the scheduled one;
CLI flags override it. The file is commented in full — see
[`honker.toml`](honker.toml).

## Development

```bash
pip install -e . pytest
python -m pytest -q
```

The tests cover threshold and date boundaries, every protection rule, both
source parsers, the ledger, and end-to-end CLI runs against a fake API client —
including that a bare run deletes nothing and that the ledger prevents repeat
deletions. OAuth signing is checked against X's own documented reference
signature.
