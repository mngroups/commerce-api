import type { MallProduct, MallProductList, MallShop, MallSort } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { isMallEligible, MESSAGES_MALL } from "../plans/eligibility.js";
import { MESSAGES_STORE_CATALOG, mediaUrlOf, shapeProducts } from "../store-catalog/service.js";
import { type MallRow, mallRepository as repo } from "./repository.js";
import { toPrefixQuery } from "./search.js";

export type MallListQuery = {
  page: number;
  page_size: number;
  search?: string;
  category?: string;
  shop?: string;
  sort?: MallSort;
};

/** The mall's catalog: one read across every eligible shop. */
export function createMallCatalogService(db: Db, opts: { mediaBaseUrl?: string } = {}) {
  const mediaUrl = mediaUrlOf(opts.mediaBaseUrl);

  async function shape(tx: Db, rows: MallRow[]): Promise<MallProduct[]> {
    const buffers = await repo.mallBuffers(tx, [...new Set(rows.map((r) => r.shop.id))]);
    const shaped = await shapeProducts(
      tx,
      rows.map((r) => r.product),
      { mediaUrl, bufferOf: (shopId) => buffers.get(shopId) ?? 0 }
    );
    return shaped.map((p, i) => ({
      ...p,
      shop: (rows[i] as MallRow).shop,
      platform_category_id: (rows[i] as MallRow).product.platformCategoryId,
    }));
  }

  return {
    list(q: MallListQuery): Promise<MallProductList> {
      const query = q.search ? toPrefixQuery(q.search) : null;
      const sort = q.sort ?? (query ? "relevance" : "newest");
      // system: the mall lists every eligible shop; each query joins on listedOnMall.
      return withSystem(db, async (tx) => {
        const { rows, total } = await repo.list(tx, {
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
          query,
          categorySlug: q.category,
          shopSlug: q.shop,
          sort,
        });
        return { items: await shape(tx, rows), total };
      });
    },

    get(shopSlug: string, slug: string): Promise<MallProduct> {
      // system: the mall reads any eligible shop's product; the query joins on listedOnMall.
      return withSystem(db, async (tx) => {
        const row = await repo.bySlug(tx, shopSlug, slug);
        if (!row) throw new AppError(404, MESSAGES_STORE_CATALOG.notFound);
        return (await shape(tx, [row]))[0] as MallProduct;
      });
    },

    shop(slug: string): Promise<MallShop> {
      // system: a shop header on the mall; the shop is named by its slug.
      return withSystem(db, async (tx) => {
        const shop = await repo.shopBySlug(tx, slug);
        if (!shop || !(await isMallEligible(tx, shop.id))) {
          throw new AppError(404, MESSAGES_MALL.unavailable);
        }
        return shop;
      });
    },
  };
}

export type MallCatalogService = ReturnType<typeof createMallCatalogService>;
