"""A thin X API v2 client built on urllib, with rate-limit awareness."""

from __future__ import annotations

import json
import logging
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Iterator

from .oauth import Credentials, authorization_header

log = logging.getLogger(__name__)

API_ROOT = "https://api.x.com/2"
USER_AGENT = "honker/0.1 (+https://github.com/ganso73/honker)"

# Tweet fields honker needs to make a decision. `public_metrics` carries
# like_count, which is the whole point of the threshold.
TWEET_FIELDS = "created_at,public_metrics,referenced_tweets,in_reply_to_user_id,attachments"


class XAPIError(RuntimeError):
    """A non-retryable error response from the X API."""

    def __init__(self, status: int, body: str, url: str):
        super().__init__(f"HTTP {status} from {url}: {body[:400]}")
        self.status = status
        self.body = body


class RateLimited(RuntimeError):
    """The account's quota for an endpoint is exhausted for now."""

    def __init__(self, reset_at: float | None):
        self.reset_at = reset_at
        when = (
            time.strftime("%Y-%m-%d %H:%M:%SZ", time.gmtime(reset_at))
            if reset_at
            else "unknown"
        )
        super().__init__(f"rate limited; quota resets at {when}")


@dataclass
class DeleteResult:
    id: str
    deleted: bool
    note: str = ""


class XClient:
    def __init__(
        self,
        creds: Credentials,
        *,
        max_sleep: float = 900.0,
        max_retries: int = 4,
        timeout: float = 30.0,
    ):
        self._creds = creds
        self._max_sleep = max_sleep
        self._max_retries = max_retries
        self._timeout = timeout

    # ---------------------------------------------------------------- HTTP

    def _request(
        self,
        method: str,
        path: str,
        *,
        query: dict[str, str] | None = None,
        body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        url = f"{API_ROOT}{path}"
        query = {k: str(v) for k, v in (query or {}).items()}
        full_url = url + (f"?{urllib.parse.urlencode(query)}" if query else "")

        payload = json.dumps(body).encode("utf-8") if body is not None else None
        attempt = 0

        while True:
            attempt += 1
            request = urllib.request.Request(full_url, data=payload, method=method.upper())
            request.add_header(
                "Authorization", authorization_header(method, url, self._creds, query)
            )
            request.add_header("User-Agent", USER_AGENT)
            if payload is not None:
                request.add_header("Content-Type", "application/json")

            try:
                with urllib.request.urlopen(request, timeout=self._timeout) as response:
                    raw = response.read().decode("utf-8")
                    return json.loads(raw) if raw else {}
            except urllib.error.HTTPError as exc:
                raw = exc.read().decode("utf-8", "replace")
                if exc.code == 429:
                    self._wait_for_reset(exc)
                    continue
                # 5xx is worth retrying with backoff; 4xx is a real answer.
                if exc.code >= 500 and attempt <= self._max_retries:
                    delay = min(2**attempt, 60)
                    log.warning("HTTP %s from X; retrying in %ss", exc.code, delay)
                    time.sleep(delay)
                    continue
                raise XAPIError(exc.code, raw, full_url) from exc
            except urllib.error.URLError as exc:
                if attempt > self._max_retries:
                    raise
                delay = min(2**attempt, 60)
                log.warning("network error (%s); retrying in %ss", exc.reason, delay)
                time.sleep(delay)

    def _wait_for_reset(self, exc: urllib.error.HTTPError) -> None:
        """Sleep until the quota window rolls over, or give up if it's too far off."""
        reset_header = exc.headers.get("x-rate-limit-reset")
        retry_after = exc.headers.get("retry-after")

        reset_at: float | None = None
        if reset_header and reset_header.isdigit():
            reset_at = float(reset_header)
        elif retry_after and retry_after.isdigit():
            reset_at = time.time() + float(retry_after)

        wait = (reset_at - time.time() + 1) if reset_at else 60.0
        if wait <= 0:
            wait = 1.0
        if wait > self._max_sleep:
            raise RateLimited(reset_at)
        log.warning("rate limited by X; sleeping %.0fs for the window to reset", wait)
        time.sleep(wait)

    # ------------------------------------------------------------- reading

    def me(self) -> dict[str, Any]:
        """The authenticated user, including their pinned tweet id."""
        data = self._request(
            "GET", "/users/me", query={"user.fields": "pinned_tweet_id,username"}
        )
        return data.get("data", {})

    def timeline(
        self, user_id: str, *, max_pages: int | None = None, page_size: int = 100
    ) -> Iterator[dict[str, Any]]:
        """Yield raw tweet objects from the user's timeline, newest first.

        X caps this endpoint at roughly the most recent 3,200 tweets regardless
        of paging, which is why the archive source exists.
        """
        token: str | None = None
        pages = 0
        while True:
            query = {
                "max_results": str(page_size),
                "tweet.fields": TWEET_FIELDS,
            }
            if token:
                query["pagination_token"] = token

            payload = self._request("GET", f"/users/{user_id}/tweets", query=query)
            for item in payload.get("data", []) or []:
                yield item

            pages += 1
            token = (payload.get("meta") or {}).get("next_token")
            if not token:
                return
            if max_pages is not None and pages >= max_pages:
                log.info("stopping timeline paging at the --max-pages limit")
                return

    # ------------------------------------------------------------ deleting

    def delete_tweet(self, tweet_id: str) -> DeleteResult:
        """Delete one tweet. Already-gone tweets count as success, not failure."""
        try:
            payload = self._request("DELETE", f"/tweets/{tweet_id}")
        except XAPIError as exc:
            if exc.status in (403, 404):
                return DeleteResult(tweet_id, True, note="already gone or not deletable")
            raise
        deleted = bool((payload.get("data") or {}).get("deleted"))
        return DeleteResult(tweet_id, deleted, "" if deleted else "API reported no deletion")
