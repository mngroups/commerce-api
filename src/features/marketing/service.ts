import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { type ShopMarketing, shops } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import type { Marketing, MarketingPatch } from "./schema.js";

export const MESSAGES_MARKETING_SERVICE = { notFound: "Toko tidak ditemukan" } as const;

const view = (m: ShopMarketing): Marketing => ({
  ga4_id: m.ga4_id ?? null,
  meta_pixel_id: m.meta_pixel_id ?? null,
  tiktok_pixel_id: m.tiktok_pixel_id ?? null,
  google_site_verification: m.google_site_verification ?? null,
});

export function createMarketingService(db: Db) {
  return {
    get(caller: ShopCaller): Promise<Marketing> {
      // system: `shops` is the tenant table itself; filtered by the caller's own id.
      return withSystem(db, async (tx) => {
        const [row] = await tx
          .select({ marketing: shops.marketing })
          .from(shops)
          .where(eq(shops.id, caller.shopId));
        if (!row) throw new AppError(404, MESSAGES_MARKETING_SERVICE.notFound);
        return view(row.marketing);
      });
    },

    /** Only the keys sent change; null clears one. */
    update(caller: ShopCaller, patch: MarketingPatch): Promise<Marketing> {
      // system: `shops` is the tenant table itself; filtered by the caller's own id.
      return withSystem(db, async (tx) => {
        const [row] = await tx
          .select({ marketing: shops.marketing })
          .from(shops)
          .where(eq(shops.id, caller.shopId));
        if (!row) throw new AppError(404, MESSAGES_MARKETING_SERVICE.notFound);
        const sent = Object.fromEntries(
          Object.entries(patch).filter(([, v]) => v !== undefined)
        ) as ShopMarketing;
        const next = { ...row.marketing, ...sent };
        await tx.update(shops).set({ marketing: next }).where(eq(shops.id, caller.shopId));
        // The storefront caches the shop view; the ids it loads follow this.
        await enqueue(tx, {
          shopId: caller.shopId,
          topic: "storefront.changed",
          payload: { tags: ["config"] },
        });
        return view(next);
      });
    },
  };
}

export type MarketingService = ReturnType<typeof createMarketingService>;
