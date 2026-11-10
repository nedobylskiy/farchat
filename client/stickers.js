import { h } from "preact";
import { useEffect, useState } from "preact/hooks";
import htm from "htm";
const html = htm.bind(h);
export const STICKER_PACK = "farchat-protogen-v1";
export const STICKERS = Object.freeze([
  { id: "01", file: "joy", label: "Happy protogen" },
  { id: "02", file: "laugh", label: "Laughing protogen" },
  { id: "03", file: "love", label: "Loving protogen" },
  { id: "04", file: "sad", label: "Sad protogen" },
  { id: "05", file: "surprise", label: "Surprised protogen" },
  { id: "06", file: "angry", label: "Angry protogen" },
]);
export function findSticker(pack, id) {
  return pack === STICKER_PACK
    ? STICKERS.find((sticker) => sticker.id === id)
    : undefined;
}
let assets;
function loadAssets() {
  // Fetch the entire fixed pack, never just the selected emotion. Rendering a
  // message uses a local Blob URL so asset requests cannot disclose its ID.
  return (assets ??= Promise.all(
    STICKERS.map(async (sticker) => {
      const response = await fetch(
        `/stickers/protogen-v1/${sticker.file}.webp`,
        {
          cache: "force-cache",
        },
      );
      if (!response.ok) throw Error("Sticker pack unavailable");
      const blob = await response.blob();
      if (!blob.type.startsWith("image/")) throw Error("Invalid sticker asset");
      return [sticker.id, blob];
    }),
  )
    .then((entries) =>
      Object.fromEntries(
        entries.map(([id, blob]) => [id, URL.createObjectURL(blob)]),
      ),
    )
    .catch((error) => {
      assets = null;
      throw error;
    }));
}
export function StickerImage({ pack, id }) {
  const sticker = findSticker(pack, id),
    [url, setUrl] = useState("");
  useEffect(() => {
    let active = true;
    setUrl("");
    if (sticker)
      loadAssets()
        .then((images) => {
          if (active) setUrl(images[id]);
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [pack, id]);
  return sticker
    ? url
      ? html`<img
          class="protogen-sticker"
          src=${url}
          alt=${sticker.label + " sticker"}
          draggable="false"
        />`
      : html`<span class="sticker-loading">${sticker.label}</span>`
    : html`<p>Unsupported sticker</p>`;
}
