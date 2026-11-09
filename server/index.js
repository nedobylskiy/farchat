import { readFile } from "node:fs/promises";
import { createApp } from "./app.js";
const app = await createApp();
const port = Number(process.env.PORT || 3000),
  host = process.env.HOST || "127.0.0.1";
if (process.env.TLS_CERT && process.env.TLS_KEY)
  app.listenTLS(
    {
      cert: await readFile(process.env.TLS_CERT),
      key: await readFile(process.env.TLS_KEY),
    },
    port,
    host,
  );
else if (
  process.env.NODE_ENV === "production" &&
  !process.env.PUBLIC_ORIGIN?.startsWith("https://")
)
  throw new Error(
    "Production requires TLS or HTTPS reverse proxy with PUBLIC_ORIGIN",
  );
else app.listen(port, host);
console.log(`FarChat listening on ${host}:${port}`);
