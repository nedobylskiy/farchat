import { findSticker } from "./stickers.js";
import { h } from "preact";
import htm from "htm";
const html = htm.bind(h);
export function messageQuote(message) {
  const text =
    message.type === "text" && typeof message.text === "string"
      ? message.text
      : message.type === "sticker"
        ? "Sticker · " +
          (findSticker(message.pack, message.sticker)?.label || "Unknown")
        : message.type === "voice"
          ? "Voice message"
          : message.type === "file"
            ? "Attachment · " +
              (typeof message.name === "string" ? message.name : "File")
            : "Encrypted message";
  return text.slice(0, 280);
}
export function ReplyQuote({ reply, messages, author, onJump }) {
  if (
    !reply ||
    typeof reply.id !== "string" ||
    reply.id.length > 100 ||
    typeof reply.from !== "string" ||
    reply.from.length > 100 ||
    typeof reply.quote !== "string"
  )
    return null;
  const original = messages.find(
    (message) => message.id === reply.id && message.from === reply.from,
  );
  return html`<button
    type="button"
    class="reply-quote"
    aria-label="View original message"
    disabled=${!original}
    onClick=${() => onJump(original)}
  >
    <strong>${author}</strong
    ><span
      >${original ? messageQuote(original) : reply.quote.slice(0, 280)}</span
    >
  </button>`;
}
