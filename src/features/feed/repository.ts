import { and, asc, eq, exists } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type ProductRow, products, variants } from "../../db/schema/index.js";

/** Most items a feed carries; Merchant Center fetches the whole file each time. */
export const FEED_MAX_PRODUCTS = 5000;

/** Queries only; callers pass a withShop transaction, so RLS scopes every row to the shop. */
export const feedRepository = {
  /** Active products that still have an active variant, oldest first (stable feed order). */
  activeProducts(tx: Db): Promise<ProductRow[]> {
    return tx
      .select()
      .from(products)
      .where(
        and(
          eq(products.status, "active"),
          exists(
            tx
              .select({ id: variants.id })
              .from(variants)
              .where(and(eq(variants.productId, products.id), eq(variants.status, "active")))
          )
        )
      )
      .orderBy(asc(products.createdAt), asc(products.id))
      .limit(FEED_MAX_PRODUCTS);
  },
};
