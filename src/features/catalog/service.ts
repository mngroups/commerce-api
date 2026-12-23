import type { FaqItem } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { CategoryRow, ProductRow, VariantRow } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { isUniqueViolation } from "../../lib/db-errors.js";
import { slugify, uniqueSlug } from "../../lib/slug.js";
import { assertCanAddProducts, hasFeature, MESSAGES_PLANS } from "../plans/service.js";
import { recordMovement } from "../stock/service.js";
import { catalogRepository as repo } from "./repository.js";
import {
  type Category,
  type CategoryInput,
  type ImportItem,
  type ImportSource,
  importItemSchema,
  type ProductCreate,
  type ProductDetail,
  type ProductPatch,
  type ProductQuery,
  type VariantInput,
} from "./schema.js";

export const MESSAGES_CATALOG = {
  notFound: "Data tidak ditemukan",
  skuTaken: "SKU sudah dipakai",
  categoryMissing: "Kategori tidak ditemukan",
  platformCategory: "Kategori mall tidak ditemukan",
} as const;

const IMPORT_BATCH = 100;

const toCategory = (r: CategoryRow): Category => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  position: r.position,
});

async function detail(tx: Db, product: ProductRow): Promise<ProductDetail> {
  const [vs, media] = await Promise.all([
    repo.activeVariants(tx, product.id),
    repo.media(tx, product.id),
  ]);
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    description: product.description,
    category_id: product.categoryId,
    platform_category_id: product.platformCategoryId,
    status: product.status,
    seo_title: product.seoTitle,
    seo_description: product.seoDescription,
    faq: product.faq,
    variants: vs.map((v) => ({
      id: v.id,
      sku: v.sku,
      options: v.options,
      price: v.price,
      compare_at_price: v.compareAtPrice,
      weight_grams: v.weightGrams,
      track_stock: v.trackStock,
      on_hand: v.onHand,
      reserved: v.reserved,
    })),
    media: media.map((m) => ({ id: m.id, s3_key: m.s3Key, alt: m.alt, position: m.position })),
    created_at: product.createdAt.toISOString(),
    updated_at: product.updatedAt.toISOString(),
  };
}

async function mustProduct(tx: Db, id: string): Promise<ProductRow> {
  const row = await repo.findProduct(tx, id);
  if (!row) throw new AppError(404, MESSAGES_CATALOG.notFound);
  return row;
}

/** Storefronts cache category lists and pages; tell them in the same transaction. */
function categoryChanged(tx: Db, shopId: string): Promise<void> {
  return enqueue(tx, { shopId, topic: "category.changed", payload: {} });
}

async function mustCategory(tx: Db, id: string | null | undefined): Promise<void> {
  if (id && !(await repo.categoryExists(tx, id)))
    throw new AppError(422, MESSAGES_CATALOG.categoryMissing);
}

/** `platform_categories` has no RLS, so the shop transaction can read it. Active only. */
async function mustPlatformCategory(tx: Db, id: string | null | undefined): Promise<void> {
  if (id && !(await repo.platformCategoryActive(tx, id)))
    throw new AppError(422, MESSAGES_CATALOG.platformCategory);
}

