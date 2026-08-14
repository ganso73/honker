"""The single tweet shape that every source normalizes into."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime


@dataclass(frozen=True)
class Tweet:
    """One tweet, normalized from either the X API or a data archive.

    `like_count` is the count as the source reported it. The API reports live
    counts; an archive reports counts frozen at export time, so an archive-driven
    purge is judging tweets by however popular they were on export day.
    """

    id: str
    created_at: datetime
    like_count: int
    retweet_count: int = 0
    text: str = ""
    is_retweet: bool = False
    in_reply_to_user_id: str | None = None
    has_media: bool = False
    origin: str = "api"

    @property
    def is_reply(self) -> bool:
        return self.in_reply_to_user_id is not None

    def is_self_reply(self, own_user_id: str | None) -> bool:
        """True when this tweet continues the author's own thread."""
        return bool(own_user_id) and self.in_reply_to_user_id == own_user_id

    def summary(self, width: int = 60) -> str:
        flat = " ".join(self.text.split())
        clipped = flat if len(flat) <= width else flat[: width - 1] + "…"
        return f"{self.created_at:%Y-%m-%d} {self.like_count:>5}♥ {self.id}  {clipped}"


@dataclass
class Decision:
    """Why a tweet was or was not selected for deletion."""

    tweet: Tweet
    delete: bool
    reasons: list[str] = field(default_factory=list)

    @property
    def reason(self) -> str:
        return "; ".join(self.reasons) if self.reasons else "matched all criteria"
