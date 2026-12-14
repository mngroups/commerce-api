import type { StoreCategory, StoreProduct, StoreProductList } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { ProductMediaRow, ProductRow, VariantRow } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { storeCatalogRepository as repo } from "./repository.js";

export const MESSAGES_STORE_CATALOG = { notFound: "Produk tidak ditemukan" } as const;

/** Units a buyer can still take; untracked variants are capped at the cart maximum. */
export const UNTRACKED_AVAILABLE = 999;

export function availableOf(
  v: Pick<VariantRow, "trackStock" | "onHand" | "reserved">,
  buffer: number
) {
  return v.trackStock ? Math.max(0, v.onHand - v.reserved - buffer) : UNTRACKED_AVAILABLE;
}

export type StoreCatalogOptions = { mediaBaseUrl?: string };

export function createStoreCatalogService(db: Db, opts: StoreCatalogOptions = {}) {
  const base = opts.mediaBaseUrl?.replace(/\/+$/, "");
  const mediaUrl = (key: string) => (base ? `${base}/${key}` : key);

  async function shape(tx: Db, rows: ProductRow[]): Promise<StoreProduct[]> {
    const ids = rows.map((p) => p.id);
    const [vs, media, buffer] = await Promise.all([
      repo.variantsOf(tx, ids),
      repo.mediaOf(tx, ids),
      repo.ownStoreBuffer(tx),
    ]);
    const byProduct = <T extends { productId: string }>(list: T[], id: string) =>
      list.filter((x) => x.productId === id);
    return rows.map((p) => {
      const pv = byProduct(vs, p.id);
      const prices = pv.map((v) => v.price);
      return {
        id: p.id,
        slug: p.slug,
        name: p.name,
        description: p.description,
        category_id: p.categoryId,
        media: byProduct<ProductMediaRow>(media, p.id).map((m) => ({
          url: mediaUrl(m.s3Key),
          alt: m.alt,
        })),
        variants: pv.map((v) => ({
          id: v.id,
          sku: v.sku,
          options: v.options,
          price: v.price,
          compare_at_price: v.compareAtPrice,
          available: availableOf(v, buffer),
          weight_grams: v.weightGrams,
        })),
        price_min: prices.length ? Math.min(...prices) : 0,
        price_max: prices.length ? Math.max(...prices) : 0,
      };
    });
  }

  return {
    list(
      shopId: string,
      q: { page: number; page_size: number; search?: string; category?: string; ids?: string[] }
    ): Promise<StoreProductList> {
      return withShop(db, shopId, async (tx) => {
        if (q.ids) {
          const rows = await repo.byIds(tx, q.ids);
          const order = new Map(q.ids.map((id, i) => [id, i]));
          rows.sort((x, y) => (order.get(x.id) as number) - (order.get(y.id) as number));
          const items = await shape(tx, rows);
          return { items, total: items.length };
        }
        const { rows, total } = await repo.list(tx, {
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
          search: q.search,
          categorySlug: q.category,
        });
        return { items: await shape(tx, rows), total };
      });
    },

    get(shopId: string, slug: string): Promise<StoreProduct> {
      return withShop(db, shopId, async (tx) => {
        const row = await repo.bySlug(tx, slug);
        const [product] = row ? await shape(tx, [row]) : [];
        if (!product || product.variants.length === 0) {
          throw new AppError(404, MESSAGES_STORE_CATALOG.notFound);
        }
        return product;
      });
    },

    categories(shopId: string): Promise<StoreCategory[]> {
      return withShop(db, shopId, async (tx) =>
        (await repo.categories(tx)).map((c) => ({ id: c.id, slug: c.slug, name: c.name }))
      );
    },
  };
}

export type StoreCatalogService = ReturnType<typeof createStoreCatalogService>;
