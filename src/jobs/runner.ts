import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import {
  createConsoleSender,
  createSmtpSender,
  type NotificationSender,
} from "../ports/notifications.js";
import { createHandlers } from "./handlers.js";
import { drainOutbox } from "./outbox.js";
import { purgeDisconnectedKeys, sweepExpired } from "./sweep.js";

export function notifierFromEnv(env: Pick<Env, "SMTP_URL" | "MAIL_FROM">): NotificationSender {
  return env.SMTP_URL ? createSmtpSender(env.SMTP_URL, env.MAIL_FROM) : createConsoleSender();
}

export type Jobs = { sweep(): Promise<number>; outbox(): Promise<number> };

/** The two background jobs, shared by the Docker worker and the Vercel cron routes. */
export function createJobs(deps: {
  db: Db;
  notifier: NotificationSender;
  fetch?: typeof fetch;
  storefront?: { url?: string; secret?: string };
}): Jobs {
  const handlers = createHandlers({
    db: deps.db,
    notifier: deps.notifier,
    fetch: deps.fetch ?? globalThis.fetch,
    storefront: deps.storefront,
  });
  return {
    sweep: async () => {
      const { expiredOrders } = await sweepExpired(deps.db, new Date());
      await purgeDisconnectedKeys(deps.db);
      return expiredOrders;
    },
    outbox: async () => (await drainOutbox(deps.db, handlers)).done,
  };
}
