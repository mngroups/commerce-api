import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { orders, products, salesChannels, shops, variants } from "../db/schema/index.js";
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
      productId: product!.id,
      sku: opts.sku ?? `${slug}-m`,
      options: { Ukuran: "M" },
      price: opts.price ?? 75000,
      weightGrams: 200,
      onHand: opts.onHand ?? 0,
    })
    .returning();
  return { product: product!, variant: variant! };
}

/** A bare pending order on the shop's own-store channel. */
export async function seedOrder(db: Db, shopId: string, number = randomUUID().slice(0, 8)) {
  const [channel] = await db
    .select()
    .from(salesChannels)
    .where(eq(salesChannels.shopId, shopId))
    .limit(1);
  const [order] = await db
    .insert(orders)
    .values({
      shopId,
      channelId: channel!.id,
      buyerSnapshot: { email: "a@x.com", name: "A", phone: "08123456789" },
      number,
      status: "pending_payment",
      statusTokenHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
      subtotal: 0,
      total: 0,
      address: {},
      courier: "flat",
      service: "reguler",
    } as typeof orders.$inferInsert)
    .returning();
  return order!;
}
