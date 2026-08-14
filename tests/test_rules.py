from datetime import datetime, timedelta, timezone

import pytest

from honker.models import Tweet
from honker.rules import Policy, plan, selected

CUTOFF = datetime(2024, 1, 1, tzinfo=timezone.utc)


def tweet(**overrides):
    base = dict(
        id="1",
        created_at=datetime(2020, 5, 1, tzinfo=timezone.utc),
        like_count=0,
    )
    return Tweet(**{**base, **overrides})


def policy(**overrides):
    return Policy(**{"like_threshold": 10, "before": CUTOFF, **overrides})


# --------------------------------------------------------------- criteria


@pytest.mark.parametrize(
    "likes,expected",
    [(0, True), (9, True), (10, False), (11, False)],
)
def test_like_threshold_is_strictly_below(likes, expected):
    assert policy().evaluate(tweet(like_count=likes)).delete is expected


@pytest.mark.parametrize(
    "when,expected",
    [
        (datetime(2023, 12, 31, 23, 59, 59, tzinfo=timezone.utc), True),
        (datetime(2024, 1, 1, tzinfo=timezone.utc), False),
        (datetime(2024, 1, 1, 0, 0, 1, tzinfo=timezone.utc), False),
    ],
)
def test_before_is_strictly_before(when, expected):
    assert policy().evaluate(tweet(created_at=when)).delete is expected


def test_both_criteria_must_hold():
    popular_and_old = tweet(like_count=500, created_at=datetime(2019, 1, 1, tzinfo=timezone.utc))
    unpopular_and_recent = tweet(like_count=0, created_at=datetime(2025, 1, 1, tzinfo=timezone.utc))
    assert policy().evaluate(popular_and_old).delete is False
    assert policy().evaluate(unpopular_and_recent).delete is False


def test_naive_cutoff_is_treated_as_utc():
    assert Policy(like_threshold=5, before=datetime(2024, 1, 1)).before.tzinfo is timezone.utc


# ------------------------------------------------------------ protections


def test_keep_ids_wins_over_criteria():
    decision = policy(keep_ids={"1"}).evaluate(tweet())
    assert decision.delete is False
    assert "keep list" in decision.reason


def test_pinned_tweet_is_protected_by_default():
    assert policy(pinned_tweet_id="1").evaluate(tweet()).delete is False


def test_pinned_protection_can_be_disabled():
    assert policy(pinned_tweet_id="1", keep_pinned=False).evaluate(tweet()).delete is True


def test_keep_media():
    assert policy(keep_media=True).evaluate(tweet(has_media=True)).delete is False
    assert policy(keep_media=True).evaluate(tweet(has_media=False)).delete is True


def test_retweets_can_be_excluded():
    rt = tweet(is_retweet=True)
    assert policy().evaluate(rt).delete is True
    assert policy(include_retweets=False).evaluate(rt).delete is False


def test_keep_replies_and_self_threads_are_distinct():
    reply_to_other = tweet(in_reply_to_user_id="999")
    reply_to_self = tweet(in_reply_to_user_id="me")

    assert policy(keep_replies=True).evaluate(reply_to_other).delete is False
    assert policy(keep_replies=True).evaluate(reply_to_self).delete is False

    threads = policy(keep_self_threads=True, own_user_id="me")
    assert threads.evaluate(reply_to_other).delete is True
    assert threads.evaluate(reply_to_self).delete is False


def test_self_thread_protection_is_inert_without_a_known_user_id():
    p = policy(keep_self_threads=True, own_user_id=None)
    assert p.evaluate(tweet(in_reply_to_user_id="me")).delete is True


def test_keep_patterns_are_case_insensitive():
    p = policy(keep_patterns=[r"\bwedding\b"])
    assert p.evaluate(tweet(text="our Wedding day")).delete is False
    assert p.evaluate(tweet(text="a normal tweet")).delete is True


def test_min_age_days_floor():
    now = datetime(2024, 6, 1, tzinfo=timezone.utc)
    recent = tweet(created_at=now - timedelta(days=10))
    p = Policy(like_threshold=10, before=datetime(2025, 1, 1, tzinfo=timezone.utc), min_age_days=30)
    assert p.evaluate(recent, now=now).delete is False
    assert p.evaluate(tweet(created_at=now - timedelta(days=90)), now=now).delete is True


# -------------------------------------------------------------- planning


def test_plan_is_oldest_first_so_caps_take_the_oldest():
    tweets = [
        tweet(id="new", created_at=datetime(2023, 12, 1, tzinfo=timezone.utc)),
        tweet(id="old", created_at=datetime(2015, 1, 1, tzinfo=timezone.utc)),
        tweet(id="mid", created_at=datetime(2019, 6, 1, tzinfo=timezone.utc)),
    ]
    assert [d.tweet.id for d in plan(tweets, policy())] == ["old", "mid", "new"]


def test_selected_filters_to_deletions_only():
    tweets = [tweet(id="a", like_count=0), tweet(id="b", like_count=999)]
    assert [d.tweet.id for d in selected(plan(tweets, policy()))] == ["a"]


def test_decision_records_every_blocking_reason():
    decision = policy(pinned_tweet_id="1").evaluate(tweet(like_count=99))
    assert len(decision.reasons) == 2
    assert "99 likes" in decision.reason and "pinned" in decision.reason
