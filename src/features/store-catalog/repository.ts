import { and, asc, count, desc, eq, exists, ilike, inArray, type SQL } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type CategoryRow,
  categories,
  type ProductMediaRow,
  type ProductRow,
  productMedia,
  products,
  salesChannels,
  type VariantRow,
  variants,
} from "../../db/schema/index.js";
import { escapeLike } from "../../lib/like.js";

/** Queries only; callers pass a withShop transaction, so RLS scopes every row to the shop. */
export const storeCatalogRepository = {
  async list(
    tx: Db,
    p: { offset: number; limit: number; search?: string; categorySlug?: string }
  ): Promise<{ rows: ProductRow[]; total: number }> {
    const conds: SQL[] = [
      eq(products.status, "active"),
      exists(
        tx
          .select({ id: variants.id })
          .from(variants)
          .where(and(eq(variants.productId, products.id), eq(variants.status, "active")))
      ),
    ];
    if (p.search) conds.push(ilike(products.name, `%${escapeLike(p.search)}%`));
    if (p.categorySlug) {
      conds.push(
        exists(
          tx
            .select({ id: categories.id })
            .from(categories)
            .where(and(eq(categories.id, products.categoryId), eq(categories.slug, p.categorySlug)))
        )
      );
    }
    const where = and(...conds);
    const [rows, totals] = await Promise.all([
      tx
        .select()
        .from(products)
        .where(where)
        .orderBy(desc(products.createdAt))
        .limit(p.limit)
        .offset(p.offset),
      tx.select({ total: count() }).from(products).where(where),
    ]);
    return { rows, total: (totals[0] as { total: number }).total };
  },

  /** Active products with an active variant among `ids` (RLS keeps it to the shop). */
  byIds(tx: Db, ids: string[]): Promise<ProductRow[]> {
    return tx
      .select()
      .from(products)
      .where(
        and(
          inArray(products.id, ids),
          eq(products.status, "active"),
          exists(
            tx
              .select({ id: variants.id })
              .from(variants)
              .where(and(eq(variants.productId, products.id), eq(variants.status, "active")))
          )
        )
      );
  },

  async bySlug(tx: Db, slug: string): Promise<ProductRow | null> {
    const [row] = await tx
      .select()
      .from(products)
      .where(and(eq(products.slug, slug), eq(products.status, "active")));
    return row ?? null;
  },

  async variantsOf(tx: Db, productIds: string[]): Promise<VariantRow[]> {
    if (productIds.length === 0) return [];
    return tx
      .select()
      .from(variants)
      .where(and(inArray(variants.productId, productIds), eq(variants.status, "active")))
      .orderBy(asc(variants.price), asc(variants.sku));
  },

  async mediaOf(tx: Db, productIds: string[]): Promise<ProductMediaRow[]> {
    if (productIds.length === 0) return [];
    return tx
      .select()
      .from(productMedia)
      .where(inArray(productMedia.productId, productIds))
      .orderBy(asc(productMedia.position));
  },

  async ownStoreBuffer(tx: Db): Promise<number> {
    const [row] = await tx
      .select({ buffer: salesChannels.stockBuffer })
      .from(salesChannels)
      .where(eq(salesChannels.type, "own_store"))
      .limit(1);
    return row?.buffer ?? 0;
  },

  async categories(tx: Db): Promise<CategoryRow[]> {
    return tx.select().from(categories).orderBy(asc(categories.position), asc(categories.name));
  },
};
