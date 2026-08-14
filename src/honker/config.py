"""Configuration: credentials from the environment, defaults from honker.toml."""

from __future__ import annotations

import os
import tomllib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .oauth import Credentials

ENV_VARS = {
    "consumer_key": "X_API_KEY",
    "consumer_secret": "X_API_SECRET",
    "access_token": "X_ACCESS_TOKEN",
    "access_token_secret": "X_ACCESS_TOKEN_SECRET",
}


class ConfigError(RuntimeError):
    pass


def load_credentials(env: dict[str, str] | None = None) -> Credentials:
    env = env if env is not None else dict(os.environ)
    values = {field: env.get(var, "").strip() for field, var in ENV_VARS.items()}
    missing = sorted(ENV_VARS[f] for f, v in values.items() if not v)
    if missing:
        raise ConfigError(
            "missing X API credentials: "
            + ", ".join(missing)
            + "\nSet them in your environment (or a .env you source) — see README.md."
        )
    return Credentials(**values)


def load_config(path: str | Path | None) -> dict[str, Any]:
    """Read honker.toml if it exists. A missing default file is not an error."""
    if path is None:
        default = Path("honker.toml")
        if not default.is_file():
            return {}
        path = default

    target = Path(path)
    if not target.is_file():
        raise ConfigError(f"config file not found: {target}")
    with target.open("rb") as handle:
        return tomllib.load(handle)


def parse_date(value: str) -> datetime:
    """Accept `2024-01-01`, a full ISO timestamp, or `<N>d` for N days ago."""
    text = value.strip()

    if text.endswith("d") and text[:-1].isdigit():
        from datetime import timedelta

        return datetime.now(timezone.utc) - timedelta(days=int(text[:-1]))

    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ConfigError(
            f"could not read {value!r} as a date. Use YYYY-MM-DD, a full ISO "
            "timestamp, or a relative age like 365d."
        ) from exc
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
