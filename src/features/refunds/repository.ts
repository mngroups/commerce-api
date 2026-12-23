import { and, asc, count, desc, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type OrderRefundRow, orderRefunds, orders } from "../../db/schema/index.js";

export const refundsRepository = {
  /** Inserts the order's one refund; null when it already has one. */
  async insert(
    tx: Db,
    v: {
      shopId: string;
      orderId: string;
      amount: number;
      provider: string;
      status: OrderRefundRow["status"];
    }
  ): Promise<OrderRefundRow | null> {
    const [row] = await tx.insert(orderRefunds).values(v).onConflictDoNothing().returning();
    return row ?? null;
  },

  /**
   * Refunds still `requested` and untouched since before `before` (by last update, so an
   * operator retry gets a fresh window), oldest first. Cross-shop: call under withSystem.
   */
  async stale(
    tx: Db,
    before: Date,
    limit: number
  ): Promise<Pick<OrderRefundRow, "id" | "shopId" | "createdAt">[]> {
    return tx
      .select({
        id: orderRefunds.id,
        shopId: orderRefunds.shopId,
        createdAt: orderRefunds.createdAt,
      })
      .from(orderRefunds)
      .where(and(eq(orderRefunds.status, "requested"), lt(orderRefunds.updatedAt, before)))
      .orderBy(asc(orderRefunds.updatedAt))
      .limit(limit);
  },

  async get(tx: Db, id: string): Promise<OrderRefundRow | null> {
    const [row] = await tx.select().from(orderRefunds).where(eq(orderRefunds.id, id));
    return row ?? null;
  },

  async lock(tx: Db, id: string): Promise<OrderRefundRow | null> {
    const [row] = await tx.select().from(orderRefunds).where(eq(orderRefunds.id, id)).for("update");
    return row ?? null;
  },

  async patch(
    tx: Db,
    id: string,
    patch: Partial<
      Pick<OrderRefundRow, "status" | "gatewayRef" | "failure" | "settledAt" | "settledBy">
    >
  ): Promise<void> {
    await tx
      .update(orderRefunds)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(orderRefunds.id, id));
  },

  /** The refunds of these orders, by order id. */
  async forOrders(tx: Db, orderIds: string[]): Promise<Map<string, OrderRefundRow>> {
    if (orderIds.length === 0) return new Map();
    const rows = await tx
      .select()
      .from(orderRefunds)
      .where(inArray(orderRefunds.orderId, orderIds));
    return new Map(rows.map((r) => [r.orderId, r]));
  },

  /** The shop's refunds with their order numbers, newest first. */
  async listForShop(tx: Db, shopId: string, p: { offset: number; limit: number }) {
    const where = eq(orderRefunds.shopId, shopId);
    const rows = await tx
      .select({ refund: orderRefunds, orderNumber: orders.number })
      .from(orderRefunds)
      .innerJoin(orders, eq(orders.id, orderRefunds.orderId))
      .where(where)
      .orderBy(desc(orderRefunds.createdAt), desc(orderRefunds.id))
      .limit(p.limit)
      .offset(p.offset);
    const [total] = await tx.select({ n: count() }).from(orderRefunds).where(where);
    return { rows, total: total?.n ?? 0 };
  },

  /** How many refunds the shop has in each status (absent statuses are missing). */
  async countByStatus(tx: Db, shopId: string): Promise<{ status: string; n: number }[]> {
    return tx
      .select({ status: orderRefunds.status, n: count() })
      .from(orderRefunds)
      .where(eq(orderRefunds.shopId, shopId))
      .groupBy(orderRefunds.status);
  },
};
