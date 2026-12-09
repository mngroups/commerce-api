import type { Db } from "../db/client.js";
import { products, salesChannels, shops, variants } from "../db/schema/index.js";
import { SHOP_A, SHOP_B } from "./helpers.js";

/** Inserts a shop row (bypassing RLS; tests run as the table owner). */
export async function seedShop(db: Db, id = SHOP_A, slug = id === SHOP_B ? "toko-b" : "toko-a") {
  const [shop] = await db
    .insert(shops)
    .values({ id, slug, name: `Toko ${slug}` })
    .returning();
  const [ownStore] = await db
    .insert(salesChannels)
    .values({ shopId: id, type: "own_store", name: "Toko Online" })
    .returning();
  const [mall] = await db
    .insert(salesChannels)
    .values({ shopId: id, type: "mall", name: "Monexa Mall" })
    .returning();
  // biome-ignore lint/style/noNonNullAssertion: inserts return their row
  return { shop: shop!, ownStore: ownStore!, mall: mall! };
}

export async function seedProduct(
  db: Db,
  shopId: string,
  opts: { slug?: string; price?: number; onHand?: number; sku?: string } = {}
) {
  const slug = opts.slug ?? "kaos";
  const [product] = await db
    .insert(products)
    .values({ shopId, slug, name: "Kaos", description: "", status: "active" })
    .returning();
  const [variant] = await db
    .insert(variants)
    .values({
      shopId,
      // biome-ignore lint/style/noNonNullAssertion: insert returns its row
      productId: product!.id,
      sku: opts.sku ?? `${slug}-m`,
      options: { Ukuran: "M" },
      price: opts.price ?? 75000,
      weightGrams: 200,
      onHand: opts.onHand ?? 0,
    })
    .returning();
  // biome-ignore lint/style/noNonNullAssertion: inserts return their row
  return { product: product!, variant: variant! };
}
