import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { shops } from "../db/schema/index.js";
import type { MailContent } from "../features/mail/content.js";
import { loadLook, OMZA_LOOK } from "../features/mail/look.js";
import { renderMail } from "../features/mail/render.js";
import { deliverStaffLimit } from "../features/plans/staff-limit.js";
import type { AuthService } from "../integrations/auth-service.js";
import type { Notification, NotificationSender } from "../ports/notifications.js";
import type { OutboxContext, OutboxHandlers, OutboxPayload } from "./outbox.js";

const ids = (payload: OutboxPayload, key: string): string[] =>
  Array.isArray(payload[key]) ? (payload[key] as string[]) : [];

export function createHandlers(deps: {
  db: Db;
  notifier: NotificationSender;
  fetch: typeof fetch;
  /** The Omza storefront deployment: used for shops without their own revalidate url. */
  storefront?: { url?: string; secret?: string };
  /** Public base of media keys, for shop logos in mails. */
  mediaBaseUrl?: string;
  /** Set where monexa-auth enforces staff limits. */
  auth?: AuthService;
  log?: { warn(obj: object, msg: string): void };
}): OutboxHandlers {
  const { db, auth, log } = deps;
  /** Tells the shop's storefront which cache tags went stale; no URL, nothing to do. */
  async function revalidate(shopId: string | null, tags: string[]): Promise<void> {
    if (!shopId) return;
    const [shop] = await deps.db
      .select({ url: shops.storefrontRevalidateUrl, secret: shops.storefrontRevalidateSecret })
      .from(shops)
      .where(eq(shops.id, shopId));
    if (!shop) return;
    const target = shop.url
      ? { url: shop.url, secret: shop.secret }
      : { url: deps.storefront?.url, secret: deps.storefront?.secret };
    if (!target.url) return;
    const res = await deps.fetch(target.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(target.secret ? { authorization: `Bearer ${target.secret}` } : {}),
      },
      body: JSON.stringify({ shop_id: shopId, tags }),
      // A storefront that hangs must not hold the outbox batch (and its row locks).
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`storefront revalidate failed: ${res.status}`);
  }

  /**
   * Dresses a mail in its shop's look. A look that fails to load or render never costs the
   * mail: it goes out in Omza's. WhatsApp messages and events without content pass as they are.
   */
  async function notify(payload: OutboxPayload, { shopId, tx }: OutboxContext): Promise<void> {
    const { content, ...message } = payload as Notification & { content?: MailContent };
    if (!content || message.channel === "whatsapp") return deps.notifier.send(message);
    let mail: ReturnType<typeof renderMail>;
    try {
      const look = await loadLook(
        tx ?? db,
        content.from === "omza" ? null : shopId,
        deps.mediaBaseUrl
      );
      mail = renderMail(look, content);
    } catch (err) {
      log?.warn({ err, shopId }, "mail sent without the shop's look");
      mail = renderMail(OMZA_LOOK, content);
    }
    await deps.notifier.send({ ...message, ...mail });
  }

  return {
    "product.changed": (p, { shopId }) =>
      revalidate(shopId, ["products", ...ids(p, "product_ids").map((id) => `product:${id}`)]),
    "stock.changed": (p, { shopId }) =>
      revalidate(shopId, ["products", ...ids(p, "variant_ids").map((id) => `variant:${id}`)]),
    "storefront.changed": (p, { shopId }) => revalidate(shopId, ids(p, "tags")),
    "category.changed": (_p, { shopId }) => revalidate(shopId, ["categories"]),
    "notification.send": (p, ctx) => notify(p, ctx),
    ...(auth && {
      "staff_limit.changed": async (_p, { shopId }) => {
        if (shopId) await deliverStaffLimit({ db, auth, log }, shopId);
      },
    }),
  };
}
