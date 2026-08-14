from datetime import datetime, timezone

import pytest

from honker.sources import (
    deduplicate,
    load_from_archive,
    parse_archive_text,
    tweet_from_api,
    tweet_from_archive,
)

ARCHIVE_JS = """window.YTD.tweets.part0 = [
  {
    "tweet" : {
      "id_str" : "100",
      "created_at" : "Wed Nov 27 17:53:00 +0000 2019",
      "full_text" : "hello world",
      "favorite_count" : "3",
      "retweet_count" : "1"
    }
  },
  {
    "tweet" : {
      "id_str" : "101",
      "created_at" : "Thu Nov 28 09:00:00 +0000 2019",
      "full_text" : "RT @someone: not mine",
      "favorite_count" : "0",
      "retweet_count" : "0",
      "in_reply_to_user_id_str" : "555",
      "extended_entities" : { "media" : [ { "id_str" : "9" } ] }
    }
  }
]"""


# --------------------------------------------------------------- archive


def test_parse_archive_strips_the_javascript_assignment():
    raw = parse_archive_text(ARCHIVE_JS)
    assert [r["id_str"] for r in raw] == ["100", "101"]


def test_parse_archive_accepts_plain_json_without_the_wrapper():
    raw = parse_archive_text('[{"id_str": "7", "created_at": "x"}]')
    assert raw[0]["id_str"] == "7"


def test_archive_tweet_fields():
    tweet = tweet_from_archive(parse_archive_text(ARCHIVE_JS)[0])
    assert tweet.id == "100"
    assert tweet.like_count == 3  # string counts coerced to int
    assert tweet.created_at == datetime(2019, 11, 27, 17, 53, tzinfo=timezone.utc)
    assert tweet.is_retweet is False
    assert tweet.origin == "archive"


def test_archive_detects_retweets_replies_and_media():
    tweet = tweet_from_archive(parse_archive_text(ARCHIVE_JS)[1])
    assert tweet.is_retweet is True
    assert tweet.is_reply is True
    assert tweet.has_media is True


def test_load_from_archive_finds_tweets_js_inside_a_folder(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    (data / "tweets.js").write_text(ARCHIVE_JS, encoding="utf-8")
    assert len(list(load_from_archive(tmp_path))) == 2


def test_load_from_archive_explains_itself_when_nothing_is_found(tmp_path):
    with pytest.raises(FileNotFoundError, match="tweets.js"):
        list(load_from_archive(tmp_path))


# ------------------------------------------------------------------- api


def test_api_tweet_fields():
    tweet = tweet_from_api(
        {
            "id": "200",
            "created_at": "2021-03-04T05:06:07.000Z",
            "text": "a tweet",
            "public_metrics": {"like_count": 42, "retweet_count": 2},
            "referenced_tweets": [{"type": "retweeted", "id": "199"}],
            "attachments": {"media_keys": ["3_1"]},
        }
    )
    assert tweet.like_count == 42
    assert tweet.is_retweet is True
    assert tweet.has_media is True
    assert tweet.created_at == datetime(2021, 3, 4, 5, 6, 7, tzinfo=timezone.utc)


def test_api_tweet_without_metrics_defaults_to_zero():
    tweet = tweet_from_api({"id": "1", "created_at": "2021-01-01T00:00:00Z"})
    assert tweet.like_count == 0
    assert tweet.is_retweet is False


def test_replies_that_are_not_replies_stay_none():
    tweet = tweet_from_api({"id": "1", "created_at": "2021-01-01T00:00:00Z"})
    assert tweet.in_reply_to_user_id is None
    assert tweet.is_reply is False


# ------------------------------------------------------------ dedup/merge


def test_deduplicate_prefers_live_api_counts_over_stale_archive_counts():
    archive = tweet_from_archive(parse_archive_text(ARCHIVE_JS)[0])
    live = tweet_from_api(
        {
            "id": "100",
            "created_at": "2019-11-27T17:53:00Z",
            "public_metrics": {"like_count": 900},
        }
    )
    for order in ([archive, live], [live, archive]):
        merged = deduplicate(order)
        assert len(merged) == 1
        assert merged[0].like_count == 900


def test_deduplicate_sorts_newest_first():
    tweets = [tweet_from_archive(r) for r in parse_archive_text(ARCHIVE_JS)]
    assert [t.id for t in deduplicate(tweets)] == ["101", "100"]
