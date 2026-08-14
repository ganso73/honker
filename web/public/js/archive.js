/**
 * Parsing an exported X data archive's tweets.js — entirely in the browser.
 *
 * The archive contains DMs and personal data, so the file itself never leaves
 * the machine: honker parses it locally and sends the Worker only the minimal
 * per-tweet fields a deletion decision needs.
 */

// tweets.js is JSON with a JavaScript assignment glued to the front.
const JS_PREFIX = /^\s*window\.YTD\.[A-Za-z0-9_]+\.part\d+\s*=\s*/;

// Archive timestamps look like "Wed Nov 27 17:53:00 +0000 2019". Parsed by
// hand for determinism — Date.parse on this format is engine-dependent.
const ARCHIVE_TIME =
  /^\w{3} (\w{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/;
const MONTHS = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

export function parseArchiveDate(text) {
  const m = ARCHIVE_TIME.exec(String(text).trim());
  if (!m) throw new Error(`unrecognized archive timestamp: ${text}`);
  const [, mon, day, hh, mm, ss, sign, offH, offM, year] = m;
  const utc = Date.UTC(Number(year), MONTHS[mon], Number(day), Number(hh), Number(mm), Number(ss));
  const offset = (Number(offH) * 60 + Number(offM)) * 60_000 * (sign === "-" ? -1 : 1);
  return new Date(utc - offset);
}

/** Parse tweets.js (or plain tweets.json) into raw tweet records. */
export function parseArchiveText(content) {
  let stripped = String(content).replace(JS_PREFIX, "").trim();
  if (stripped.endsWith(";")) stripped = stripped.slice(0, -1);
  const entries = JSON.parse(stripped);
  // Newer archives wrap each record as {"tweet": {...}}; older ones don't.
  return entries.map((entry) => entry.tweet ?? entry);
}

export function normalizeArchiveTweet(raw) {
  const text = raw.full_text ?? raw.text ?? "";
  const media = (raw.extended_entities ?? raw.entities ?? {}).media;
  return {
    id: String(raw.id_str ?? raw.id),
    createdAt: parseArchiveDate(raw.created_at).toISOString(),
    likeCount: Number(raw.favorite_count) || 0,
    retweetCount: Number(raw.retweet_count) || 0,
    text,
    // The archive has no retweet flag; the "RT @" prefix is the only signal.
    isRetweet: text.startsWith("RT @"),
    inReplyToUserId: raw.in_reply_to_user_id_str ? String(raw.in_reply_to_user_id_str) : null,
    hasMedia: Boolean(media && media.length),
    origin: "archive",
  };
}

/** Parse one or more tweets.js / tweets-part*.js files' contents into
 *  normalized tweets, skipping unparseable records rather than failing. */
export function loadArchive(contents) {
  const tweets = [];
  let skipped = 0;
  for (const content of contents) {
    for (const raw of parseArchiveText(content)) {
      try {
        tweets.push(normalizeArchiveTweet(raw));
      } catch {
        skipped += 1;
      }
    }
  }
  return { tweets, skipped };
}
