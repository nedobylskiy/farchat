import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const probe = createServer();
await new Promise((r) => probe.listen(0, "127.0.0.1", r));
const port = probe.address().port;
await new Promise((r) => probe.close(r));
const dir = await mkdtemp(join(tmpdir(), "farchat-worker-browser-"));
const dev = spawn(
  process.execPath,
  [
    resolve("node_modules/wrangler/bin/wrangler.js"),
    "dev",
    "--local",
    "--log-level",
    "warn",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--persist-to",
    dir,
  ],
  {
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  },
);
let startupError;
dev.on("error", (error) => {
  startupError = error;
});
const exit = new Promise((resolve) => {
  dev.once("exit", resolve);
  dev.once("error", resolve);
});
try {
  const origin = "http://127.0.0.1:" + port;
  let ready = false;
  for (let n = 0; n < 120; n++) {
    if (startupError) throw startupError;
    if (dev.exitCode !== null) throw Error("Wrangler exited before startup");
    try {
      const r = await fetch(origin, { signal: AbortSignal.timeout(1000) });
      ready = r.ok && (await r.text()).includes("FarChat");
    } catch {}
    if (ready) break;
    await delay(250);
  }
  if (!ready) throw Error("Local Worker did not become ready");
  const browser = spawn(
    process.execPath,
    [process.argv[2] || "test/browser.mjs"],
    {
      stdio: "inherit",
      env: { ...process.env, BROWSER_BASE_URL: origin },
    },
  );
  const code = await new Promise((resolve, reject) => {
    browser.once("error", reject);
    browser.once("exit", resolve);
  });
  if (code !== 0) throw Error(`Worker browser test exited with ${code}`);
} finally {
  dev.kill("SIGTERM");
  await exit;
  await rm(dir, { recursive: true, force: true });
}
