import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type BuyerRow,
  buyerAddresses,
  buyerBusinesses,
  buyerMerges,
  buyerSessions,
  buyers,
  carts,
  checkouts,
  orders,
  shopCustomers,
} from "../../db/schema/index.js";

/** Queries only. Every query names both buyer ids; runs inside `withSystem` (cross-shop). */
export const mergeRepository = {
  /** Locks both rows in id order, so two merges of the same pair can't deadlock. */
  async lockPair(tx: Db, a: string, b: string): Promise<BuyerRow[]> {
    return tx
      .select()
      .from(buyers)
      .where(inArray(buyers.id, [a, b]))
      .orderBy(asc(buyers.id))
      .for("update");
  },

  async moveOrders(tx: Db, from: string, to: string): Promise<number> {
    const rows = await tx
      .update(orders)
      .set({ buyerId: to })
      .where(eq(orders.buyerId, from))
      .returning({ id: orders.id });
    return rows.length;
  },

  async moveCheckouts(tx: Db, from: string, to: string): Promise<number> {
    const rows = await tx
      .update(checkouts)
      .set({ buyerId: to })
      .where(eq(checkouts.buyerId, from))
      .returning({ id: checkouts.id });
    return rows.length;
  },

  async moveCarts(tx: Db, from: string, to: string): Promise<number> {
    const rows = await tx
      .update(carts)
      .set({ buyerId: to })
      .where(eq(carts.buyerId, from))
      .returning({ id: carts.id });
    return rows.length;
  },

  /** The survivor keeps its default address; the absorbed one's default is cleared first. */
  async moveAddresses(tx: Db, from: string, to: string): Promise<number> {
    const [survivorDefault] = await tx
      .select({ n: count() })
      .from(buyerAddresses)
      .where(and(eq(buyerAddresses.buyerId, to), eq(buyerAddresses.isDefault, true)));
    if ((survivorDefault?.n ?? 0) > 0) {
      await tx
        .update(buyerAddresses)
        .set({ isDefault: false })
        .where(eq(buyerAddresses.buyerId, from));
    }
    const rows = await tx
      .update(buyerAddresses)
      .set({ buyerId: to })
      .where(eq(buyerAddresses.buyerId, from))
      .returning({ id: buyerAddresses.id });
    return rows.length;
  },

  /** Moved only when the survivor has none; otherwise the absorbed one is dropped. */
  async moveBusiness(tx: Db, from: string, to: string): Promise<number> {
    const [kept] = await tx
      .select({ id: buyerBusinesses.buyerId })
      .from(buyerBusinesses)
      .where(eq(buyerBusinesses.buyerId, to));
    if (kept) {
      await tx.delete(buyerBusinesses).where(eq(buyerBusinesses.buyerId, from));
      return 0;
    }
    const rows = await tx
      .update(buyerBusinesses)
      .set({ buyerId: to })
      .where(eq(buyerBusinesses.buyerId, from))
      .returning({ id: buyerBusinesses.buyerId });
    return rows.length;
  },

  /**
   * Per shop, the absorbed customer row folds into the survivor's: counts and totals
   * summed, earliest first and latest last order, consent if either, notes joined.
   */
  async combineCustomers(tx: Db, from: string, to: string): Promise<number> {
    const [n] = await tx
      .select({ n: count() })
      .from(shopCustomers)
      .where(eq(shopCustomers.buyerId, from));
    await tx.execute(sql`
      insert into shop_customers
        (shop_id, buyer_id, first_order_at, last_order_at, order_count, total_spent,
         marketing_consent, note)
      select shop_id, ${to}, first_order_at, last_order_at, order_count, total_spent,
             marketing_consent, note
        from shop_customers where buyer_id = ${from}
      on conflict (shop_id, buyer_id) do update set
        first_order_at = least(shop_customers.first_order_at, excluded.first_order_at),
        last_order_at = greatest(shop_customers.last_order_at, excluded.last_order_at),
        order_count = shop_customers.order_count + excluded.order_count,
        total_spent = shop_customers.total_spent + excluded.total_spent,
        marketing_consent = shop_customers.marketing_consent or excluded.marketing_consent,
        note = concat_ws(E'\\n\\n', nullif(shop_customers.note, ''), nullif(excluded.note, ''))`);
    await tx.delete(shopCustomers).where(eq(shopCustomers.buyerId, from));
    return n?.n ?? 0;
  },

  async deleteSessions(tx: Db, buyerId: string): Promise<number> {
    const rows = await tx
      .delete(buyerSessions)
      .where(eq(buyerSessions.buyerId, buyerId))
      .returning({ id: buyerSessions.id });
    return rows.length;
  },

  /** Earlier merges that kept the absorbed buyer now point at the new survivor. */
  async repointMerges(tx: Db, from: string, to: string): Promise<number> {
    const rows = await tx
      .update(buyerMerges)
      .set({ survivorId: to })
      .where(eq(buyerMerges.survivorId, from))
      .returning({ id: buyerMerges.id });
    return rows.length;
  },

  async deleteBuyer(tx: Db, id: string): Promise<void> {
    await tx.delete(buyers).where(eq(buyers.id, id));
  },

  async insertMerge(tx: Db, v: typeof buyerMerges.$inferInsert): Promise<void> {
    await tx.insert(buyerMerges).values(v);
  },
};