/** Inserts a variant; a SKU clash in this shop → 409. Initial stock is a `receive` movement. */
async function addVariant(
  tx: Db,
  caller: ShopCaller,
  productId: string,
  v: VariantInput,
  refType: "manual" | "import" = "manual"
): Promise<VariantRow> {
  let row: VariantRow;
  try {
    row = await repo.insertVariant(tx, {
      shopId: caller.shopId,
      productId,
      sku: v.sku,
      options: v.options,
      price: v.price,
      compareAtPrice: v.compare_at_price ?? null,
      weightGrams: v.weight_grams,
      trackStock: v.track_stock,
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError(409, MESSAGES_CATALOG.skuTaken);
    throw err;
  }
  if (v.initial_stock > 0) {
    await recordMovement(tx, {
      shopId: caller.shopId,
      variantId: row.id,
      type: "receive",
      qty: v.initial_stock,
      refType,
      actor: caller.userName,
    });
  }
  return row;
}

/** Writing a search title or description needs `seo_overrides`; clearing one never does. */
async function assertSeo(
  tx: Db,
  shopId: string,
  input: { seo_title?: string | null; seo_description?: string | null },
  limits: { singleShop: boolean }
): Promise<void> {
  if (input.seo_title == null && input.seo_description == null) return;
  if (!(await hasFeature(tx, shopId, "seo_overrides", limits))) {
    throw new AppError(403, MESSAGES_PLANS.seoOverrides);
  }
}

/** The FAQ to write: the seller's own on a plan with `ai_visibility`, else none (stored one kept). */
async function faqToWrite(
  tx: Db,
  shopId: string,
  faq: FaqItem[] | undefined,
  limits: { singleShop: boolean }
): Promise<FaqItem[] | undefined> {
  if (faq === undefined) return undefined;
  return (await hasFeature(tx, shopId, "ai_visibility", limits)) ? faq : undefined;
}

const changed = (tx: Db, shopId: string, productIds: string[]) =>
  enqueue(tx, { shopId, topic: "product.changed", payload: { product_ids: productIds } });

export function createCatalogService(db: Db, opts: { singleShopId?: string } = {}) {
  const limits = { singleShop: Boolean(opts.singleShopId) };
  const inShop = <T>(caller: ShopCaller, fn: (tx: Db) => Promise<T>) =>
    withShop(db, caller.shopId, fn);

  return {
    listProducts(caller: ShopCaller, q: ProductQuery) {
      return inShop(caller, async (tx) => {
        const { rows, total } = await repo.list(tx, {
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
          search: q.search || undefined,
          status: q.status,
          categoryId: q.category_id,
        });
        return {
          items: rows.map((r) => ({
            id: r.product.id,
            slug: r.product.slug,
            name: r.product.name,
            status: r.product.status,
            category_id: r.product.categoryId,
            platform_category_id: r.product.platformCategoryId,
            variant_count: r.variantCount,
            price_min: r.priceMin,
            price_max: r.priceMax,
            stock_total: r.stockTotal,
            cover_s3_key: r.coverS3Key,
            updated_at: r.product.updatedAt.toISOString(),
          })),
          total,
        };
      });
    },

    getProduct(caller: ShopCaller, id: string): Promise<ProductDetail> {
      return inShop(caller, async (tx) => detail(tx, await mustProduct(tx, id)));
    },

    createProduct(caller: ShopCaller, input: ProductCreate): Promise<ProductDetail> {
      return inShop(caller, async (tx) => {
        await assertCanAddProducts(tx, caller.shopId, 1, limits);
        await assertSeo(tx, caller.shopId, input, limits);
        await mustCategory(tx, input.category_id);
        await mustPlatformCategory(tx, input.platform_category_id);
        const slug = await uniqueSlug(
          (s) => repo.slugTaken(tx, "products", s),
          slugify(input.name)
        );
        const product = await repo.insertProduct(tx, {
          shopId: caller.shopId,
          slug,
          name: input.name,
          description: input.description,
          categoryId: input.category_id ?? null,
          platformCategoryId: input.platform_category_id ?? null,
          status: input.status,
          seoTitle: input.seo_title ?? null,
          seoDescription: input.seo_description ?? null,
          faq: (await faqToWrite(tx, caller.shopId, input.faq, limits)) ?? [],
        });
        for (const v of input.variants) await addVariant(tx, caller, product.id, v);
        await changed(tx, caller.shopId, [product.id]);
        return detail(tx, product);
      });
    },

    updateProduct(caller: ShopCaller, id: string, patch: ProductPatch): Promise<ProductDetail> {
      return inShop(caller, async (tx) => {
        const { status } = await mustProduct(tx, id);
        // Archived products do not count, so taking one out of the archive adds one.
        if (status === "archived" && patch.status) {
          await assertCanAddProducts(tx, caller.shopId, 1, limits);
        }
        await assertSeo(tx, caller.shopId, patch, limits);
        await mustCategory(tx, patch.category_id);
        await mustPlatformCategory(tx, patch.platform_category_id);
        await repo.updateProduct(tx, id, {
          name: patch.name,
          description: patch.description,
          categoryId: patch.category_id,
          platformCategoryId: patch.platform_category_id,
          status: patch.status,
          seoTitle: patch.seo_title,
          seoDescription: patch.seo_description,
          faq: await faqToWrite(tx, caller.shopId, patch.faq, limits),
        });
        await changed(tx, caller.shopId, [id]);
        return detail(tx, await mustProduct(tx, id));
      });
    },

    archiveProduct(caller: ShopCaller, id: string): Promise<void> {
      return inShop(caller, async (tx) => {
        await mustProduct(tx, id);
        await repo.updateProduct(tx, id, { status: "archived" });
        await changed(tx, caller.shopId, [id]);
      });
    },

    /** Replaces the product's variant set: listed ids are updated, new ones added, the rest removed. */
    upsertVariants(caller: ShopCaller, id: string, list: VariantInput[]): Promise<ProductDetail> {
      return inShop(caller, async (tx) => {
        const product = await mustProduct(tx, id);
        const existing = new Map((await repo.variantsOfProduct(tx, id)).map((v) => [v.id, v]));
        const kept = new Set<string>();
        for (const v of list) {
          if (!v.id) {
            await addVariant(tx, caller, id, v);
            continue;
          }
          if (!existing.has(v.id)) throw new AppError(404, MESSAGES_CATALOG.notFound);
          kept.add(v.id);
          try {
            await repo.updateVariant(tx, v.id, {
              sku: v.sku,
              options: v.options,
              price: v.price,
              compareAtPrice: v.compare_at_price ?? null,
              weightGrams: v.weight_grams,
              trackStock: v.track_stock,
              status: "active",
            });
          } catch (err) {
            if (isUniqueViolation(err)) throw new AppError(409, MESSAGES_CATALOG.skuTaken);
            throw err;
          }
        }
        await repo.removeVariants(
          tx,
          [...existing.keys()].filter((vid) => !kept.has(vid))
        );
        await repo.updateProduct(tx, id, {});
        await changed(tx, caller.shopId, [id]);
        return detail(tx, product);
      });
    },

    addMedia(
      caller: ShopCaller,
      id: string,
      m: { s3_key: string; alt: string }
    ): Promise<ProductDetail> {
      return inShop(caller, async (tx) => {
        const product = await mustProduct(tx, id);
        const position = (await repo.media(tx, id)).length;
        await repo.insertMedia(tx, {
          shopId: caller.shopId,
          productId: id,
          s3Key: m.s3_key,
          alt: m.alt,
          position,
        });
        await changed(tx, caller.shopId, [id]);
        return detail(tx, product);
      });
    },

    reorderMedia(caller: ShopCaller, id: string, ids: string[]): Promise<ProductDetail> {
      return inShop(caller, async (tx) => {
        const product = await mustProduct(tx, id);
        for (const [position, mediaId] of ids.entries())
          await repo.setMediaPosition(tx, mediaId, id, position);
        await changed(tx, caller.shopId, [id]);
        return detail(tx, product);
      });
    },

    removeMedia(caller: ShopCaller, id: string, mediaId: string): Promise<ProductDetail> {
      return inShop(caller, async (tx) => {
        const product = await mustProduct(tx, id);
        if (!(await repo.deleteMedia(tx, mediaId, id)))
          throw new AppError(404, MESSAGES_CATALOG.notFound);
        await changed(tx, caller.shopId, [id]);
        return detail(tx, product);
      });
    },

    async listCategories(caller: ShopCaller) {
      return { items: (await inShop(caller, (tx) => repo.listCategories(tx))).map(toCategory) };
    },

    createCategory(caller: ShopCaller, input: CategoryInput): Promise<Category> {
      return inShop(caller, async (tx) => {
        const slug = await uniqueSlug(
          (s) => repo.slugTaken(tx, "categories", s),
          slugify(input.name)
        );
        const row = await repo.insertCategory(tx, {
          shopId: caller.shopId,
          slug,
          name: input.name,
          position: input.position ?? 0,
        });
        await categoryChanged(tx, caller.shopId);
        return toCategory(row);
      });
    },

    updateCategory(caller: ShopCaller, id: string, input: CategoryInput): Promise<Category> {
      return inShop(caller, async (tx) => {
        const row = await repo.updateCategory(tx, id, {
          name: input.name,
          position: input.position,
        });
        if (!row) throw new AppError(404, MESSAGES_CATALOG.notFound);
        await categoryChanged(tx, caller.shopId);
        return toCategory(row);
      });
    },

    deleteCategory(caller: ShopCaller, id: string): Promise<void> {
      return inShop(caller, async (tx) => {
        if (!(await repo.deleteCategory(tx, id)))
          throw new AppError(404, MESSAGES_CATALOG.notFound);
        await categoryChanged(tx, caller.shopId);
      });
    },

    /**
     * Bulk upsert by SKU (no route in 1a; project 2's CSV import calls it). Rows with the same
     * new product name become variants of one product. Bad rows are reported, not fatal.
     */
    async importProducts(
      caller: ShopCaller,
      items: ImportItem[],
      _source: ImportSource,
      channelId?: string
    ): Promise<{ created: number; updated: number; errors: { row: number; message: string }[] }> {
      let created = 0;
      let updated = 0;
      const errors: { row: number; message: string }[] = [];
      const parsed = items.map((item, i) => ({
        row: i + 1,
        result: importItemSchema.safeParse(item),
      }));
      for (const p of parsed) {
        if (!p.result.success)
          errors.push({
            row: p.row,
            message: p.result.error.issues[0]?.message ?? "Data tidak valid",
          });
      }
      const valid = parsed.flatMap((p) =>
        p.result.success ? [{ row: p.row, item: p.result.data }] : []
      );
      for (let start = 0; start < valid.length; start += IMPORT_BATCH) {
        await inShop(caller, async (tx) => {
          const touched = new Set<string>();
          const newProducts = new Map<string, string>();
          for (const { row, item } of valid.slice(start, start + IMPORT_BATCH)) {
            const existing = await repo.findVariantBySku(tx, item.sku);
            if (existing) {
              await repo.updateVariant(tx, existing.id, { price: item.price, status: "active" });
              touched.add(existing.productId);
              updated += 1;
              continue;
            }
            let productId = newProducts.get(item.name);
            if (!productId) {
              try {
                await assertCanAddProducts(tx, caller.shopId, 1, limits);
              } catch (err) {
                if (!(err instanceof AppError) || err.code !== 403) throw err;
                errors.push({ row, message: err.message });
                continue;
              }
              const slug = await uniqueSlug(
                (s) => repo.slugTaken(tx, "products", s),
                slugify(item.name)
              );
              const product = await repo.insertProduct(tx, {
                shopId: caller.shopId,
                slug,
                name: item.name,
                description: item.description ?? "",
                status: "draft",
              });
              productId = product.id;
              newProducts.set(item.name, productId);
            }
            const variant = await addVariant(
              tx,
              caller,
              productId,
              {
                sku: item.sku,
                options: item.options ?? {},
                price: item.price,
                weight_grams: item.weight_grams ?? 0,
                track_stock: true,
                initial_stock: item.stock ?? 0,
              },
              "import"
            );
            if (item.external_item_id && channelId) {
              await repo.insertListing(tx, {
                shopId: caller.shopId,
                channelId,
                variantId: variant.id,
                externalItemId: item.external_item_id,
                externalSku: item.sku,
              });
            }
            touched.add(productId);
            created += 1;
          }
          if (touched.size) await changed(tx, caller.shopId, [...touched]);
        });
      }
      return { created, updated, errors };
    },
  };
}

export type CatalogService = ReturnType<typeof createCatalogService>;
