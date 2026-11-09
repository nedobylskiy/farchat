import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest, MAX_BODY } from "../server/http.js";

test("shared HTTP adapter enforces declared and streamed byte limits before protocol execution", async () => {
  let called = false;
  const options = {
    protocol: () => {
      called = true;
      return {};
    },
  };
  const declared = await handleRequest(
    new Request("https://chat.test/api/register", {
      method: "POST",
      headers: { "Content-Length": String(MAX_BODY + 1) },
      body: "{}",
    }),
    options,
  );
  assert.equal(declared.status, 413);
  assert.equal(called, false);
  let canceled = false;
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(MAX_BODY));
      c.enqueue(new Uint8Array(1));
    },
    cancel() {
      canceled = true;
    },
  });
  const streamed = await handleRequest(
    new Request("https://chat.test/api/register", {
      method: "POST",
      body,
      duplex: "half",
    }),
    options,
  );
  assert.equal(streamed.status, 413);
  assert.equal(canceled, true);
  assert.equal(called, false);
});

test("shared HTTP adapter decodes UTF-8 across chunks and protects static responses", async () => {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ text: "Unicode: 🌍" }),
  );
  const body = new ReadableStream({
    start(c) {
      for (const byte of bytes) c.enqueue(new Uint8Array([byte]));
      c.close();
    },
  });
  const response = await handleRequest(
    new Request("https://chat.test/api/example?after=10", {
      method: "POST",
      body,
      duplex: "half",
    }),
    {
      protocol: ({ body, path }) => {
        assert.equal(path, "/api/example?after=10");
        assert.equal(body.text, "Unicode: 🌍");
        return { ok: true };
      },
    },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const asset = await handleRequest(new Request("https://chat.test/"), {
    assetFetch: () => Response.redirect("https://chat.test/index.html"),
  });
  assert.equal(asset.status, 302);
  assert.match(
    asset.headers.get("Content-Security-Policy"),
    /frame-ancestors 'none'/,
  );
});
