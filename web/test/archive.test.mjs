import { test } from "node:test";
import assert from "node:assert/strict";

import {
  loadArchive,
  normalizeArchiveTweet,
  parseArchiveDate,
  parseArchiveText,
} from "../public/js/archive.js";

const ARCHIVE_JS = `window.YTD.tweets.part0 = [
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
      "in_reply_to_user_id_str" : "555",
      "extended_entities" : { "media" : [ { "id_str" : "9" } ] }
    }
  }
]`;

test("strips the JavaScript assignment wrapper", () => {
  assert.deepEqual(parseArchiveText(ARCHIVE_JS).map((r) => r.id_str), ["100", "101"]);
});

test("accepts plain JSON without the wrapper", () => {
  assert.equal(parseArchiveText('[{"id_str": "7"}]')[0].id_str, "7");
});

test("archive timestamps parse deterministically as UTC", () => {
  assert.equal(
    parseArchiveDate("Wed Nov 27 17:53:00 +0000 2019").toISOString(),
    "2019-11-27T17:53:00.000Z",
  );
  // A non-UTC offset, should any ever appear, is honored.
  assert.equal(
    parseArchiveDate("Wed Nov 27 17:53:00 +0200 2019").toISOString(),
    "2019-11-27T15:53:00.000Z",
  );
  assert.throws(() => parseArchiveDate("yesterday-ish"));
});

test("normalization: counts coerced, retweets and media detected", () => {
  const [first, second] = parseArchiveText(ARCHIVE_JS).map(normalizeArchiveTweet);
  assert.equal(first.likeCount, 3); // string count coerced to number
  assert.equal(first.isRetweet, false);
  assert.equal(first.origin, "archive");
  assert.equal(second.isRetweet, true); // "RT @" prefix is the only signal
  assert.equal(second.inReplyToUserId, "555");
  assert.equal(second.hasMedia, true);
});

test("loadArchive merges multiple part files and skips bad records", () => {
  const partTwo = `window.YTD.tweets.part1 = [
    {"tweet": {"id_str": "200", "created_at": "Fri Jan 03 08:00:00 +0000 2020", "full_text": "part two"}},
    {"tweet": {"id_str": "201", "created_at": "not a date", "full_text": "broken"}}
  ]`;
  const { tweets, skipped } = loadArchive([ARCHIVE_JS, partTwo]);
  assert.deepEqual(tweets.map((t) => t.id), ["100", "101", "200"]);
  assert.equal(skipped, 1);
});
