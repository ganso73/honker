"""OAuth 1.0a (HMAC-SHA1) request signing.

The X API v2 endpoints honker uses all act on behalf of a specific user, so
they need user-context auth. OAuth 1.0a is the only user-context scheme that
works with a static set of credentials -- OAuth 2.0 user context needs an
interactive authorization redirect and token refresh, which a cron job cannot
do unattended. Everything here is stdlib so the tool runs with no install step.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
import time
import urllib.parse
from dataclasses import dataclass

# RFC 3986 unreserved characters. urllib's default `safe` set is not the same,
# so the safe list is spelled out; a mismatch here silently breaks signatures.
_UNRESERVED = "-._~"


def percent_encode(value: object) -> str:
    """Percent-encode per RFC 3986, as OAuth 1.0a section 3.6 requires."""
    return urllib.parse.quote(str(value), safe=_UNRESERVED)


@dataclass(frozen=True)
class Credentials:
    """An X app's consumer key/secret plus a user's access token/secret."""

    consumer_key: str
    consumer_secret: str
    access_token: str
    access_token_secret: str

    def redacted(self) -> str:
        tail = self.access_token[-4:] if len(self.access_token) >= 4 else "?"
        return f"<credentials for token ...{tail}>"


def _signature_base_string(
    method: str, base_url: str, params: dict[str, str]
) -> str:
    normalized = "&".join(
        f"{percent_encode(k)}={percent_encode(v)}"
        for k, v in sorted(params.items(), key=lambda kv: (percent_encode(kv[0]), percent_encode(kv[1])))
    )
    return "&".join(
        [method.upper(), percent_encode(base_url), percent_encode(normalized)]
    )


def authorization_header(
    method: str,
    url: str,
    creds: Credentials,
    query: dict[str, str] | None = None,
    *,
    nonce: str | None = None,
    timestamp: int | None = None,
) -> str:
    """Build the `Authorization:` header value for a signed request.

    `url` must not carry a query string -- pass those as `query` so they can be
    folded into the signature base string. Request bodies are excluded from the
    signature, which is correct for the JSON bodies the X API v2 uses.
    """
    if "?" in url:
        raise ValueError("pass query parameters via `query`, not in the URL")

    oauth_params = {
        "oauth_consumer_key": creds.consumer_key,
        "oauth_nonce": nonce or secrets.token_hex(16),
        "oauth_signature_method": "HMAC-SHA1",
        "oauth_timestamp": str(timestamp if timestamp is not None else int(time.time())),
        "oauth_token": creds.access_token,
        "oauth_version": "1.0",
    }

    to_sign = {**oauth_params, **{k: str(v) for k, v in (query or {}).items()}}
    base = _signature_base_string(method, url, to_sign)
    signing_key = (
        f"{percent_encode(creds.consumer_secret)}&{percent_encode(creds.access_token_secret)}"
    )
    digest = hmac.new(
        signing_key.encode("utf-8"), base.encode("utf-8"), hashlib.sha1
    ).digest()
    oauth_params["oauth_signature"] = base64.b64encode(digest).decode("ascii")

    rendered = ", ".join(
        f'{percent_encode(k)}="{percent_encode(v)}"'
        for k, v in sorted(oauth_params.items())
    )
    return f"OAuth {rendered}"
