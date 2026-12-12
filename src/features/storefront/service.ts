import {
  defaultStorefrontConfig,
  STOREFRONT_PRESETS,
  type StorefrontConfig,
  type StorefrontPreset,
  sectionCategoryIds,
  sectionProductIds,
} from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { type PlanLimits, shops } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { entitlementOf, upgradeName } from "../plans/service.js";
import { storefrontRepository as repo } from "./repository.js";
import type { StorefrontSellerView } from "./schema.js";

export const MESSAGES_STOREFRONT = {
  presetLocked: (plan?: string) =>
    `Tema ini tidak termasuk paket Anda${plan ? `. Tersedia di paket ${plan}` : ""}`,
  badReference: "Produk atau kategori yang dipilih tidak ditemukan di toko ini",
  nothingToPublish: "Belum ada draf untuk diterbitkan",
  shopNotFound: "Toko tidak ditemukan",
} as const;

/** `null` limits (no subscription) or `themes: null` unlock every preset; else the first N. */
export function allowedPresets(limits: PlanLimits | null): readonly StorefrontPreset[] {
  if (!limits || limits.themes === null) return STOREFRONT_PRESETS;
  return STOREFRONT_PRESETS.slice(0, limits.themes);
}

export function createStorefrontService(db: Db, opts: { singleShopId?: string }) {
  const singleShop = Boolean(opts.singleShopId);

  /** `shops` is the tenant table (no RLS); read inside the caller's transaction. */
  async function shopOf(tx: Db, shopId: string) {
    const [shop] = await tx
      .select({ name: shops.name, isDemo: shops.isDemo })
      .from(shops)
      .where(eq(shops.id, shopId));
    if (!shop) throw new AppError(404, MESSAGES_STOREFRONT.shopNotFound);
    return shop;
  }

  async function limitsOf(tx: Db, shopId: string): Promise<PlanLimits | null> {
    return singleShop ? null : ((await entitlementOf(tx, shopId))?.limits ?? null);
  }

  /** Plan and ownership checks, run on save and again on publish. */
  async function assertAllowed(tx: Db, shopId: string, config: StorefrontConfig) {
    const allowed = allowedPresets(await limitsOf(tx, shopId));
    if (!allowed.includes(config.theme.preset)) {
      const needed = STOREFRONT_PRESETS.indexOf(config.theme.preset) + 1;
      const next = await upgradeName(tx, (l) => l.themes === null || l.themes >= needed);
      throw new AppError(403, MESSAGES_STOREFRONT.presetLocked(next));
    }
    const productIds = sectionProductIds(config);
    const categoryIds = sectionCategoryIds(config);
    if (
      (await repo.countOwnedProducts(tx, shopId, productIds)) !== productIds.length ||
      (await repo.countOwnedCategories(tx, shopId, categoryIds)) !== categoryIds.length
    ) {
      throw new AppError(422, MESSAGES_STOREFRONT.badReference);
    }
  }

  async function view(tx: Db, shopId: string): Promise<StorefrontSellerView> {
    const shop = await shopOf(tx, shopId);
    const row = await repo.find(tx, shopId);
    const limits = await limitsOf(tx, shopId);
    return {
      draft: row?.draft ?? defaultStorefrontConfig(shop.name),
      published: row?.published ?? null,
      published_at: row?.publishedAt?.toISOString() ?? null,
      allowed_presets: [...allowedPresets(limits)],
      all_presets: [...STOREFRONT_PRESETS],
      custom_domain_allowed: limits ? limits.custom_domain : true,
      is_demo: shop.isDemo,
    };
  }

  return {
    get(caller: ShopCaller): Promise<StorefrontSellerView> {
      return withShop(db, caller.shopId, (tx) => view(tx, caller.shopId));
    },

    saveDraft(
      caller: ShopCaller,
      config: StorefrontConfig,
      actor: string
    ): Promise<StorefrontSellerView> {
      return withShop(db, caller.shopId, async (tx) => {
        await assertAllowed(tx, caller.shopId, config);
        await repo.upsertDraft(tx, caller.shopId, config, actor);
        return view(tx, caller.shopId);
      });
    },

    publish(caller: ShopCaller, actor: string): Promise<StorefrontSellerView> {
      return withShop(db, caller.shopId, async (tx) => {
        const row = await repo.find(tx, caller.shopId);
        if (!row) throw new AppError(409, MESSAGES_STOREFRONT.nothingToPublish);
        await assertAllowed(tx, caller.shopId, row.draft);
        await repo.publish(tx, caller.shopId, actor, new Date());
        await enqueue(tx, {
          shopId: caller.shopId,
          topic: "storefront.changed",
          payload: { tags: ["config"] },
        });
        return view(tx, caller.shopId);
      });
    },
  };
}

export type StorefrontService = ReturnType<typeof createStorefrontService>;
