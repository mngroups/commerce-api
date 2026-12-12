import type { StorefrontConfig } from "@mono/commerce";
import { and, count, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  categories,
  products,
  type StorefrontConfigRow,
  storefrontConfigs,
} from "../../db/schema/index.js";

/** Queries only. `storefront_configs` is RLS-scoped; callers pass the shop explicitly too. */
export const storefrontRepository = {
  async find(tx: Db, shopId: string): Promise<StorefrontConfigRow | null> {
    const [row] = await tx
      .select()
      .from(storefrontConfigs)
      .where(eq(storefrontConfigs.shopId, shopId));
    return row ?? null;
  },

  async upsertDraft(
    tx: Db,
    shopId: string,
    draft: StorefrontConfig,
    actor: string
  ): Promise<StorefrontConfigRow> {
    const [row] = await tx
      .insert(storefrontConfigs)
      .values({ shopId, draft, updatedBy: actor })
      .onConflictDoUpdate({
        target: storefrontConfigs.shopId,
        set: { draft, updatedBy: actor, updatedAt: new Date() },
      })
      .returning();
    return row!;
  },

  async publish(tx: Db, shopId: string, actor: string, now: Date): Promise<StorefrontConfigRow> {
    const [current] = await tx
      .select({ draft: storefrontConfigs.draft })
      .from(storefrontConfigs)
      .where(eq(storefrontConfigs.shopId, shopId));
    const [row] = await tx
      .update(storefrontConfigs)
      .set({ published: current!.draft, publishedAt: now, updatedBy: actor })
      .where(eq(storefrontConfigs.shopId, shopId))
      .returning();
    return row!;
  },

  async countOwnedProducts(tx: Db, shopId: string, ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const [r] = await tx
      .select({ n: count() })
      .from(products)
      .where(and(eq(products.shopId, shopId), inArray(products.id, ids)));
    return r?.n ?? 0;
  },

  async countOwnedCategories(tx: Db, shopId: string, ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const [r] = await tx
      .select({ n: count() })
      .from(categories)
      .where(and(eq(categories.shopId, shopId), inArray(categories.id, ids)));
    return r?.n ?? 0;
  },
};
