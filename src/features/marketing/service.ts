import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import {
  type ShopMarketing,
  type ShopMarketingSecrets,
  type ShopRow,
  type ShopServerEvents,
  shops,
} from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { type RevalidateNow, revalidateAfterCommit } from "../../jobs/revalidate.js";
import type { SecretBox } from "../../lib/secret-box.js";
import { hasFeature, MESSAGES_PLANS } from "../plans/service.js";
import type { Marketing, MarketingPatch } from "./schema.js";

export const MESSAGES_MARKETING_SERVICE = {
  notFound: "Toko tidak ditemukan",
  noBox: "Penyimpanan token belum siap. Hubungi admin Omza.",
} as const;

/** The secrets a seller sets in the marketing settings, and their column keys. */
const TOKENS = ["meta_capi_token", "tiktok_events_token"] as const;
const PROVIDER_OF = { meta_capi_token: "meta", tiktok_events_token: "tiktok" } as const;

/** The shop's public storefront host: its own domain, else `<slug><suffix>`; null without both. */
export function storefrontHost(
  shop: Pick<ShopRow, "domain" | "slug">,
  hostSuffix?: string
): string | null {
  if (shop.domain) return shop.domain;
  return hostSuffix ? `${shop.slug}${hostSuffix}` : null;
}

export function createMarketingService(
  db: Db,
  deps: {
    box?: SecretBox | null;
    singleShopId?: string;
    hostSuffix?: string;
    revalidateNow?: RevalidateNow;
    log?: { warn(obj: object, msg: string): void };
  } = {}
) {
  const limits = { singleShop: Boolean(deps.singleShopId) };

  async function shopOf(tx: Db, shopId: string): Promise<ShopRow> {
    const [row] = await tx.select().from(shops).where(eq(shops.id, shopId));
    if (!row) throw new AppError(404, MESSAGES_MARKETING_SERVICE.notFound);
    return row;
  }

  async function view(tx: Db, shop: ShopRow): Promise<Marketing> {
    const m: ShopMarketing = shop.marketing;
    const secrets: ShopMarketingSecrets = shop.marketingSecrets;
    const delivery: ShopServerEvents = shop.serverEvents;
    const features = {
      server_events: await hasFeature(tx, shop.id, "server_events", limits),
      seo_overrides: await hasFeature(tx, shop.id, "seo_overrides", limits),
      catalog_feed: await hasFeature(tx, shop.id, "catalog_feed", limits),
    };
    const host = storefrontHost(shop, deps.hostSuffix);
    return {
      ga4_id: m.ga4_id ?? null,
      meta_pixel_id: m.meta_pixel_id ?? null,
      tiktok_pixel_id: m.tiktok_pixel_id ?? null,
      google_site_verification: m.google_site_verification ?? null,
      bing_site_verification: m.bing_site_verification ?? null,
      meta_test_event_code: m.meta_test_event_code ?? null,
      meta_capi_token_set: Boolean(secrets.meta_capi_token),
      tiktok_events_token_set: Boolean(secrets.tiktok_events_token),
      server_events: { meta: delivery.meta ?? null, tiktok: delivery.tiktok ?? null },
      features,
      feed_urls:
        features.catalog_feed && !shop.isSandbox && host
          ? {
              google: `https://${host}/feeds/google.xml`,
              meta: `https://${host}/feeds/meta.xml`,
            }
          : null,
    };
  }

  return {
    get(caller: ShopCaller): Promise<Marketing> {
      // system: `shops` is the tenant table itself; filtered by the caller's own id.
      return withSystem(db, async (tx) => view(tx, await shopOf(tx, caller.shopId)));
    },

    /** Only the keys sent change; null clears one. Tokens are sealed and never read back. */
    async update(caller: ShopCaller, patch: MarketingPatch): Promise<Marketing> {
      // system: `shops` is the tenant table itself; filtered by the caller's own id.
      const saved = await withSystem(db, async (tx) => {
        const shop = await shopOf(tx, caller.shopId);
        const { meta_capi_token, tiktok_events_token, ...ids } = patch;
        const tokens = { meta_capi_token, tiktok_events_token };
        const setting = TOKENS.filter((k) => typeof tokens[k] === "string");
        if (setting.length > 0) {
          if (!(await hasFeature(tx, caller.shopId, "server_events", limits))) {
            throw new AppError(403, MESSAGES_PLANS.serverEvents);
          }
          if (!deps.box) throw new AppError(503, MESSAGES_MARKETING_SERVICE.noBox);
        }
        const secrets: ShopMarketingSecrets = { ...shop.marketingSecrets };
        const delivery: ShopServerEvents = { ...shop.serverEvents };
        for (const k of TOKENS) {
          const value = tokens[k];
          if (value === undefined) continue;
          if (value === null) delete secrets[k];
          else secrets[k] = (deps.box as SecretBox).seal(value);
          // A new token starts with a clean delivery status.
          delete delivery[PROVIDER_OF[k]];
        }
        const sent = Object.fromEntries(
          Object.entries(ids).filter(([, v]) => v !== undefined)
        ) as ShopMarketing;
        const marketing = { ...shop.marketing, ...sent };
        const [next] = await tx
          .update(shops)
          .set({ marketing, marketingSecrets: secrets, serverEvents: delivery })
          .where(eq(shops.id, caller.shopId))
          .returning();
        // The storefront caches the shop view; the ids it loads follow this.
        await enqueue(tx, {
          shopId: caller.shopId,
          topic: "storefront.changed",
          payload: { tags: ["config"] },
        });
        return view(tx, next as ShopRow);
      });
      await revalidateAfterCommit(caller.shopId, deps);
      return saved;
    },
  };
}

export type MarketingService = ReturnType<typeof createMarketingService>;
