import { and, count, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type VoucherRow, voucherRedemptions, vouchers } from "../../db/schema/index.js";

type VoucherValues = Omit<
  typeof vouchers.$inferInsert,
  "id" | "shopId" | "usedCount" | "createdAt"
>;

/** Queries only; callers pass a withShop transaction, so RLS scopes every row. */
export const vouchersRepository = {
  async list(tx: Db, p: { offset: number; limit: number }) {
    const [rows, totals] = await Promise.all([
      tx.select().from(vouchers).orderBy(desc(vouchers.createdAt)).limit(p.limit).offset(p.offset),
      tx.select({ total: count() }).from(vouchers),
    ]);
    return { rows, total: (totals[0] as { total: number }).total };
  },

  async find(tx: Db, id: string): Promise<VoucherRow | null> {
    const [row] = await tx.select().from(vouchers).where(eq(vouchers.id, id));
    return row ?? null;
  },

  /** Filters by shop explicitly too: checkout runs outside RLS. */
  async findByCode(
    tx: Db,
    shopId: string,
    code: string,
    opts: { lock?: boolean } = {}
  ): Promise<VoucherRow | null> {
    const q = tx
      .select()
      .from(vouchers)
      .where(and(eq(vouchers.shopId, shopId), eq(vouchers.code, code)));
    const [row] = opts.lock ? await q.for("update") : await q;
    return row ?? null;
  },

  async insert(tx: Db, shopId: string, v: VoucherValues): Promise<VoucherRow> {
    const [row] = await tx
      .insert(vouchers)
      .values({ ...v, shopId })
      .returning();
    return row as VoucherRow;
  },

  async update(tx: Db, id: string, v: Partial<VoucherValues>): Promise<VoucherRow> {
    const [row] = await tx.update(vouchers).set(v).where(eq(vouchers.id, id)).returning();
    return row as VoucherRow;
  },

  async buyerUses(tx: Db, voucherId: string, email: string): Promise<number> {
    const [row] = await tx
      .select({ n: count() })
      .from(voucherRedemptions)
      .where(
        and(eq(voucherRedemptions.voucherId, voucherId), eq(voucherRedemptions.buyerEmail, email))
      );
    return row?.n ?? 0;
  },

  async redemptionFor(tx: Db, orderId: string) {
    const [row] = await tx
      .select()
      .from(voucherRedemptions)
      .where(eq(voucherRedemptions.orderId, orderId));
    return row ?? null;
  },

  async lockById(tx: Db, id: string): Promise<VoucherRow | null> {
    const [row] = await tx.select().from(vouchers).where(eq(vouchers.id, id)).for("update");
    return row ?? null;
  },

  async unredeem(tx: Db, voucherId: string, orderId: string) {
    await tx.delete(voucherRedemptions).where(eq(voucherRedemptions.orderId, orderId));
    await tx
      .update(vouchers)
      .set({ usedCount: sql`${vouchers.usedCount} - 1` })
      .where(eq(vouchers.id, voucherId));
  },

  async redeem(
    tx: Db,
    r: { shopId: string; voucherId: string; orderId: string; buyerEmail: string }
  ) {
    await tx
      .update(vouchers)
      .set({ usedCount: sql`${vouchers.usedCount} + 1` })
      .where(eq(vouchers.id, r.voucherId));
    await tx.insert(voucherRedemptions).values(r);
  },
};
