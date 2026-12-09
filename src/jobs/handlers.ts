import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { shops } from "../db/schema/index.js";
import type { Notification, NotificationSender } from "../ports/notifications.js";
import type { OutboxHandlers, OutboxPayload } from "./outbox.js";

const ids = (payload: OutboxPayload, key: string): string[] =>
  Array.isArray(payload[key]) ? (payload[key] as string[]) : [];

export function createHandlers(deps: {
  db: Db;
  notifier: NotificationSender;
  fetch: typeof fetch;
}): OutboxHandlers {
  /** Tells the shop's storefront which cache tags went stale; no URL, nothing to do. */
  async function revalidate(shopId: string | null, tags: string[]): Promise<void> {
    if (!shopId) return;
    const [shop] = await deps.db
      .select({ url: shops.storefrontRevalidateUrl, secret: shops.storefrontRevalidateSecret })
      .from(shops)
      .where(eq(shops.id, shopId));
    if (!shop?.url) return;
    const res = await deps.fetch(shop.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(shop.secret ? { authorization: `Bearer ${shop.secret}` } : {}),
      },
      body: JSON.stringify({ tags }),
      // A storefront that hangs must not hold the outbox batch (and its row locks).
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`storefront revalidate failed: ${res.status}`);
  }

  return {
    "product.changed": (p, { shopId }) =>
      revalidate(shopId, ["products", ...ids(p, "product_ids").map((id) => `product:${id}`)]),
    "stock.changed": (p, { shopId }) =>
      revalidate(shopId, ["products", ...ids(p, "variant_ids").map((id) => `variant:${id}`)]),
    "notification.send": (p) => deps.notifier.send(p as Notification),
  };
}
