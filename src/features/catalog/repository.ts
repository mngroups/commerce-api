import { and, asc, count, desc, eq, ilike, inArray, type SQL, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type CategoryRow,
  categories,
  channelListings,
  type ProductMediaRow,
  type ProductRow,
  platformCategories,
  productMedia,
  products,
  type VariantRow,
  variants,
} from "../../db/schema/index.js";
import { escapeLike } from "../../lib/like.js";

/** Queries only; callers pass a withShop transaction, so RLS scopes every row. */
export const catalogRepository = {
  async slugTaken(tx: Db, table: "products" | "categories", slug: string): Promise<boolean> {
    const t = table === "products" ? products : categories;
    return (await tx.select({ id: t.id }).from(t).where(eq(t.slug, slug)).limit(1)).length > 0;
  },

  async list(
    tx: Db,
    p: {
      offset: number;
      limit: number;
      search?: string;
      status?: ProductRow["status"];
      categoryId?: string;
    }
  ) {
    const conds: SQL[] = [];
    if (p.search) conds.push(ilike(products.name, `%${escapeLike(p.search)}%`));
    if (p.status) conds.push(eq(products.status, p.status));
    if (p.categoryId) conds.push(eq(products.categoryId, p.categoryId));
    const where = conds.length ? and(...conds) : undefined;
    const active = sql`${variants.status} = 'active'`;
    const [rows, totals] = await Promise.all([
      tx
        .select({
          product: products,
          variantCount: sql<number>`count(${variants.id}) filter (where ${active})`.mapWith(Number),
          priceMin:
            sql<number>`coalesce(min(${variants.price}) filter (where ${active}), 0)`.mapWith(
              Number
            ),
          priceMax:
            sql<number>`coalesce(max(${variants.price}) filter (where ${active}), 0)`.mapWith(
              Number
            ),
          stockTotal:
            sql<number>`coalesce(sum(${variants.onHand}) filter (where ${active}), 0)`.mapWith(
              Number
            ),
          // The first photo by position, or null.
          coverS3Key: sql<
            string | null
          >`(select ${productMedia.s3Key} from ${productMedia} where ${productMedia.productId} = ${products.id} order by ${productMedia.position}, ${productMedia.id} limit 1)`,
        })
        .from(products)
        .leftJoin(variants, eq(variants.productId, products.id))
        .where(where)
        .groupBy(products.id)
        .orderBy(desc(products.updatedAt), desc(products.id))
        .limit(p.limit)
        .offset(p.offset),
      tx.select({ total: count() }).from(products).where(where),
    ]);
    return { rows, total: (totals[0] as { total: number }).total };
  },

  async findProduct(tx: Db, id: string): Promise<ProductRow | null> {
    const [row] = await tx.select().from(products).where(eq(products.id, id));
    return row ?? null;
  },

  async findProductByName(tx: Db, name: string): Promise<ProductRow | null> {
    const [row] = await tx.select().from(products).where(eq(products.name, name)).limit(1);
    return row ?? null;
  },

  activeVariants(tx: Db, productId: string): Promise<VariantRow[]> {
    return tx
      .select()
      .from(variants)
      .where(and(eq(variants.productId, productId), eq(variants.status, "active")))
      .orderBy(asc(variants.sku));
  },

  media(tx: Db, productId: string): Promise<ProductMediaRow[]> {
    return tx
      .select()
      .from(productMedia)
      .where(eq(productMedia.productId, productId))
      .orderBy(asc(productMedia.position));
  },

  async insertProduct(tx: Db, values: typeof products.$inferInsert): Promise<ProductRow> {
    const [row] = await tx.insert(products).values(values).returning();
    return row as ProductRow;
  },

  async updateProduct(
    tx: Db,
    id: string,
    values: Partial<typeof products.$inferInsert>
  ): Promise<void> {
    await tx
      .update(products)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(products.id, id));
  },

  async insertVariant(tx: Db, values: typeof variants.$inferInsert): Promise<VariantRow> {
    const [row] = await tx.insert(variants).values(values).returning();
    return row as VariantRow;
  },

  async updateVariant(
    tx: Db,
    id: string,
    values: Partial<typeof variants.$inferInsert>
  ): Promise<void> {
    await tx.update(variants).set(values).where(eq(variants.id, id));
  },

  async findVariantBySku(tx: Db, sku: string): Promise<VariantRow | null> {
    const [row] = await tx.select().from(variants).where(eq(variants.sku, sku));
    return row ?? null;
  },

  variantsOfProduct(tx: Db, productId: string): Promise<VariantRow[]> {
    return tx.select().from(variants).where(eq(variants.productId, productId));
  },

  async removeVariants(tx: Db, ids: string[]): Promise<void> {
    if (ids.length)
      await tx.update(variants).set({ status: "removed" }).where(inArray(variants.id, ids));
  },

  async insertMedia(tx: Db, values: typeof productMedia.$inferInsert): Promise<void> {
    await tx.insert(productMedia).values(values);
  },

  async setMediaPosition(tx: Db, id: string, productId: string, position: number): Promise<void> {
    await tx
      .update(productMedia)
      .set({ position })
      .where(and(eq(productMedia.id, id), eq(productMedia.productId, productId)));
  },

  async deleteMedia(tx: Db, id: string, productId: string): Promise<number> {
    const rows = await tx
      .delete(productMedia)
      .where(and(eq(productMedia.id, id), eq(productMedia.productId, productId)))
      .returning({ id: productMedia.id });
    return rows.length;
  },

  async insertListing(tx: Db, values: typeof channelListings.$inferInsert): Promise<void> {
    await tx.insert(channelListings).values(values).onConflictDoNothing();
  },

  listCategories(tx: Db): Promise<CategoryRow[]> {
    return tx.select().from(categories).orderBy(asc(categories.position), asc(categories.name));
  },

  async insertCategory(tx: Db, values: typeof categories.$inferInsert): Promise<CategoryRow> {
    const [row] = await tx.insert(categories).values(values).returning();
    return row as CategoryRow;
  },

  async updateCategory(
    tx: Db,
    id: string,
    values: Partial<typeof categories.$inferInsert>
  ): Promise<CategoryRow | null> {
    const [row] = await tx.update(categories).set(values).where(eq(categories.id, id)).returning();
    return row ?? null;
  },

  async deleteCategory(tx: Db, id: string): Promise<number> {
    return (
      await tx.delete(categories).where(eq(categories.id, id)).returning({ id: categories.id })
    ).length;
  },

  async categoryExists(tx: Db, id: string): Promise<boolean> {
    return (
      (await tx.select({ id: categories.id }).from(categories).where(eq(categories.id, id)))
        .length > 0
    );
  },

  async platformCategoryActive(tx: Db, id: string): Promise<boolean> {
    const rows = await tx
      .select({ id: platformCategories.id })
      .from(platformCategories)
      .where(and(eq(platformCategories.id, id), eq(platformCategories.active, true)));
    return rows.length > 0;
  },
};
