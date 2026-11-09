import { readdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const assets = (await readdir("dist/assets")).map((name) => "/assets/" + name);
const paths = ["/", "/icon.svg", "/manifest.webmanifest", ...assets];
const hash = createHash("sha256");
for (const path of paths)
  hash.update(
    await readFile("dist/" + (path === "/" ? "index.html" : path.slice(1))),
  );
const source = (await readFile("public/sw.js", "utf8"))
  .replace("farchat-shell-v1", "farchat-" + hash.digest("hex").slice(0, 16))
  .replace(
    '["/", "/icon.svg", "/manifest.webmanifest"]',
    JSON.stringify(paths),
  );
await writeFile("dist/sw.js", source);
