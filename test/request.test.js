import { test } from "node:test";
import assert from "node:assert/strict";
import { requestJSON } from "../client/request.js";
test("stalled connections time out and the next request can succeed", async (t) => {
  let aborted = false;
  t.mock.method(
    globalThis,
    "fetch",
    (_path, options) =>
      new Promise((_resolve, reject) =>
        options.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        }),
      ),
  );
  await assert.rejects(
    () => requestJSON("/api/rooms/example", {}, 10),
    (error) => error.code === "REQUEST_TIMEOUT",
  );
  assert.equal(aborted, true);
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  assert.deepEqual(await requestJSON("/api/rooms/example"), { ok: true });
});
test("a stalled JSON body is aborted too, while HTTP error status is preserved", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async (_path, options) =>
      new Response(
        new ReadableStream({
          start(controller) {
            options.signal.addEventListener("abort", () =>
              controller.error(new DOMException("Aborted", "AbortError")),
            );
          },
        }),
      ),
  );
  await assert.rejects(
    () => requestJSON("/api/rooms/example", {}, 10),
    (error) => error.code === "REQUEST_TIMEOUT",
  );
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "Access denied" }, { status: 403 }),
  );
  await assert.rejects(
    () => requestJSON("/api/rooms/example"),
    (error) => error.status === 403 && error.message === "Access denied",
  );
});
