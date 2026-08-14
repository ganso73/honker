/**
 * Password login with a signed, HttpOnly session cookie.
 *
 * The site can delete tweets, so it fails closed: no ADMIN_PASSWORD secret
 * means no API access at all. The cookie signing key is derived from the
 * password, so rotating the password invalidates every open session.
 *
 * Comparisons hash both sides first — string comparison of two digests leaks
 * nothing useful about the password itself.
 */

const COOKIE = "honker_session";
const SESSION_TTL_S = 7 * 24 * 3600;
const COOKIE_ATTRS = "Path=/; HttpOnly; Secure; SameSite=Strict";

export const CLEAR_COOKIE = `${COOKIE}=; Max-Age=0; ${COOKIE_ATTRS}`;

const encoder = new TextEncoder();

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signingKey(env) {
  const material = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`honker-session-key|${env.ADMIN_PASSWORD}`),
  );
  return crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
}

async function signature(env, expiry) {
  const key = await signingKey(env);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`honker-v1|${expiry}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function checkPassword(env, candidate) {
  if (!env.ADMIN_PASSWORD) return false;
  const [a, b] = await Promise.all([sha256Hex(candidate), sha256Hex(env.ADMIN_PASSWORD)]);
  return a === b;
}

export async function issueCookie(env) {
  const expiry = Math.floor(Date.now() / 1000) + SESSION_TTL_S;
  const sig = await signature(env, expiry);
  return `${COOKIE}=${expiry}.${sig}; Max-Age=${SESSION_TTL_S}; ${COOKIE_ATTRS}`;
}

export async function isAuthed(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const cookies = request.headers.get("cookie") || "";
  const match = cookies.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!match) return false;

  const [expiry, sig] = match[1].split(".");
  if (!expiry || !sig || Number(expiry) * 1000 < Date.now()) return false;

  const expected = await signature(env, expiry);
  const [a, b] = await Promise.all([sha256Hex(sig), sha256Hex(expected)]);
  return a === b;
}
