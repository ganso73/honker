"""A durable record of what honker has deleted.

Deletion is irreversible, so the ledger is the only evidence a tweet ever
existed. It is deliberately split in two:

* The main ledger holds ids, dates and counts only. It is safe to commit to a
  repository -- notably it does NOT contain tweet text, since committing the
  text of tweets you just deleted would republish them.
* An optional transcript holds the full text, for keeping locally. Anything
  written there should stay out of version control.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable

from .models import Tweet

log = logging.getLogger(__name__)


class Ledger:
    def __init__(self, path: str | Path, transcript: str | Path | None = None):
        self.path = Path(path)
        self.transcript = Path(transcript) if transcript else None
        self._known: set[str] | None = None

    # ------------------------------------------------------------- reading

    @property
    def known_ids(self) -> set[str]:
        """Ids honker has already deleted, so repeat runs don't burn quota."""
        if self._known is None:
            self._known = set()
            if self.path.is_file():
                for line_no, line in enumerate(
                    self.path.read_text(encoding="utf-8").splitlines(), start=1
                ):
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        self._known.add(str(json.loads(line)["id"]))
                    except (json.JSONDecodeError, KeyError):
                        log.warning("ignoring malformed ledger line %d", line_no)
        return self._known

    # ------------------------------------------------------------- writing

    def record(self, tweet: Tweet, *, note: str = "") -> None:
        entry = {
            "id": tweet.id,
            "created_at": tweet.created_at.isoformat(),
            "deleted_at": datetime.now(timezone.utc).isoformat(),
            "like_count": tweet.like_count,
            "retweet_count": tweet.retweet_count,
            "origin": tweet.origin,
        }
        if note:
            entry["note"] = note

        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
        self.known_ids.add(tweet.id)

        if self.transcript:
            self.transcript.parent.mkdir(parents=True, exist_ok=True)
            with self.transcript.open("a", encoding="utf-8") as handle:
                handle.write(
                    json.dumps({**entry, "text": tweet.text}, ensure_ascii=False) + "\n"
                )

    def filter_unseen(self, tweets: Iterable[Tweet]) -> list[Tweet]:
        known = self.known_ids
        return [t for t in tweets if t.id not in known]
