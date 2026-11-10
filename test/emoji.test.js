import { test } from "node:test";
import assert from "node:assert/strict";
import { stickerEmojiCount } from "../client/emoji.js";
test("emoji stickers count complete graphemes and reject ordinary text", () => {
  for (const emoji of [
    "😀",
    "❤️",
    "☺️",
    "👍🏽",
    "👩🏽‍💻",
    "👨‍👩‍👧‍👦",
    "🇺🇦",
    "1️⃣",
    "#️⃣",
    "🏳️‍🌈",
    "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}",
  ]) {
    assert.equal(stickerEmojiCount(emoji), 1, emoji);
    assert.equal(stickerEmojiCount(emoji + " 😀"), 2, emoji);
  }
  assert.equal(stickerEmojiCount("  😀\n ❤️  "), 2);
  for (const text of [
    "",
    "   ",
    "hello 😀",
    "😀!",
    "😀😀😀",
    "1",
    "#",
    "🇺",
    "🇺 🇦",
    "👍 🏽",
    "🏽",
    "😀\u200D",
    "☺︎",
    "a".repeat(20000),
  ])
    assert.equal(stickerEmojiCount(text), 0, text.slice(0, 20));
});
