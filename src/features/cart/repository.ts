import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type CartItemRow,
  type CartRow,
  cartItems,
  carts,
  products,
  salesChannels,
  shops,
  variants,
} from "../../db/schema/index.js";

/** What the cart needs to know about a variant, from any shop. */
export type VariantInfo = {
  variantId: string;
  shopId: string;
  shopName: string;
  productName: string;
  sku: string;
  options: Record<string, string>;
  price: number;
  weightGrams: number;
  trackStock: boolean;
  onHand: number;
  reserved: number;
  buffer: number;
  /** Active shop, active product, active variant. */
  sellable: boolean;
};

/**
 * Queries only. Carts span shops, so these run outside withShop (as the table owner) and
 * every cross-shop read is explicit about the shop it joins.
 */
export const cartRepository = {
  async create(tx: Db, tokenHash: string): Promise<CartRow> {
    const [row] = await tx.insert(carts).values({ tokenHash }).returning();
    return row as CartRow;
  },

  async byTokenHash(
    tx: Db,
    tokenHash: string,
    opts: { lock?: boolean } = {}
  ): Promise<CartRow | null> {
    const q = tx.select().from(carts).where(eq(carts.tokenHash, tokenHash));
    const [row] = opts.lock ? await q.for("update") : await q;
    return row ?? null;
  },

  async otherBuyerCarts(tx: Db, buyerId: string, exceptId: string): Promise<CartRow[]> {
    return tx
      .select()
      .from(carts)
      .where(and(eq(carts.buyerId, buyerId), ne(carts.id, exceptId)));
  },

  async setBuyer(tx: Db, cartId: string, buyerId: string) {
    await tx.update(carts).set({ buyerId }).where(eq(carts.id, cartId));
  },

  async deleteCart(tx: Db, cartId: string) {
    await tx.delete(carts).where(eq(carts.id, cartId));
  },

  async touch(tx: Db, cartId: string) {
    await tx.update(carts).set({ updatedAt: new Date() }).where(eq(carts.id, cartId));
  },

  async items(tx: Db, cartId: string): Promise<CartItemRow[]> {
    return tx
      .select()
      .from(cartItems)
      .where(eq(cartItems.cartId, cartId))
      .orderBy(asc(cartItems.addedAt), asc(cartItems.id));
  },

  async item(tx: Db, cartId: string, id: string): Promise<CartItemRow | null> {
    const [row] = await tx
      .select()
      .from(cartItems)
      .where(and(eq(cartItems.cartId, cartId), eq(cartItems.id, id)));
    return row ?? null;
  },

  async itemByVariant(tx: Db, cartId: string, variantId: string): Promise<CartItemRow | null> {
    const [row] = await tx
      .select()
      .from(cartItems)
      .where(and(eq(cartItems.cartId, cartId), eq(cartItems.variantId, variantId)));
    return row ?? null;
  },

  async insertItem(
    tx: Db,
    v: { cartId: string; shopId: string; variantId: string; qty: number; seenUnitPrice: number }
  ) {
    await tx.insert(cartItems).values(v);
  },

  async setItem(tx: Db, id: string, v: { qty?: number; seenUnitPrice?: number }) {
    await tx.update(cartItems).set(v).where(eq(cartItems.id, id));
  },

  async deleteItems(tx: Db, ids: string[]) {
    if (ids.length) await tx.delete(cartItems).where(inArray(cartItems.id, ids));
  },

  async deleteItem(tx: Db, id: string) {
    await tx.delete(cartItems).where(eq(cartItems.id, id));
  },

  async variantInfo(tx: Db, variantIds: string[]): Promise<Map<string, VariantInfo>> {
    if (variantIds.length === 0) return new Map();
    const buffer = sql<number>`coalesce((select ${salesChannels.stockBuffer} from ${salesChannels}
      where ${salesChannels.shopId} = ${variants.shopId} and ${salesChannels.type} = 'own_store'
      limit 1), 0)`.mapWith(Number);
    const rows = await tx
      .select({
        variantId: variants.id,
        shopId: variants.shopId,
        shopName: shops.name,
        productName: products.name,
        sku: variants.sku,
        options: variants.options,
        price: variants.price,
        weightGrams: variants.weightGrams,
        trackStock: variants.trackStock,
        onHand: variants.onHand,
        reserved: variants.reserved,
        buffer,
        sellable: sql<boolean>`${shops.status} = 'active' and ${products.status} = 'active'
          and ${variants.status} = 'active'`,
      })
      .from(variants)
      .innerJoin(products, eq(products.id, variants.productId))
      .innerJoin(shops, eq(shops.id, variants.shopId))
      .where(inArray(variants.id, variantIds));
    return new Map(rows.map((r) => [r.variantId, r]));
  },
};
