import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  productMedia,
  products,
  type StockMovementRow,
  type StockReservationRow,
  salesChannels,
  stockMovements,
  stockReservations,
  type VariantRow,
  variants,
} from "../../db/schema/index.js";
import { escapeLike } from "../../lib/like.js";

/** Queries only. Callers pass a transaction from withShop/withSystem. */
const available = sql<number>`${variants.onHand} - ${variants.reserved}`.mapWith(Number);

export type LevelFilter = "all" | "low" | "out";

export const stockRepository = {
  /**
   * Active variants of non-archived products: tracked ones by available stock (lowest first),
   * then untracked ones. `low` is 1..threshold available, `out` is 0 or less; both tracked only.
   */
  async listLevels(
    tx: Db,
    p: { search?: string; filter: LevelFilter; threshold: number; offset: number; limit: number }
  ) {
    const conds: SQL[] = [eq(variants.status, "active"), ne(products.status, "archived")];
    if (p.search) {
      const term = `%${escapeLike(p.search)}%`;
      conds.push(or(ilike(products.name, term), ilike(variants.sku, term)) as SQL);
    }
    if (p.filter === "low") {
      conds.push(eq(variants.trackStock, true), gt(available, 0), lte(available, p.threshold));
    }
    if (p.filter === "out") conds.push(eq(variants.trackStock, true), lte(available, 0));
    const where = and(...conds);
    const [rows, [totalRow]] = await Promise.all([
      tx
        .select({
          variant: variants,
          productName: products.name,
          productStatus: products.status,
          available,
          coverS3Key: sql<
            string | null
          >`(select ${productMedia.s3Key} from ${productMedia} where ${productMedia.productId} = ${products.id} order by ${productMedia.position}, ${productMedia.id} limit 1)`,
        })
        .from(variants)
        .innerJoin(products, eq(products.id, variants.productId))
        .where(where)
        .orderBy(desc(variants.trackStock), asc(available), asc(products.name), asc(variants.sku))
        .limit(p.limit)
        .offset(p.offset),
      tx
        .select({ n: count() })
        .from(variants)
        .innerJoin(products, eq(products.id, variants.productId))
        .where(where),
    ]);
    return { rows, total: totalRow?.n ?? 0 };
  },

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
