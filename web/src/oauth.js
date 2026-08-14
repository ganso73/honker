/**
 * OAuth 1.0a (HMAC-SHA1) request signing, on Web Crypto.
 *
 * The X API v2 endpoints honker uses all act on behalf of a specific user, so
 * they need user-context auth. OAuth 1.0a is the only user-context scheme that
 * works with a static set of credentials — OAuth 2.0 user context needs an
 * interactive redirect and token refresh, which a cron trigger cannot do
 * unattended. This is a direct port of the Python implementation and is tested
 * against the same reference signature from X's documentation.
 */

/** Percent-encode per RFC 3986, as OAuth 1.0a section 3.6 requires.
 *  encodeURIComponent leaves !'()* unencoded; RFC 3986 does not. */
export function percentEncode(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function randomNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha1Base64(key, message) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(message),
  );
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

/**
 * Build the `Authorization:` header value for a signed request.
 *
 * `url` must not carry a query string — pass those as `query` so they can be
 * folded into the signature base string. Request bodies are excluded from the
 * signature, which is correct for the JSON bodies the X API v2 uses.
 */
export async function authorizationHeader(
  method,
  url,
  creds,
  query = {},
  { nonce, timestamp } = {},
) {
  if (url.includes("?")) {
    throw new Error("pass query parameters via `query`, not in the URL");
  }

  const oauth = {
    oauth_consumer_key: creds.consumerKey,
    oauth_nonce: nonce ?? randomNonce(),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(timestamp ?? Math.floor(Date.now() / 1000)),
    oauth_token: creds.accessToken,
    oauth_version: "1.0",
  };

  const toSign = Object.entries({ ...oauth, ...query })
    .map(([k, v]) => [percentEncode(k), percentEncode(v)])
    .sort(([ak, av], [bk, bv]) =>
      ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
    )
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const base = [
    method.toUpperCase(),
    percentEncode(url),
    percentEncode(toSign),
  ].join("&");
  const signingKey = `${percentEncode(creds.consumerSecret)}&${percentEncode(creds.accessTokenSecret)}`;
  oauth.oauth_signature = await hmacSha1Base64(signingKey, base);

  const rendered = Object.entries(oauth)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
    .join(", ");
  return `OAuth ${rendered}`;
}
