import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type ProductRow,
  platformCategories,
  products,
  salesChannels,
  shopSubscriptions,
  shops,
  variants,
} from "../../db/schema/index.js";
import { PRODUCT_RANK_VECTOR, PRODUCT_TSVECTOR } from "./search.js";

export type MallSortKey = "relevance" | "newest" | "price_asc" | "price_desc";
export type MallShopRow = { id: string; slug: string; name: string };
export type MallRow = { product: ProductRow; shop: MallShopRow };

/**
 * A product is on the mall when it, its category, a variant and its shop are all live and
 * the shop's subscription is on trial or active. Mirrors `isMallEligible` (a test checks
 * they agree); every mall query starts from this condition.
 */
export function listedOnMall(tx: Db): SQL {
  return and(
    eq(products.status, "active"),
    isNotNull(products.platformCategoryId),
    exists(
      tx
        .select({ id: platformCategories.id })
        .from(platformCategories)
        .where(
          and(
            eq(platformCategories.id, products.platformCategoryId),
            eq(platformCategories.active, true)
          )
        )
    ),
    exists(
      tx
        .select({ id: variants.id })
        .from(variants)
        .where(and(eq(variants.productId, products.id), eq(variants.status, "active")))
    ),
    eq(shops.status, "active"),
    eq(shops.isDemo, false),
    // A frozen shop takes no new orders, so it leaves the mall.
    isNull(shops.ordersFrozenAt),
    // A sandbox shop (mode uji) sells nothing real.
    eq(shops.isSandbox, false),
    exists(
      tx
        .select({ id: shopSubscriptions.id })
        .from(shopSubscriptions)
        .where(
          and(
            eq(shopSubscriptions.shopId, shops.id),
            inArray(shopSubscriptions.status, ["trial", "active"])
          )
        )
    )
  ) as SQL;
}

const minPrice = sql`(select min(${variants.price}) from ${variants} where ${variants.productId} = ${products.id} and ${variants.status} = 'active')`;
const shopCols = { id: shops.id, slug: shops.slug, name: shops.name };

/** Queries only. Callers run them in `withSystem`; every one filters on `listedOnMall`. */
export const mallRepository = {
  async list(
    tx: Db,
    p: {
      offset: number;
      limit: number;
      query: string | null;
      categorySlug?: string;
      shopSlug?: string;
      sort: MallSortKey;
    }
  ): Promise<{ rows: MallRow[]; total: number }> {
    const conds: SQL[] = [listedOnMall(tx)];
    const tsquery = p.query ? sql`to_tsquery('simple', ${p.query})` : null;
    if (tsquery) conds.push(sql`${PRODUCT_TSVECTOR} @@ ${tsquery}`);
    if (p.shopSlug) conds.push(eq(shops.slug, p.shopSlug));
    if (p.categorySlug) {
      // The category itself or, for a root, any of its children.
      conds.push(sql`exists (
        select 1 from ${platformCategories} pc
        left join ${platformCategories} parent on parent.id = pc.parent_id
        where pc.id = ${products.platformCategoryId}
          and (pc.slug = ${p.categorySlug} or parent.slug = ${p.categorySlug}))`);
    }
    const where = and(...conds);
    const order: SQL[] =
      p.sort === "price_asc"
        ? [sql`${minPrice} asc`]
        : p.sort === "price_desc"
          ? [sql`${minPrice} desc`]
          : p.sort === "relevance" && tsquery
            ? [sql`ts_rank(${PRODUCT_RANK_VECTOR}, ${tsquery}) desc`, desc(products.createdAt)]
            : [desc(products.createdAt)];
    const [rows, totals] = await Promise.all([
      tx
        .select({ product: products, shop: shopCols })
        .from(products)
        .innerJoin(shops, eq(shops.id, products.shopId))
        .where(where)
        .orderBy(...order, asc(products.id))
        .limit(p.limit)
        .offset(p.offset),
      tx
        .select({ total: count() })
        .from(products)
        .innerJoin(shops, eq(shops.id, products.shopId))
        .where(where),
    ]);
    return { rows, total: (totals[0] as { total: number }).total };
  },

  async bySlug(tx: Db, shopSlug: string, slug: string): Promise<MallRow | null> {
    const [row] = await tx
      .select({ product: products, shop: shopCols })
      .from(products)
      .innerJoin(shops, eq(shops.id, products.shopId))
      .where(and(listedOnMall(tx), eq(shops.slug, shopSlug), eq(products.slug, slug)));
    return row ?? null;
  },

  async shopBySlug(tx: Db, slug: string): Promise<MallShopRow | null> {
    const [row] = await tx.select(shopCols).from(shops).where(eq(shops.slug, slug));
    return row ?? null;
  },

  /** Each shop's mall-channel stock buffer (0 when the shop has no mall channel). */
  async mallBuffers(tx: Db, shopIds: string[]): Promise<Map<string, number>> {
    if (shopIds.length === 0) return new Map();
    const rows = await tx
      .select({ shopId: salesChannels.shopId, buffer: salesChannels.stockBuffer })
      .from(salesChannels)
      .where(and(eq(salesChannels.type, "mall"), inArray(salesChannels.shopId, shopIds)));
    return new Map(rows.map((r) => [r.shopId, r.buffer]));
  },
};
