import { fail } from "./protocol.js";
export const MAX_BODY = 12 * 1024 * 1024;
export const securityHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "Permissions-Policy": "camera=(), microphone=(self), geolocation=()",
};
export async function handleRequest(
  request,
  { protocol, assetFetch, publicOrigin },
) {
  const url = new URL(request.url);
  const headers = new Headers(securityHeaders);
  if (url.protocol === "https:")
    headers.set("Strict-Transport-Security", "max-age=31536000");
  try {
    if (!url.pathname.startsWith("/api/")) {
      if (request.method !== "GET") fail(405, "GET required");
      const asset = await assetFetch(request);
      const response = new Response(asset.body, asset);
      for (const [key, value] of headers) response.headers.set(key, value);
      return response;
    }
    if (
      publicOrigin &&
      request.headers.has("Origin") &&
      request.headers.get("Origin") !== publicOrigin
    )
      fail(403, "Origin rejected");
    const length = request.headers.get("Content-Length");
    if (length && Number(length) > MAX_BODY) fail(413, "Payload too large");
    const chunks = [];
    let size = 0;
    if (request.body) {
      const reader = request.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_BODY) {
            await reader.cancel();
            fail(413, "Payload too large");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    let body;
    try {
      body = size ? JSON.parse(new TextDecoder().decode(bytes)) : null;
    } catch {
      fail(400, "Invalid JSON");
    }
    if (
      request.method === "POST" &&
      (!body || typeof body !== "object" || Array.isArray(body))
    )
      fail(400, "JSON object required");
    const reply = await protocol({
      method: request.method,
      path: url.pathname + url.search,
      headers: request.headers,
      body,
    });
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify(reply), { headers });
  } catch (error) {
    const conflict =
      error.name?.includes("UniqueConstraint") ||
      /UNIQUE constraint failed/i.test(error.message || "");
    const status = error.status || (conflict ? 409 : 500);
    headers.set("Content-Type", "application/json");
    if (status === 500) console.error(error);
    return new Response(
      JSON.stringify({
        error: status === 500 ? "Internal server error" : error.message,
      }),
      { status, headers },
    );
  }
}
