import type { Cart, CartAddInput, CartLine } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { CartRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { hashToken, newToken } from "../../lib/tokens.js";
import { MESSAGES_STOCK } from "../stock/service.js";
import { availableOf } from "../store-catalog/service.js";
import { cartRepository as repo, type VariantInfo } from "./repository.js";

export const MESSAGES_CART = {
  notFound: "Keranjang tidak ditemukan",
  lineNotFound: "Barang tidak ada di keranjang",
  productGone: "Produk tidak ditemukan",
} as const;

const available = (info: VariantInfo | undefined) =>
  info?.sellable ? availableOf(info, info.buffer) : 0;

export const variantLabel = (info: Pick<VariantInfo, "options" | "sku">) =>
  Object.values(info.options).join(" / ") || info.sku;

/** Throws when an item may not go in this cart; runs inside the add transaction. */
export type Admit = (
  tx: Db,
  item: { shopId: string; variantId: string; productName: string }
) => Promise<void>;

export function createCartService(db: Db) {
  async function cartOf(tx: Db, token: string | null): Promise<CartRow> {
    const cart = token ? await repo.byTokenHash(tx, hashToken(token)) : null;
    if (!cart) throw new AppError(404, MESSAGES_CART.notFound);
    return cart;
  }

  /**
   * The cart as the buyer sees it now. Showing a price counts as the buyer seeing it, so
   * `seen_unit_price` follows the current price here; checkout compares against it.
   */
  async function view(tx: Db, cart: CartRow, token: string | null = null): Promise<Cart> {
    const items = await repo.items(tx, cart.id);
    const info = await repo.variantInfo(
      tx,
      items.map((i) => i.variantId)
    );
    const lines: CartLine[] = [];
    const shops = new Map<string, { shop_id: string; shop_name: string; subtotal: number }>();
    for (const item of items) {
      const v = info.get(item.variantId) as VariantInfo;
      if (item.seenUnitPrice !== v.price)
        await repo.setItem(tx, item.id, { seenUnitPrice: v.price });
      const lineTotal = v.price * item.qty;
      lines.push({
        id: item.id,
        shop_id: item.shopId,
        variant_id: item.variantId,
        product_name: v.productName,
        variant_label: variantLabel(v),
        unit_price: v.price,
        qty: item.qty,
        line_total: lineTotal,
        available: available(v),
      });
      const group = shops.get(item.shopId) ?? {
        shop_id: item.shopId,
        shop_name: v.shopName,
        subtotal: 0,
      };
      group.subtotal += lineTotal;
      shops.set(item.shopId, group);
    }
    const groups = [...shops.values()];
    return { token, lines, shops: groups, subtotal: groups.reduce((s, g) => s + g.subtotal, 0) };
  }

  /** Puts `qty` of a variant in the cart (replacing what was there); 409 past availability. */
  async function place(tx: Db, cartId: string, variantId: string, qty: number, admit?: Admit) {
    const info = (await repo.variantInfo(tx, [variantId])).get(variantId);
    if (!info?.sellable) throw new AppError(404, MESSAGES_CART.productGone);
    if (admit) await admit(tx, { shopId: info.shopId, variantId, productName: info.productName });
    if (qty > available(info)) throw new AppError(409, MESSAGES_STOCK.short);
    const existing = await repo.itemByVariant(tx, cartId, variantId);
    if (existing) await repo.setItem(tx, existing.id, { qty, seenUnitPrice: info.price });
    else
      await repo.insertItem(tx, {
        cartId,
        shopId: info.shopId,
        variantId,
        qty,
        seenUnitPrice: info.price,
      });
  }

  return {
    create(): Promise<Cart> {
      // system: a cart spans shops; each variant read joins its own shop.
      return withSystem(db, async (tx) => {
        const { token, hash } = newToken();
        return view(tx, await repo.create(tx, hash), token);
      });
    },

    get(token: string | null): Promise<Cart> {
      // system: a cart spans shops; each variant read joins its own shop.
      return withSystem(db, async (tx) => view(tx, await cartOf(tx, token)));
    },

    /** `admit` may refuse the variant's shop (the mall takes only mall-eligible shops). */
    add(token: string | null, input: CartAddInput, opts: { admit?: Admit } = {}): Promise<Cart> {
      // system: a cart spans shops; each variant read joins its own shop.
      return withSystem(db, async (tx) => {
        const cart = await cartOf(tx, token);
        const existing = await repo.itemByVariant(tx, cart.id, input.variant_id);
        await place(tx, cart.id, input.variant_id, (existing?.qty ?? 0) + input.qty, opts.admit);
        await repo.touch(tx, cart.id);
        return view(tx, cart);
      });
    },

    update(token: string | null, itemId: string, qty: number): Promise<Cart> {
      // system: a cart spans shops; each variant read joins its own shop.
      return withSystem(db, async (tx) => {
        const cart = await cartOf(tx, token);
        const item = await repo.item(tx, cart.id, itemId);
        if (!item) throw new AppError(404, MESSAGES_CART.lineNotFound);
        if (qty === 0) await repo.deleteItem(tx, item.id);
        else await place(tx, cart.id, item.variantId, qty);
        await repo.touch(tx, cart.id);
        return view(tx, cart);
      });
    },

    remove(token: string | null, itemId: string): Promise<Cart> {
      return this.update(token, itemId, 0);
    },

    /**
     * Folds the buyer's other carts into this one and gives it to the buyer, so the
     * storefront's cart token keeps working. Quantities add up, capped at availability.
     */
    merge(token: string | null, buyerId: string): Promise<Cart> {
      // system: a cart spans shops; each variant read joins its own shop.
      return withSystem(db, async (tx) => {
        const cart = await cartOf(tx, token);
        for (const other of await repo.otherBuyerCarts(tx, buyerId, cart.id)) {
          const items = await repo.items(tx, other.id);
          const info = await repo.variantInfo(
            tx,
            items.map((i) => i.variantId)
          );
          for (const item of items) {
            const v = info.get(item.variantId);
            const existing = await repo.itemByVariant(tx, cart.id, item.variantId);
            const qty = Math.min((existing?.qty ?? 0) + item.qty, available(v));
            if (qty > 0) await place(tx, cart.id, item.variantId, qty);
          }
          await repo.deleteCart(tx, other.id);
        }
        await repo.setBuyer(tx, cart.id, buyerId);
        return view(tx, cart);
      });
    },
  };
}

export type CartService = ReturnType<typeof createCartService>;
