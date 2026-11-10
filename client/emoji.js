// Count visible emoji, not UTF-16 code units: families, skin tones and flags
// each occupy one grapheme. Plain text and three or more emoji stay normal.
const segmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;
const emoji =
  /^(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*(?:[\u{E0020}-\u{E007E}]+\u{E007F})?)$/u;
export function stickerEmojiCount(text) {
  if (!segmenter || typeof text !== "string" || text.length > 256) return 0;
  let count = 0;
  for (const { segment } of segmenter.segment(text.trim())) {
    if (/^\s+$/u.test(segment)) continue;
    if (!emoji.test(segment) || ++count > 2) return 0;
  }
  return count;
}
