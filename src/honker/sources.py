"""Loading tweets from the X API or from an exported X data archive.

Two sources exist because they have different reach and different costs:

* The API sees live like counts but only reaches back roughly 3,200 tweets, and
  every page read is metered usage you pay for.
* The archive reaches your entire history and costs nothing to read, but its
  like counts are frozen at the moment you requested the export.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Iterator

from .client import XClient
from .models import Tweet

log = logging.getLogger(__name__)

# Archive timestamps look like "Wed Nov 27 17:53:00 +0000 2019".
_ARCHIVE_TIME_FORMAT = "%a %b %d %H:%M:%S %z %Y"

# tweets.js is JSON with a JavaScript assignment glued to the front.
_JS_PREFIX = re.compile(r"^\s*window\.YTD\.[A-Za-z0-9_]+\.part\d+\s*=\s*", re.MULTILINE)


def _as_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


# ------------------------------------------------------------------- API


def tweet_from_api(raw: dict[str, Any]) -> Tweet:
    metrics = raw.get("public_metrics") or {}
    referenced = raw.get("referenced_tweets") or []
    return Tweet(
        id=str(raw["id"]),
        created_at=datetime.fromisoformat(
            raw["created_at"].replace("Z", "+00:00")
        ).astimezone(timezone.utc),
        like_count=_as_int(metrics.get("like_count")),
        retweet_count=_as_int(metrics.get("retweet_count")),
        text=raw.get("text", ""),
        is_retweet=any(r.get("type") == "retweeted" for r in referenced),
        in_reply_to_user_id=(
            str(raw["in_reply_to_user_id"]) if raw.get("in_reply_to_user_id") else None
        ),
        has_media=bool((raw.get("attachments") or {}).get("media_keys")),
        origin="api",
    )


def load_from_api(
    client: XClient, user_id: str, *, max_pages: int | None = None
) -> Iterator[Tweet]:
    for raw in client.timeline(user_id, max_pages=max_pages):
        try:
            yield tweet_from_api(raw)
        except (KeyError, ValueError) as exc:
            log.warning("skipping unparseable tweet %s: %s", raw.get("id"), exc)


# --------------------------------------------------------------- archive


def tweet_from_archive(raw: dict[str, Any]) -> Tweet:
    text = raw.get("full_text", raw.get("text", ""))
    media = (raw.get("extended_entities") or raw.get("entities") or {}).get("media")
    return Tweet(
        id=str(raw.get("id_str") or raw["id"]),
        created_at=datetime.strptime(
            raw["created_at"], _ARCHIVE_TIME_FORMAT
        ).astimezone(timezone.utc),
        like_count=_as_int(raw.get("favorite_count")),
        retweet_count=_as_int(raw.get("retweet_count")),
        text=text,
        # The archive has no retweet flag; the "RT @" prefix is the only signal.
        is_retweet=text.startswith("RT @"),
        in_reply_to_user_id=(
            str(raw["in_reply_to_user_id_str"])
            if raw.get("in_reply_to_user_id_str")
            else None
        ),
        has_media=bool(media),
        origin="archive",
    )


def parse_archive_text(content: str) -> list[dict[str, Any]]:
    """Parse tweets.js (or plain tweets.json) into raw tweet dicts."""
    stripped = _JS_PREFIX.sub("", content, count=1).strip()
    if stripped.endswith(";"):
        stripped = stripped[:-1]
    entries = json.loads(stripped)
    # Newer archives wrap each record as {"tweet": {...}}; older ones don't.
    return [entry.get("tweet", entry) for entry in entries]


def load_from_archive(path: str | Path) -> Iterator[Tweet]:
    """Read tweets from an archive file, or from `data/tweets.js` inside a dir."""
    target = Path(path)
    if target.is_dir():
        candidates = [
            target / "data" / "tweets.js",
            target / "tweets.js",
            target / "data" / "tweets.json",
            target / "tweets.json",
        ]
        found = next((c for c in candidates if c.is_file()), None)
        if found is None:
            raise FileNotFoundError(
                f"no tweets.js or tweets.json found under {target}. "
                "Point --archive at the unzipped archive folder or the file itself."
            )
        target = found

    raw_tweets = parse_archive_text(target.read_text(encoding="utf-8"))
    log.info("loaded %d tweets from %s", len(raw_tweets), target)
    for raw in raw_tweets:
        try:
            yield tweet_from_archive(raw)
        except (KeyError, ValueError) as exc:
            log.warning("skipping unparseable archive entry: %s", exc)


def deduplicate(tweets: Iterable[Tweet]) -> list[Tweet]:
    """Collapse tweets by id, preferring live API counts over archive counts."""
    by_id: dict[str, Tweet] = {}
    for tweet in tweets:
        existing = by_id.get(tweet.id)
        if existing is None or (existing.origin == "archive" and tweet.origin == "api"):
            by_id[tweet.id] = tweet
    return sorted(by_id.values(), key=lambda t: t.created_at, reverse=True)
