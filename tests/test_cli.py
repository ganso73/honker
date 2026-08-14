"""End-to-end CLI tests driven off an archive file and a fake X client.

These lock down the safety guarantees: a bare run never deletes, `--execute`
deletes exactly what the plan showed, caps hold, and the ledger stops a second
run from deleting the same tweet twice.
"""

import json

import pytest

from honker import cli
from honker.client import DeleteResult
from honker.oauth import Credentials

ARCHIVE_JS = """window.YTD.tweets.part0 = [
  {"tweet": {"id_str": "1", "created_at": "Wed Nov 27 17:53:00 +0000 2019",
             "full_text": "old and ignored", "favorite_count": "0"}},
  {"tweet": {"id_str": "2", "created_at": "Wed Nov 27 18:00:00 +0000 2019",
             "full_text": "old and beloved", "favorite_count": "500"}},
  {"tweet": {"id_str": "3", "created_at": "Mon Mar 04 12:00:00 +0000 2024",
             "full_text": "recent and ignored", "favorite_count": "1"}},
  {"tweet": {"id_str": "4", "created_at": "Tue Jan 15 12:00:00 +0000 2013",
             "full_text": "ancient and ignored", "favorite_count": "2"}}
]"""


class FakeClient:
    """Stands in for XClient; records every deletion it is asked to perform."""

    def __init__(self, *args, **kwargs):
        self.deleted: list[str] = []

    def me(self):
        return {"id": "me", "username": "tester", "pinned_tweet_id": "4"}

    def delete_tweet(self, tweet_id):
        self.deleted.append(tweet_id)
        return DeleteResult(tweet_id, True)


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    (tmp_path / "tweets.js").write_text(ARCHIVE_JS, encoding="utf-8")

    client = FakeClient()
    monkeypatch.setattr(cli, "XClient", lambda *a, **k: client)
    monkeypatch.setattr(
        cli, "load_credentials", lambda *a, **k: Credentials("k", "s", "t", "ts")
    )
    # Non-interactive: never block on the confirmation prompt.
    monkeypatch.setattr(cli.sys.stdin, "isatty", lambda: False)
    return tmp_path, client


BASE = ["purge", "--source", "archive", "--archive", "tweets.js",
        "--like-threshold", "10", "--before", "2024-01-01", "--delay", "0"]


def test_dry_run_deletes_nothing(workspace, capsys):
    _, client = workspace
    assert cli.main(BASE) == 0
    assert client.deleted == []
    assert "Dry run" in capsys.readouterr().out


def test_execute_deletes_only_matching_tweets(workspace):
    _, client = workspace
    assert cli.main(BASE + ["--execute", "--yes"]) == 0
    # 1 matches; 2 is too popular; 3 is too recent; 4 is pinned.
    assert client.deleted == ["1"]


def test_pinned_protection_can_be_lifted(workspace):
    _, client = workspace
    assert cli.main(BASE + ["--execute", "--yes", "--delete-pinned"]) == 0
    assert client.deleted == ["4", "1"]  # oldest first


def test_max_deletions_caps_the_run_and_takes_the_oldest(workspace):
    _, client = workspace
    cli.main(BASE + ["--execute", "--yes", "--delete-pinned", "--max-deletions", "1"])
    assert client.deleted == ["4"]


def test_ledger_prevents_a_second_run_from_repeating_work(workspace):
    workdir, client = workspace
    cli.main(BASE + ["--execute", "--yes"])
    assert client.deleted == ["1"]

    ledger = json.loads((workdir / "state" / "deleted.jsonl").read_text().strip())
    assert ledger["id"] == "1"

    cli.main(BASE + ["--execute", "--yes"])
    assert client.deleted == ["1"]  # unchanged: nothing new to do


def test_keep_pattern_spares_matching_tweets(workspace):
    _, client = workspace
    cli.main(BASE + ["--execute", "--yes", "--keep-pattern", "beloved|ignored"])
    assert client.deleted == []


def test_json_output_lists_the_planned_deletions(workspace, capsys):
    cli.main(BASE + ["--json"])
    payload = json.loads(capsys.readouterr().out)
    assert [t["id"] for t in payload["to_delete"]] == ["1"]
    assert payload["criteria"]["like_threshold"] == 10


def test_relative_dates_are_accepted(workspace):
    _, client = workspace
    args = ["purge", "--source", "archive", "--archive", "tweets.js",
            "--like-threshold", "10", "--before", "365d", "--delay", "0",
            "--execute", "--yes"]
    assert cli.main(args) == 0
    assert set(client.deleted) == {"1", "3"}  # everything older than a year


def test_missing_criteria_is_a_clear_error(workspace, capsys):
    assert cli.main(["purge", "--source", "archive", "--archive", "tweets.js"]) == 2
    assert "--like-threshold" in capsys.readouterr().err


def test_archive_source_requires_an_archive_path(workspace, capsys):
    code = cli.main(["purge", "--source", "archive", "--like-threshold", "5",
                     "--before", "2024-01-01"])
    assert code == 2
    assert "--archive" in capsys.readouterr().err


def test_config_file_supplies_defaults(workspace):
    workdir, client = workspace
    (workdir / "honker.toml").write_text(
        '[criteria]\nlike_threshold = 10\nbefore = "2024-01-01"\n'
        '[source]\nsource = "archive"\narchive = "tweets.js"\n'
        "[run]\ndelay = 0\n",
        encoding="utf-8",
    )
    assert cli.main(["purge", "--execute", "--yes"]) == 0
    assert client.deleted == ["1"]


def test_cli_flags_override_the_config_file(workspace):
    workdir, client = workspace
    (workdir / "honker.toml").write_text(
        '[criteria]\nlike_threshold = 10\nbefore = "2024-01-01"\n'
        '[source]\nsource = "archive"\narchive = "tweets.js"\n'
        "[run]\ndelay = 0\n",
        encoding="utf-8",
    )
    # A threshold of 1000 should now sweep up the beloved tweet too.
    assert cli.main(["purge", "--execute", "--yes", "--like-threshold", "1000"]) == 0
    assert client.deleted == ["1", "2"]
