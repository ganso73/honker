"""honker command line interface.

Nothing is deleted unless `--execute` is passed. A bare `honker purge` is always
a dry run that prints the plan.
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
import time
from collections import Counter
from datetime import datetime, timezone
from typing import Any, Sequence

from . import __version__
from .client import RateLimited, XAPIError, XClient
from .config import ConfigError, load_config, load_credentials, parse_date
from .ledger import Ledger
from .models import Decision
from .rules import Policy, plan, selected
from .sources import deduplicate, load_from_api, load_from_archive

log = logging.getLogger("honker")


# ---------------------------------------------------------------- parsing


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="honker",
        description="Delete your old, unloved tweets.",
        epilog="Dry run by default. Add --execute to actually delete.",
    )
    parser.add_argument("--version", action="version", version=f"honker {__version__}")
    parser.add_argument("-v", "--verbose", action="store_true", help="debug logging")
    parser.add_argument("-c", "--config", help="path to honker.toml (default: ./honker.toml)")

    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("whoami", help="check credentials and show the authenticated account")

    purge = sub.add_parser("purge", help="plan or perform a deletion run")
    criteria = purge.add_argument_group("criteria")
    criteria.add_argument(
        "--like-threshold",
        type=int,
        metavar="N",
        help="delete tweets with strictly fewer than N likes",
    )
    criteria.add_argument(
        "--before",
        metavar="DATE",
        help="delete tweets posted strictly before this date "
        "(YYYY-MM-DD, ISO timestamp, or a relative age like 365d)",
    )

    source = purge.add_argument_group("source")
    source.add_argument(
        "--source",
        choices=("api", "archive", "both"),
        help="where to read tweets from (default: api)",
    )
    source.add_argument(
        "--archive", metavar="PATH", help="unzipped X archive folder, or tweets.js itself"
    )
    source.add_argument(
        "--max-pages",
        type=int,
        metavar="N",
        help="stop reading the timeline after N pages, to cap metered API reads",
    )

    protect = purge.add_argument_group("protections")
    protect.add_argument("--keep-id", action="append", default=[], metavar="ID",
                         help="never delete this tweet id (repeatable)")
    protect.add_argument("--keep-pattern", action="append", default=[], metavar="REGEX",
                         help="never delete tweets whose text matches (repeatable)")
    protect.add_argument("--keep-media", action="store_true", help="spare tweets with photos or video")
    protect.add_argument("--keep-replies", action="store_true", help="spare all replies")
    protect.add_argument("--keep-threads", action="store_true", help="spare replies to yourself")
    protect.add_argument("--no-retweets", action="store_true", help="leave retweets alone")
    protect.add_argument("--delete-pinned", action="store_true",
                         help="allow deleting the pinned tweet (protected by default)")
    protect.add_argument("--min-age-days", type=int, metavar="N",
                         help="hard floor: never touch anything newer than N days")

    run = purge.add_argument_group("run control")
    run.add_argument("--execute", action="store_true", help="actually delete (default is a dry run)")
    run.add_argument("--yes", action="store_true", help="skip the interactive confirmation")
    run.add_argument("--max-deletions", type=int, metavar="N",
                     help="stop after N deletions in this run")
    run.add_argument("--delay", type=float, metavar="SECONDS",
                     help="pause between deletes (default: 1.0)")
    run.add_argument("--ledger", metavar="PATH", help="deletion ledger (default: state/deleted.jsonl)")
    run.add_argument("--transcript", metavar="PATH",
                     help="also append full tweet text here; keep it out of version control")
    run.add_argument("--json", action="store_true", dest="as_json", help="emit the plan as JSON")

    return parser


def _setting(args: argparse.Namespace, config: dict[str, Any], section: str,
             key: str, default: Any = None) -> Any:
    """CLI flag beats config file beats built-in default."""
    value = getattr(args, key.replace("-", "_"), None)
    if value not in (None, False, [], ()):
        return value
    return (config.get(section) or {}).get(key, default)


def build_policy(args: argparse.Namespace, config: dict[str, Any]) -> Policy:
    threshold = _setting(args, config, "criteria", "like_threshold")
    before_raw = _setting(args, config, "criteria", "before")

    missing = [
        name
        for name, value in (("--like-threshold", threshold), ("--before", before_raw))
        if value is None
    ]
    if missing:
        raise ConfigError(
            "missing required criteria: "
            + " and ".join(missing)
            + "\nPass them as flags or set them under [criteria] in honker.toml."
        )
    if int(threshold) < 0:
        raise ConfigError("--like-threshold cannot be negative")

    return Policy(
        like_threshold=int(threshold),
        before=parse_date(str(before_raw)),
        keep_ids={str(i) for i in _setting(args, config, "protect", "keep_ids", []) or []}
        | {str(i) for i in (args.keep_id or [])},
        keep_patterns=list(_setting(args, config, "protect", "keep_patterns", []) or [])
        + list(args.keep_pattern or []),
        keep_pinned=not args.delete_pinned
        and bool(_setting(args, config, "protect", "keep_pinned", True)),
        keep_media=bool(_setting(args, config, "protect", "keep_media", False)),
        keep_self_threads=bool(_setting(args, config, "protect", "keep_threads", False)),
        keep_replies=bool(_setting(args, config, "protect", "keep_replies", False)),
        include_retweets=not args.no_retweets
        and bool(_setting(args, config, "protect", "include_retweets", True)),
        min_age_days=int(_setting(args, config, "protect", "min_age_days", 0) or 0),
    )


# ------------------------------------------------------------- gathering


def gather(args: argparse.Namespace, config: dict[str, Any], policy: Policy):
    """Load tweets and, when credentials allow, fill in account context."""
    source = _setting(args, config, "source", "source", "api")
    archive_path = _setting(args, config, "source", "archive")
    max_pages = _setting(args, config, "source", "max_pages")

    if source in ("archive", "both") and not archive_path:
        raise ConfigError(f"--source {source} needs --archive pointing at your X data export")

    client: XClient | None = None
    tweets = []

    if source in ("api", "both"):
        client = XClient(load_credentials())
        me = client.me()
        policy.own_user_id = str(me.get("id")) if me.get("id") else None
        policy.pinned_tweet_id = (
            str(me["pinned_tweet_id"]) if me.get("pinned_tweet_id") else None
        )
        log.info("authenticated as @%s (%s)", me.get("username", "?"), policy.own_user_id)
        tweets.extend(load_from_api(client, policy.own_user_id, max_pages=max_pages))

    if source in ("archive", "both"):
        tweets.extend(load_from_archive(archive_path))
        if client is None:
            # Deleting still needs credentials; a dry run does not.
            try:
                client = XClient(load_credentials())
                me = client.me()
                policy.own_user_id = str(me.get("id")) if me.get("id") else None
                policy.pinned_tweet_id = (
                    str(me["pinned_tweet_id"]) if me.get("pinned_tweet_id") else None
                )
            except ConfigError:
                log.warning(
                    "no credentials found — planning offline. Pinned-tweet and "
                    "self-thread protection are unavailable without them."
                )

    return client, deduplicate(tweets)


# -------------------------------------------------------------- reporting


def print_plan(decisions: Sequence[Decision], policy: Policy, doomed: Sequence[Decision]) -> None:
    kept = len(decisions) - len(doomed)
    print(
        f"\nCriteria: fewer than {policy.like_threshold} likes "
        f"and posted before {policy.before:%Y-%m-%d %H:%M UTC}"
    )
    print(f"Examined {len(decisions)} tweets — {len(doomed)} match, {kept} kept.\n")

    if doomed:
        print("To delete (oldest first):")
        for decision in doomed[:20]:
            print(f"  {decision.tweet.summary()}")
        if len(doomed) > 20:
            print(f"  … and {len(doomed) - 20} more")

    spared = [d for d in decisions if not d.delete]
    if spared:
        tally = Counter(reason for d in spared for reason in d.reasons)
        print("\nKept because:")
        for reason, count in tally.most_common(10):
            print(f"  {count:>6}  {reason}")


def plan_as_json(decisions: Sequence[Decision], policy: Policy) -> str:
    return json.dumps(
        {
            "criteria": {
                "like_threshold": policy.like_threshold,
                "before": policy.before.isoformat(),
            },
            "examined": len(decisions),
            "to_delete": [
                {
                    "id": d.tweet.id,
                    "created_at": d.tweet.created_at.isoformat(),
                    "like_count": d.tweet.like_count,
                }
                for d in decisions
                if d.delete
            ],
        },
        indent=2,
    )


def confirm(count: int) -> bool:
    print(
        f"\nAbout to permanently delete {count} tweets. This cannot be undone.",
        file=sys.stderr,
    )
    try:
        return input("Type 'delete' to continue: ").strip().lower() == "delete"
    except (EOFError, KeyboardInterrupt):
        return False


# --------------------------------------------------------------- commands


def cmd_whoami(args: argparse.Namespace, config: dict[str, Any]) -> int:
    me = XClient(load_credentials()).me()
    print(f"@{me.get('username', '?')}  (user id {me.get('id')})")
    if me.get("pinned_tweet_id"):
        print(f"pinned tweet: {me['pinned_tweet_id']} (protected unless --delete-pinned)")
    return 0


def cmd_purge(args: argparse.Namespace, config: dict[str, Any]) -> int:
    policy = build_policy(args, config)
    client, tweets = gather(args, config, policy)

    ledger = Ledger(
        _setting(args, config, "run", "ledger", "state/deleted.jsonl"),
        _setting(args, config, "run", "transcript"),
    )
    fresh = ledger.filter_unseen(tweets)
    if len(fresh) != len(tweets):
        log.info("skipped %d tweets already in the ledger", len(tweets) - len(fresh))

    decisions = plan(fresh, policy)
    doomed = selected(decisions)

    max_deletions = _setting(args, config, "run", "max_deletions")
    if max_deletions and len(doomed) > int(max_deletions):
        log.info("capping this run at %s deletions (oldest first)", max_deletions)
        doomed = doomed[: int(max_deletions)]

    # With --json, stdout carries the machine-readable plan and nothing else,
    # so every human-facing line goes to stderr instead.
    out = sys.stderr if args.as_json else sys.stdout
    if args.as_json:
        print(plan_as_json(decisions, policy))
    else:
        print_plan(decisions, policy, doomed)

    if not args.execute:
        if doomed:
            print(
                f"\nDry run — nothing deleted. Re-run with --execute to delete {len(doomed)}.",
                file=out,
            )
        return 0

    if not doomed:
        print("\nNothing to delete.", file=out)
        return 0

    if client is None:
        client = XClient(load_credentials())

    if not args.yes and sys.stdin.isatty() and not confirm(len(doomed)):
        print("Aborted.", file=sys.stderr)
        return 1

    delay = float(_setting(args, config, "run", "delay", 1.0) or 0)
    deleted = failed = 0

    print(f"\nDeleting {len(doomed)} tweets…", file=out)
    for index, decision in enumerate(doomed, start=1):
        tweet = decision.tweet
        try:
            result = client.delete_tweet(tweet.id)
        except RateLimited as exc:
            print(f"\nStopping: {exc}", file=sys.stderr)
            print("Ledger is saved; re-run later to continue where this left off.", file=sys.stderr)
            break
        except XAPIError as exc:
            failed += 1
            log.error("failed to delete %s: %s", tweet.id, exc)
            continue

        if result.deleted:
            deleted += 1
            ledger.record(tweet, note=result.note)
            print(f"  [{index}/{len(doomed)}] deleted {tweet.summary()}", file=out)
        else:
            failed += 1
            log.error("X did not confirm deletion of %s: %s", tweet.id, result.note)

        if delay and index < len(doomed):
            time.sleep(delay)

    print(f"\nDeleted {deleted}. Failed {failed}. Ledger: {ledger.path}", file=out)
    return 0 if failed == 0 else 1


# ------------------------------------------------------------------ entry


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(levelname)s %(message)s",
    )

    try:
        config = load_config(args.config)
        handler = {"whoami": cmd_whoami, "purge": cmd_purge}[args.command]
        return handler(args, config)
    except ConfigError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except (XAPIError, RateLimited) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nInterrupted.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
