import { and, asc, eq, lt } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type OrderRefundRow, orderRefunds } from "../../db/schema/index.js";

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

  /** Refunds still `requested` since before `before`, oldest first. Cross-shop: call under withSystem. */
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
      .where(and(eq(orderRefunds.status, "requested"), lt(orderRefunds.createdAt, before)))
      .orderBy(asc(orderRefunds.createdAt))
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
};
