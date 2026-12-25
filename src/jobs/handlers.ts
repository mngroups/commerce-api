import { eq } from "drizzle-orm";
import {
  type AdsClients,
  createMetaCapi,
  createTikTokEvents,
} from "../adapters/ads/conversions.js";
import type { MetaMarketing } from "../adapters/ads/meta-marketing.js";
import type { Db } from "../db/client.js";
import { shops } from "../db/schema/index.js";
import { createIndexNow, type IndexNow } from "../features/indexnow/service.js";
import { type MailContent, mailPayload } from "../features/mail/content.js";
import { loadLook, OMZA_LOOK } from "../features/mail/look.js";
import { renderMail } from "../features/mail/render.js";
import { deliverStaffLimit } from "../features/plans/staff-limit.js";
import { createRefundHandler } from "../features/refunds/service.js";
import { createServerEventSender } from "../features/server-events/service.js";
import { type ConsentChange, consentMail } from "../features/shop-consents/mail.js";
import type { AuthService } from "../integrations/auth-service.js";
import type { StorefrontDomains } from "../integrations/vercel-domains.js";
import type { SecretBox } from "../lib/secret-box.js";
import type { Notification, NotificationSender } from "../ports/notifications.js";
import type { GatewayRegistry } from "../ports/payment.js";
import { syncMetaAds } from "./meta-ads-sync.js";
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
  /** `INDEXNOW_KEY`: pings Bing when a shop's catalog or config changes. Unset = off. */
  indexnowKey?: string;
  /** Tests pass a fake. */
  indexnow?: IndexNow;
  /** `PLATFORM_ALERT_EMAIL`: where operator alerts go; unset, they are only logged. */
  alertEmail?: string;
  /** Seller gateways, for refunds; without them refunds fail to "keys" and go manual. */
  gateways?: GatewayRegistry;
  /** Registers shop addresses on Vercel; `null` = by hand. */
  domains?: StorefrontDomains | null;
  /** Meta Marketing client (`null` = not set up) and the rollout list, for `meta_ads.sync`. */
  metaAds?: {
    meta: MetaMarketing | null;
    env: { META_ADS_SHOP_IDS: string[] };
    singleShopId?: string;
  };
}): OutboxHandlers {
  const { db, auth, log } = deps;
  /** Tells the shop's storefront which cache tags went stale; no URL, nothing to do. */
  const revalidate = createRevalidator({
    db: deps.db,
    fetch: deps.fetch,
    storefront: deps.storefront,
  });

  const indexnow =
    deps.indexnow ??
    createIndexNow({
      db,
      fetch: deps.fetch,
      key: deps.indexnowKey,
      hostSuffix: deps.hostSuffix,
      log,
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
    "product.changed": async (p, { shopId }) => {
      const productIds = ids(p, "product_ids");
      await revalidate(shopId, ["products", ...productIds.map((id) => `product:${id}`)]);
      await indexnow.ping(shopId, { productIds });
    },
    "stock.changed": (p, { shopId }) =>
      revalidate(shopId, ["products", ...ids(p, "variant_ids").map((id) => `variant:${id}`)]),
    "storefront.changed": async (p, { shopId }) => {
      const tags = ids(p, "tags");
      await revalidate(shopId, tags);
      if (tags.includes("products") || tags.includes("config")) await indexnow.ping(shopId);
    },
    "category.changed": async (_p, { shopId }) => {
      await revalidate(shopId, ["categories"]);
      await indexnow.ping(shopId);
    },
    "notification.send": (p, ctx) => notify(p, ctx),
    "operator.alert": async (p) => {
      // `shops` has no row-level policy, so the plain client can name the shop.
      const [shop] =
        typeof p.shop_id === "string"
          ? await db
              .select({ name: shops.name, slug: shops.slug })
              .from(shops)
              .where(eq(shops.id, p.shop_id))
          : [];
      const who = shop ? `${shop.name} (${shop.slug}, ${String(p.shop_id)})` : String(p.shop_id);
      const line = `shop ${who}: ${String(p.kind)}${p.reason ? ` (${String(p.reason)})` : ""}`;
      if (!deps.alertEmail) return log?.warn(p, `operator alert: ${line}`);
      const content: MailContent = {
        title: "Peringatan operator",
        intro: line,
        from: "omza",
      };
      await notify(mailPayload(deps.alertEmail, `Omza: ${line}`, content) as OutboxPayload, {
        shopId: null,
      });
    },
    "server_event.send": createServerEventSender({
      db,
      box: deps.box ?? null,
      hostSuffix: deps.hostSuffix,
      clients: deps.ads ?? {
        meta: createMetaCapi({ fetch: deps.fetch }),
        tiktok: createTikTokEvents({ fetch: deps.fetch }),
      },
    }),
    "meta_ads.sync": async (p, { after }) => {
      const shopId = typeof p.shopId === "string" ? p.shopId : null;
      if (!shopId || !deps.metaAds) return;
      const run = async () => {
        try {
          await syncMetaAds({ db, box: deps.box ?? null, log, ...deps.metaAds! }, new Date(), {
            shopId,
          });
        } catch (err) {
          log?.warn({ err, shopId }, "meta ads spend not synced");
        }
      };
      // The drain holds a transaction open: Meta is called only after it commits.
      if (after) after(run);
      else await run();
    },
    "shop.consent_changed": async (p, { shopId, tx }) => {
      if (!shopId) return;
      // The drain's transaction reads the shop; `shops` has no row-level policy.
      const [shop] = await (tx ?? db)
        .select({ billingEmail: shops.billingEmail, timezone: shops.timezone })
        .from(shops)
        .where(eq(shops.id, shopId));
      if (!shop?.billingEmail) return;
      const change = { ...(p as unknown as ConsentChange), at: new Date(String(p.at)) };
      await notify(consentMail(change, shop, shop.billingEmail) as OutboxPayload, { shopId, tx });
    },
    "order.refund": createRefundHandler({ gateways: deps.gateways ?? {}, box: deps.box ?? null }),
    "shop.domain_needed": async (p) => {
      if (deps.domains && typeof p.host === "string") await deps.domains.add(p.host);
    },
    ...(auth && {
      "staff_limit.changed": async (p, { shopId }) => {
        // New events name the org; one queued before orgs owned shops carries only its shop.
        const id = typeof p.org_id === "string" ? p.org_id : shopId;
        if (id) await deliverStaffLimit({ db, auth, log }, id);
      },
    }),
  };
}
