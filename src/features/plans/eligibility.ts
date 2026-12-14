import { AppError } from "@mono/server-kit";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { products, shopSubscriptions, shops } from "../../db/schema/index.js";

export const MESSAGES_MALL = { unavailable: "Toko tidak tersedia di mall" } as const;

/**
 * A shop is listed in (and can sell through) the mall when it is active and not the demo
 * shop, its subscription is on trial or active (past_due hides it), and at least one active
 * product has a platform category. Single-shop deployments have no mall routes at all.
 */
export async function isMallEligible(tx: Db, shopId: string): Promise<boolean> {
  const [shop] = await tx
    .select({ status: shops.status, isDemo: shops.isDemo })
    .from(shops)
    .where(eq(shops.id, shopId));
  if (shop?.status !== "active" || shop.isDemo) return false;
  const [sub] = await tx
    .select({ id: shopSubscriptions.id })
    .from(shopSubscriptions)
    .where(
      and(
        eq(shopSubscriptions.shopId, shopId),
        inArray(shopSubscriptions.status, ["trial", "active"])
      )
    )
    .limit(1);
  if (!sub) return false;
  const [listed] = await tx
    .select({ id: products.id })
    .from(products)
    .where(
      and(
        eq(products.shopId, shopId),
        eq(products.status, "active"),
        isNotNull(products.platformCategoryId)
      )
    )
    .limit(1);
  return Boolean(listed);
}

/** The mall cart's `admit`: refuses an item from a shop that can't sell on the mall. */
export async function admitMallShop(tx: Db, shopId: string): Promise<void> {
  if (!(await isMallEligible(tx, shopId))) throw new AppError(422, MESSAGES_MALL.unavailable);
}
