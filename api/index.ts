// Vercel Function entry. vercel.json rewrites every path here; the app is built
// once per instance and reused across invocations.
import type { IncomingMessage, ServerResponse } from "node:http";
import { waitUntil } from "@vercel/functions";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { loadEnv } from "../src/env.js";

const ready = (async () => {
  const env = loadEnv();
  const { db, close } = createDb(env.DATABASE_URL, env.DB_POOL_MAX);
  const app = await buildApp({ env, db, closeDb: close });
  await app.ready();
  return app;
})();

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Delivers what a write just queued (a buyer's login code, an order mail) once its response is
 * out, instead of at the next scheduled run. Production only: a preview may share its database,
 * and would send with the wrong settings.
 */
function deliverAfter(req: IncomingMessage, res: ServerResponse, app: Awaited<typeof ready>): void {
  if (process.env.VERCEL_ENV !== "production" || READS.has(req.method ?? "GET")) return;
  waitUntil(
    new Promise((resolve) => res.once("close", resolve))
      .then(() => app.jobs.outbox())
      // The rows stay queued; the scheduled run tries again.
      .catch((err: unknown) => app.log.error({ err }, "delivery after a request failed"))
  );
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const app = await ready;
  deliverAfter(req, res, app);
  app.server.emit("request", req, res);
}
