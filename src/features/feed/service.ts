import type { StoreFeed, StoreFeedItem } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { ShopRow } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { variantLabel } from "../cart/service.js";
import { storefrontHost } from "../marketing/service.js";
import { hasFeature } from "../plans/service.js";
import { storeCatalogRepository as catalog } from "../store-catalog/repository.js";
import { availableOf, mediaUrlOf } from "../store-catalog/service.js";
import { feedRepository as repo } from "./repository.js";

export const MESSAGES_FEED = { notFound: "Feed katalog tidak tersedia" } as const;

const MAX_TITLE = 150;
const MAX_DESCRIPTION = 5000;
const MAX_EXTRA_IMAGES = 10;

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
};

/** Plain text from a product description that may hold HTML: tags out, entities decoded. */
export function plainText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
      if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? whole;
      const n =
        code[1]?.toLowerCase() === "x" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
    })
    .replace(/\s+/g, " ")
    .trim();
}

const isHttpUrl = (u: string) => /^https?:\/\//.test(u);
const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max).trimEnd() : s);

/**
 * `GET /store/v1/feed`: the shop's catalog for Google Merchant Center and Meta catalogs, one
 * item per active variant. 404 in mode uji and on plans without `catalog_feed`.
 */
export function createFeedService(
  db: Db,
  opts: { mediaBaseUrl?: string; singleShopId?: string; hostSuffix?: string } = {}
) {
  const mediaUrl = mediaUrlOf(opts.mediaBaseUrl);
  const limits = { singleShop: Boolean(opts.singleShopId) };

  return {
    /** `host`: the storefront host the request came through; links point there. */
    feed(shop: ShopRow, requestHost?: string): Promise<StoreFeed> {
      if (shop.isSandbox) throw new AppError(404, MESSAGES_FEED.notFound);
      const host =
        requestHost?.toLowerCase().replace(/:\d+$/, "") || storefrontHost(shop, opts.hostSuffix);
      if (!host) throw new AppError(404, MESSAGES_FEED.notFound);
      const base = `https://${host}`;
      return withShop(db, shop.id, async (tx) => {
        if (!(await hasFeature(tx, shop.id, "catalog_feed", limits))) {
          throw new AppError(404, MESSAGES_FEED.notFound);
        }
        const rows = await repo.activeProducts(tx);
        const ids = rows.map((p) => p.id);
        const [vs, media, cats, buffer] = await Promise.all([
          catalog.variantsOf(tx, ids),
          catalog.mediaOf(tx, ids),
          catalog.categories(tx),
          catalog.ownStoreBuffer(tx),
        ]);
        const categoryName = new Map(cats.map((c) => [c.id, c.name]));
        const items: StoreFeedItem[] = [];
        for (const p of rows) {
          const pv = vs.filter((v) => v.productId === p.id);
          const images = media
            .filter((m) => m.productId === p.id)
            .map((m) => mediaUrl(m.s3Key))
            .filter(isHttpUrl);
          const description = clip(plainText(p.description) || p.name, MAX_DESCRIPTION);
          for (const v of pv) {
            const onSale = v.compareAtPrice !== null && v.compareAtPrice > v.price;
            items.push({
              id: v.id,
              item_group_id: p.id,
              title: clip(pv.length > 1 ? `${p.name} - ${variantLabel(v)}` : p.name, MAX_TITLE),
              description,
              // The storefront has no per-variant URL yet: every variant links to its product.
              link: `${base}/produk/${encodeURIComponent(p.slug)}`,
              image_link: images[0] ?? null,
              additional_image_links: images.slice(1, 1 + MAX_EXTRA_IMAGES),
              // Google's terms: `price` is the regular price, `sale_price` what the buyer pays.
              price: onSale ? (v.compareAtPrice as number) : v.price,
              sale_price: onSale ? v.price : null,
              availability: availableOf(v, buffer) > 0 ? "in_stock" : "out_of_stock",
              brand: shop.name,
              condition: "new",
              product_type: (p.categoryId && categoryName.get(p.categoryId)) || null,
            });
          }
        }
        return { shop: { name: shop.name, url: base }, items };
      });
    },
  };
}

export type FeedService = ReturnType<typeof createFeedService>;
