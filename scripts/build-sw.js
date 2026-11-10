import { readdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const assets = (await readdir("dist/assets")).map((name) => "/assets/" + name);
const stickers = (await readdir("dist/stickers/protogen-v1"))
  .sort()
  .map((name) => "/stickers/protogen-v1/" + name);
const paths = [
  "/",
  "/manifest.webmanifest",
  "/icon.png",
  "/icons/icon-192.png",
  "/icons/icon-maskable-512.png",
  "/apple-touch-icon.png",
  "/favicon.ico",
  "/favicon-32.png",
  ...assets,
  ...stickers,
];
const hash = createHash("sha256");
for (const path of paths)
  hash.update(
    await readFile("dist/" + (path === "/" ? "index.html" : path.slice(1))),
  );
const source = (await readFile("public/sw.js", "utf8"))
  .replace("farchat-shell-v1", "farchat-" + hash.digest("hex").slice(0, 16))
  .replace(
    '["/", "/icon.png", "/manifest.webmanifest"]',
    JSON.stringify(paths),
  );
await writeFile("dist/sw.js", source);
