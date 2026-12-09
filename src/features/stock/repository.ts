import { and, asc, count, desc, eq, inArray, lte, type SQL, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type StockMovementRow,
  type StockReservationRow,
  salesChannels,
  stockMovements,
  stockReservations,
  type VariantRow,
  variants,
} from "../../db/schema/index.js";

/** Queries only. Callers pass a transaction from withShop/withSystem. */
export const stockRepository = {
  async lockVariants(tx: Db, ids: string[]): Promise<VariantRow[]> {
    // Ascending id order: concurrent checkouts lock in the same order, so they can't deadlock.
    return tx
      .select()
      .from(variants)
      .where(inArray(variants.id, ids))
      .orderBy(asc(variants.id))
      .for("update");
  },

  async findVariant(tx: Db, id: string): Promise<VariantRow | null> {
    const [row] = await tx.select().from(variants).where(eq(variants.id, id));
    return row ?? null;
  },

  async bump(tx: Db, id: string, onHand: number, reserved: number): Promise<VariantRow> {
    const [row] = await tx
      .update(variants)
      .set({
        onHand: sql`${variants.onHand} + ${onHand}`,
        reserved: sql`${variants.reserved} + ${reserved}`,
      })
      .where(eq(variants.id, id))
      .returning();
    return row as VariantRow;
  },

  async insertMovement(tx: Db, values: typeof stockMovements.$inferInsert): Promise<void> {
    await tx.insert(stockMovements).values(values);
  },

  async channelBuffer(tx: Db, channelId: string): Promise<number> {
    const [row] = await tx
      .select({ buffer: salesChannels.stockBuffer })
      .from(salesChannels)
      .where(eq(salesChannels.id, channelId));
    return row?.buffer ?? 0;
  },

  heldExpired(tx: Db, variantIds: string[]): Promise<StockReservationRow[]> {
    return (
      tx
        .select()
        .from(stockReservations)
        .where(
          and(
            inArray(stockReservations.variantId, variantIds),
            eq(stockReservations.status, "held"),
            lte(stockReservations.expiresAt, sql`now()`)
          )
        )
        // Rows another transaction is already releasing (sweep, confirm) are skipped, not awaited:
        // waiting on them while holding the variant locks would deadlock.
        .orderBy(asc(stockReservations.variantId))
        .for("update", { skipLocked: true })
    );
  },

  heldForOrder(tx: Db, orderId: string): Promise<StockReservationRow[]> {
    return (
      tx
        .select()
        .from(stockReservations)
        .where(and(eq(stockReservations.orderId, orderId), eq(stockReservations.status, "held")))
        // Variant order, like `lockVariants`, so every stock path locks in the same order.
        .orderBy(asc(stockReservations.variantId))
        .for("update")
    );
  },

  /** Moves a reservation out of `held`; false when it already left (never counted twice). */
  async setReservationStatus(
    tx: Db,
    id: string,
    status: "converted" | "released"
  ): Promise<boolean> {
    const rows = await tx
      .update(stockReservations)
      .set({ status })
      .where(and(eq(stockReservations.id, id), eq(stockReservations.status, "held")))
      .returning({ id: stockReservations.id });
    return rows.length > 0;
  },

  async insertReservation(tx: Db, values: typeof stockReservations.$inferInsert): Promise<void> {
    await tx.insert(stockReservations).values(values);
  },

  async listMovements(
    tx: Db,
    p: { variantId?: string; offset: number; limit: number }
  ): Promise<{ rows: StockMovementRow[]; total: number }> {
    const where: SQL | undefined = p.variantId
      ? eq(stockMovements.variantId, p.variantId)
      : undefined;
    const [rows, totals] = await Promise.all([
      tx
        .select()
        .from(stockMovements)
        .where(where)
        .orderBy(desc(stockMovements.createdAt), desc(stockMovements.id))
        .limit(p.limit)
        .offset(p.offset),
      tx.select({ total: count() }).from(stockMovements).where(where),
    ]);
    return { rows, total: (totals[0] as { total: number }).total };
  },
};
