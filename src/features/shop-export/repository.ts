import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { orderLines, orders, productMedia, products, variants } from "../../db/schema/index.js";

type Page = { offset: number; limit: number };

/**
 * Queries only; callers pass a withShop transaction, so RLS keeps every table to the shop.
 * Pages go oldest first: rows added during a download land at the end, so none shifts.
 */
export const shopExportRepository = {
  products(tx: Db, p: Page) {
    return tx
      .select()
      .from(products)
      .orderBy(asc(products.createdAt), asc(products.id))
      .limit(p.limit)
      .offset(p.offset);
  },

  /** The variants a seller still sees: a removed one stays only for old orders. */
  variantsOf(tx: Db, productIds: string[]) {
    return tx
      .select()
      .from(variants)
      .where(and(inArray(variants.productId, productIds), eq(variants.status, "active")))
      .orderBy(asc(variants.sku));
  },

  mediaOf(tx: Db, productIds: string[]) {
    return tx
      .select()
      .from(productMedia)
      .where(inArray(productMedia.productId, productIds))
      .orderBy(asc(productMedia.position), asc(productMedia.id));
  },

  orders(tx: Db, p: Page) {
    return tx
      .select()
      .from(orders)
      .orderBy(asc(orders.createdAt), asc(orders.id))
      .limit(p.limit)
      .offset(p.offset);
  },

  linesOf(tx: Db, orderIds: string[]) {
    return tx
      .select()
      .from(orderLines)
      .where(inArray(orderLines.orderId, orderIds))
      .orderBy(asc(orderLines.sku), asc(orderLines.id));
  },
};
