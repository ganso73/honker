"""Deciding which tweets to delete.

Threshold semantics, fixed deliberately and tested:

* `like_threshold` is *strictly below*. `--like-threshold 10` deletes tweets
  with 0-9 likes and keeps a tweet sitting on exactly 10.
* `before` is *strictly before*. `--before 2024-01-01` deletes tweets up to
  2023-12-31T23:59:59Z and keeps anything posted on Jan 1 itself.

Both conditions must hold. Protections are checked after the criteria and any
single one is enough to spare a tweet.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Iterable, Sequence

from .models import Decision, Tweet


@dataclass
class Policy:
    """Everything that decides a tweet's fate."""

    like_threshold: int
    before: datetime

    # Protections
    keep_ids: set[str] = field(default_factory=set)
    keep_patterns: Sequence[str] = ()
    keep_pinned: bool = True
    keep_media: bool = False
    keep_self_threads: bool = False
    keep_replies: bool = False
    include_retweets: bool = True
    min_age_days: int = 0

    # Context filled in at runtime
    pinned_tweet_id: str | None = None
    own_user_id: str | None = None

    def __post_init__(self) -> None:
        if self.before.tzinfo is None:
            self.before = self.before.replace(tzinfo=timezone.utc)
        self._compiled = [re.compile(p, re.IGNORECASE | re.UNICODE) for p in self.keep_patterns]

    def evaluate(self, tweet: Tweet, *, now: datetime | None = None) -> Decision:
        now = now or datetime.now(timezone.utc)
        blockers: list[str] = []

        # --- criteria -----------------------------------------------------
        if tweet.like_count >= self.like_threshold:
            blockers.append(
                f"has {tweet.like_count} likes (threshold is {self.like_threshold})"
            )
        if tweet.created_at >= self.before:
            blockers.append(f"posted {tweet.created_at:%Y-%m-%d}, on or after the cutoff")

        # --- protections --------------------------------------------------
        if tweet.id in self.keep_ids:
            blockers.append("on the keep list")
        if self.keep_pinned and self.pinned_tweet_id and tweet.id == self.pinned_tweet_id:
            blockers.append("pinned")
        if self.keep_media and tweet.has_media:
            blockers.append("has media")
        if not self.include_retweets and tweet.is_retweet:
            blockers.append("is a retweet")
        if self.keep_replies and tweet.is_reply:
            blockers.append("is a reply")
        if self.keep_self_threads and tweet.is_self_reply(self.own_user_id):
            blockers.append("part of your own thread")
        if self.min_age_days > 0 and tweet.created_at > now - timedelta(days=self.min_age_days):
            blockers.append(f"newer than the {self.min_age_days}-day safety floor")
        for pattern in self._compiled:
            if pattern.search(tweet.text):
                blockers.append(f"matches keep pattern /{pattern.pattern}/")
                break

        return Decision(tweet=tweet, delete=not blockers, reasons=blockers)


def plan(
    tweets: Iterable[Tweet], policy: Policy, *, now: datetime | None = None
) -> list[Decision]:
    """Evaluate every tweet, oldest first so a capped run eats the oldest first."""
    decisions = [policy.evaluate(t, now=now) for t in tweets]
    decisions.sort(key=lambda d: d.tweet.created_at)
    return decisions


def selected(decisions: Iterable[Decision]) -> list[Decision]:
    return [d for d in decisions if d.delete]
