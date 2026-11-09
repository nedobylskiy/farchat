import { DurableObject } from "cloudflare:workers";
import { createSQLiteStore } from "./sqlite-store.js";
import { createProtocol } from "../server/protocol.js";
import { createSignals } from "../server/signals.js";
import { handleRequest } from "../server/http.js";
export class ChatState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.protocol = createProtocol({
      store: createSQLiteStore(ctx.storage),
      adminToken: env.ADMIN_TOKEN,
      signals: createSignals(),
    });
  }
  fetch(request) {
    // Verification may await Web Crypto. Keep other requests out until SQL commit.
    return this.ctx.blockConcurrencyWhile(() =>
      handleRequest(request, {
        protocol: this.protocol,
        publicOrigin: this.env.PUBLIC_ORIGIN || new URL(request.url).origin,
        assetFetch: () => new Response("Not found", { status: 404 }),
      }),
    );
  }
}
export default {
  fetch(request, env) {
    if (new URL(request.url).pathname.startsWith("/api/"))
      return env.CHAT.getByName("deployment-v1").fetch(request);
    return handleRequest(request, { assetFetch: (r) => env.ASSETS.fetch(r) });
  },
};
