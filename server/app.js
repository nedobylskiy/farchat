import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { createSequelizeStore } from "./sequelize-store.js";
import { createProtocol } from "./protocol.js";
import { createSignals } from "./signals.js";
import { handleRequest, securityHeaders } from "./http.js";
export async function createApp({
  database = process.env.DATABASE_URL,
  storage = process.env.SQLITE_PATH || "farchat.sqlite",
  adminToken = process.env.ADMIN_TOKEN,
  dist = resolve("dist"),
  publicOrigin = process.env.PUBLIC_ORIGIN,
} = {}) {
  const store = await createSequelizeStore({ database, storage });
  const protocol = createProtocol({
    store,
    adminToken,
    signals: createSignals(),
  });
  const assetFetch = async (request) => {
    const url = new URL(request.url),
      path =
        url.pathname === "/"
          ? "index.html"
          : decodeURIComponent(url.pathname).slice(1),
      file = resolve(dist, path);
    if (!file.startsWith(dist + "/"))
      return new Response("Not found", { status: 404 });
    const mime = {
      ".html": "text/html",
      ".js": "text/javascript",
      ".css": "text/css",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".webp": "image/webp",
      ".ico": "image/x-icon",
      ".webmanifest": "application/manifest+json",
    };
    try {
      return new Response(await readFile(file), {
        headers: {
          "Content-Type": mime[extname(file)] || "application/octet-stream",
        },
      });
    } catch (error) {
      if (error.code === "ENOENT")
        return new Response("Not found", { status: 404 });
      throw error;
    }
  };
  const handler = async (req, res) => {
    let response;
    try {
      const request = new Request(
        new URL(
          req.url,
          req.socket.encrypted ? "https://localhost" : "http://localhost",
        ),
        {
          method: req.method,
          headers: req.headers,
          ...(["GET", "HEAD"].includes(req.method)
            ? {}
            : { body: Readable.toWeb(req), duplex: "half" }),
        },
      );
      response = await handleRequest(request, {
        protocol,
        assetFetch,
        publicOrigin,
      });
    } catch {
      response = new Response(JSON.stringify({ error: "Malformed request" }), {
        status: 400,
        headers: { ...securityHeaders, "Content-Type": "application/json" },
      });
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  };
  return {
    db: store.db,
    handler,
    listen: (...args) => http.createServer(handler).listen(...args),
    listenTLS: (options, ...args) =>
      https.createServer(options, handler).listen(...args),
  };
}
