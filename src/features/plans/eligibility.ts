import { AppError } from "@mono/server-kit";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { products, shops, variants } from "../../db/schema/index.js";
import { listedOnMall } from "../mall/repository.js";

export const MESSAGES_MALL = {
  unavailable: "Toko tidak tersedia di mall",
  productOff: (name: string) => `Produk ${name} tidak dijual di mall`,
} as const;

/**
 * A shop is on (and can sell through) the mall when at least one of its products is listed
 * there (`listedOnMall`: live shop, trial/active subscription, active product with an active
 * variant in an active mall category). Single-shop deployments have no mall routes at all.
 */
export async function isMallEligible(tx: Db, shopId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: products.id })
    .from(products)
    .innerJoin(shops, eq(shops.id, products.shopId))
    .where(and(eq(shops.id, shopId), listedOnMall(tx)))
    .limit(1);
  return Boolean(row);
}

/** The variant belongs to a product listed on the mall (a seller can keep a product off). */
export async function isVariantOnMall(tx: Db, variantId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: variants.id })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(shops, eq(shops.id, products.shopId))
    .where(and(eq(variants.id, variantId), eq(variants.status, "active"), listedOnMall(tx)))
    .limit(1);
  return Boolean(row);
}

/** The mall cart's `admit`: the shop must be on the mall, and so must this product. */
export async function admitMallItem(
  tx: Db,
  item: { shopId: string; variantId: string; productName: string }
): Promise<void> {
  if (!(await isMallEligible(tx, item.shopId))) throw new AppError(422, MESSAGES_MALL.unavailable);
  if (!(await isVariantOnMall(tx, item.variantId))) {
    throw new AppError(422, MESSAGES_MALL.productOff(item.productName));
  }
}
