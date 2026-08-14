import json
from datetime import datetime, timezone

from honker.ledger import Ledger
from honker.models import Tweet


def make_tweet(tweet_id="1", text="something regrettable"):
    return Tweet(
        id=tweet_id,
        created_at=datetime(2019, 1, 1, tzinfo=timezone.utc),
        like_count=2,
        text=text,
    )


def test_records_are_appended_as_jsonl(tmp_path):
    ledger = Ledger(tmp_path / "deleted.jsonl")
    ledger.record(make_tweet("1"))
    ledger.record(make_tweet("2"))

    lines = (tmp_path / "deleted.jsonl").read_text().strip().splitlines()
    assert [json.loads(line)["id"] for line in lines] == ["1", "2"]


def test_main_ledger_never_contains_tweet_text(tmp_path):
    """Committing deleted tweets' text would republish what was just deleted."""
    ledger = Ledger(tmp_path / "deleted.jsonl")
    ledger.record(make_tweet(text="a very regrettable opinion"))
    contents = (tmp_path / "deleted.jsonl").read_text()
    assert "regrettable" not in contents
    assert "text" not in json.loads(contents)


def test_transcript_captures_text_when_asked(tmp_path):
    ledger = Ledger(tmp_path / "deleted.jsonl", transcript=tmp_path / "transcript.jsonl")
    ledger.record(make_tweet(text="a very regrettable opinion"))
    entry = json.loads((tmp_path / "transcript.jsonl").read_text())
    assert entry["text"] == "a very regrettable opinion"


def test_known_ids_survive_a_reload(tmp_path):
    path = tmp_path / "deleted.jsonl"
    Ledger(path).record(make_tweet("42"))
    assert Ledger(path).known_ids == {"42"}


def test_known_ids_is_empty_when_no_ledger_exists(tmp_path):
    assert Ledger(tmp_path / "missing.jsonl").known_ids == set()


def test_malformed_lines_are_skipped_not_fatal(tmp_path):
    path = tmp_path / "deleted.jsonl"
    path.write_text('{"id": "1"}\nnot json\n\n{"no_id": true}\n{"id": "2"}\n')
    assert Ledger(path).known_ids == {"1", "2"}


def test_filter_unseen_drops_already_deleted_tweets(tmp_path):
    path = tmp_path / "deleted.jsonl"
    ledger = Ledger(path)
    ledger.record(make_tweet("1"))
    remaining = ledger.filter_unseen([make_tweet("1"), make_tweet("2")])
    assert [t.id for t in remaining] == ["2"]
