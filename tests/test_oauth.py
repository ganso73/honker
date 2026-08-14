import re

from honker.oauth import Credentials, authorization_header, percent_encode

# The worked example from X's own "Creating a signature" documentation. The
# signature base string does not distinguish query parameters from form-encoded
# body parameters, so passing that example's body params as `query` exercises
# exactly the same normalization and HMAC path.
EXAMPLE_CREDS = Credentials(
    consumer_key="xvz1evFS4wEEPTGEFPHBog",
    consumer_secret="kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
    access_token="370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
    access_token_secret="LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
)
EXAMPLE_SIGNATURE = "hCtSmYh+iHYCEqBWrE7C7hYmtUk="


def signature_from(header: str) -> str:
    from urllib.parse import unquote

    return unquote(re.search(r'oauth_signature="([^"]+)"', header).group(1))


def test_matches_the_documented_reference_signature():
    header = authorization_header(
        "POST",
        "https://api.twitter.com/1.1/statuses/update.json",
        EXAMPLE_CREDS,
        query={
            "status": "Hello Ladies + Gentlemen, a signed OAuth request!",
            "include_entities": "true",
        },
        nonce="kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg",
        timestamp=1318622958,
    )
    assert signature_from(header) == EXAMPLE_SIGNATURE


def test_percent_encoding_follows_rfc3986():
    assert percent_encode("Ladies + Gentlemen") == "Ladies%20%2B%20Gentlemen"
    assert percent_encode("-._~") == "-._~"  # unreserved, must stay literal
    assert percent_encode("/") == "%2F"
    assert percent_encode("héllo") == "h%C3%A9llo"


def test_header_carries_every_required_oauth_field():
    header = authorization_header("DELETE", "https://api.x.com/2/tweets/123", EXAMPLE_CREDS)
    assert header.startswith("OAuth ")
    for field in (
        "oauth_consumer_key",
        "oauth_nonce",
        "oauth_signature",
        "oauth_signature_method",
        "oauth_timestamp",
        "oauth_token",
        "oauth_version",
    ):
        assert f'{field}="' in header


def test_secrets_never_appear_in_the_header():
    header = authorization_header("DELETE", "https://api.x.com/2/tweets/123", EXAMPLE_CREDS)
    assert EXAMPLE_CREDS.consumer_secret not in header
    assert EXAMPLE_CREDS.access_token_secret not in header


def test_nonce_differs_between_calls():
    url = "https://api.x.com/2/tweets/123"
    first = authorization_header("DELETE", url, EXAMPLE_CREDS)
    second = authorization_header("DELETE", url, EXAMPLE_CREDS)
    assert signature_from(first) != signature_from(second)


def test_query_in_the_url_is_rejected():
    import pytest

    with pytest.raises(ValueError, match="query"):
        authorization_header("GET", "https://api.x.com/2/users/me?a=b", EXAMPLE_CREDS)


def test_redacted_credentials_show_only_the_token_tail():
    redacted = EXAMPLE_CREDS.redacted()
    assert redacted == "<credentials for token ...JAEb>"
    assert EXAMPLE_CREDS.access_token not in redacted
