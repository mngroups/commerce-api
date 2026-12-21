import {
  type AdsClients,
  createMetaCapi,
  createTikTokEvents,
} from "../adapters/ads/conversions.js";
import type { Db } from "../db/client.js";
import type { MailContent } from "../features/mail/content.js";
import { loadLook, OMZA_LOOK } from "../features/mail/look.js";
import { renderMail } from "../features/mail/render.js";
import { deliverStaffLimit } from "../features/plans/staff-limit.js";
import { createServerEventSender } from "../features/server-events/service.js";
import type { AuthService } from "../integrations/auth-service.js";
import type { SecretBox } from "../lib/secret-box.js";
import type { Notification, NotificationSender } from "../ports/notifications.js";
import type { OutboxContext, OutboxHandlers, OutboxPayload } from "./outbox.js";
import { createRevalidator } from "./revalidate.js";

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
  /** Opens the shops' Conversions API tokens; without it server events record an error. */
  box?: SecretBox | null;
  /** `PLATFORM_HOST_SUFFIX`: the storefront URL sent with server events. */
  hostSuffix?: string;
  /** Meta and TikTok clients; tests pass fakes. */
  ads?: AdsClients;
}): OutboxHandlers {
  const { db, auth, log } = deps;
  /** Tells the shop's storefront which cache tags went stale; no URL, nothing to do. */
  const revalidate = createRevalidator({
    db: deps.db,
    fetch: deps.fetch,
    storefront: deps.storefront,
  });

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
    "server_event.send": createServerEventSender({
      db,
      box: deps.box ?? null,
      hostSuffix: deps.hostSuffix,
      clients: deps.ads ?? {
        meta: createMetaCapi({ fetch: deps.fetch }),
        tiktok: createTikTokEvents({ fetch: deps.fetch }),
      },
    }),
    ...(auth && {
      "staff_limit.changed": async (_p, { shopId }) => {
        if (shopId) await deliverStaffLimit({ db, auth, log }, shopId);
      },
    }),
  };
}
