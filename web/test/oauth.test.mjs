import { test } from "node:test";
import assert from "node:assert/strict";

import { authorizationHeader, percentEncode } from "../src/oauth.js";

// The worked example from X's own "Creating a signature" documentation —
// the same vector the Python implementation is held to.
const EXAMPLE_CREDS = {
  consumerKey: "xvz1evFS4wEEPTGEFPHBog",
  consumerSecret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
  accessToken: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
  accessTokenSecret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
};
const EXAMPLE_SIGNATURE = "hCtSmYh+iHYCEqBWrE7C7hYmtUk=";

const signatureFrom = (header) =>
  decodeURIComponent(/oauth_signature="([^"]+)"/.exec(header)[1]);

test("matches the documented reference signature", async () => {
  const header = await authorizationHeader(
    "POST",
    "https://api.twitter.com/1.1/statuses/update.json",
    EXAMPLE_CREDS,
    {
      status: "Hello Ladies + Gentlemen, a signed OAuth request!",
      include_entities: "true",
    },
    { nonce: "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg", timestamp: 1318622958 },
  );
  assert.equal(signatureFrom(header), EXAMPLE_SIGNATURE);
});

test("percent encoding follows RFC 3986", () => {
  assert.equal(percentEncode("Ladies + Gentlemen"), "Ladies%20%2B%20Gentlemen");
  assert.equal(percentEncode("-._~"), "-._~"); // unreserved, must stay literal
  assert.equal(percentEncode("/"), "%2F");
  assert.equal(percentEncode("!'()*"), "%21%27%28%29%2A"); // JS-specific gap
  assert.equal(percentEncode("héllo"), "h%C3%A9llo");
});

test("header carries every required oauth field and no secrets", async () => {
  const header = await authorizationHeader(
    "DELETE",
    "https://api.x.com/2/tweets/123",
    EXAMPLE_CREDS,
  );
  assert.ok(header.startsWith("OAuth "));
  for (const field of [
    "oauth_consumer_key",
    "oauth_nonce",
    "oauth_signature",
    "oauth_signature_method",
    "oauth_timestamp",
    "oauth_token",
    "oauth_version",
  ]) {
    assert.ok(header.includes(`${field}="`), field);
  }
  assert.ok(!header.includes(EXAMPLE_CREDS.consumerSecret));
  assert.ok(!header.includes(EXAMPLE_CREDS.accessTokenSecret));
});

test("nonce differs between calls", async () => {
  const url = "https://api.x.com/2/tweets/123";
  const first = await authorizationHeader("DELETE", url, EXAMPLE_CREDS);
  const second = await authorizationHeader("DELETE", url, EXAMPLE_CREDS);
  assert.notEqual(signatureFrom(first), signatureFrom(second));
});

test("query in the URL is rejected", async () => {
  await assert.rejects(
    authorizationHeader("GET", "https://api.x.com/2/users/me?a=b", EXAMPLE_CREDS),
    /query/,
  );
});
