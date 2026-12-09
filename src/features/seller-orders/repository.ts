import { and, asc, count, desc, eq, ilike, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  ledgerEntries,
  type OrderRow,
  orderStatusHistory,
  orders,
  type SalesChannelRow,
  salesChannels,
  variants,
} from "../../db/schema/index.js";
import { escapeLike } from "../../lib/like.js";

/** Queries only; callers pass a withShop transaction, so RLS scopes every row. */
export const sellerOrdersRepository = {
  async list(
    tx: Db,
    p: {
      offset: number;
      limit: number;
      status?: OrderRow["status"];
      channelId?: string;
      search?: string;
    }
  ): Promise<{ rows: { order: OrderRow; channel: SalesChannelRow }[]; total: number }> {
    const conds: SQL[] = [];
    if (p.status) conds.push(eq(orders.status, p.status));
    if (p.channelId) conds.push(eq(orders.channelId, p.channelId));
    if (p.search) {
      const term = `%${escapeLike(p.search)}%`;
      conds.push(
        or(ilike(orders.number, term), ilike(sql`${orders.address}->>'recipient'`, term)) as SQL
      );
    }
    const where = conds.length ? and(...conds) : undefined;
    const [rows, totals] = await Promise.all([
      tx
        .select({ order: orders, channel: salesChannels })
        .from(orders)
        .innerJoin(salesChannels, eq(salesChannels.id, orders.channelId))
        .where(where)
        .orderBy(desc(orders.createdAt))
        .limit(p.limit)
        .offset(p.offset),
      tx.select({ total: count() }).from(orders).where(where),
    ]);
    return { rows, total: (totals[0] as { total: number }).total };
  },

  async find(tx: Db, id: string): Promise<{ order: OrderRow; channel: SalesChannelRow } | null> {
    const [row] = await tx
      .select({ order: orders, channel: salesChannels })
      .from(orders)
      .innerJoin(salesChannels, eq(salesChannels.id, orders.channelId))
      .where(eq(orders.id, id));
    return row ?? null;
  },

  history(tx: Db, orderId: string) {
    return tx
      .select()
      .from(orderStatusHistory)
      .where(eq(orderStatusHistory.orderId, orderId))
      .orderBy(asc(orderStatusHistory.createdAt));
  },

  ledger(tx: Db, orderId: string) {
    return tx
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.orderId, orderId))
      .orderBy(asc(ledgerEntries.occurredAt));
  },

  async tracked(tx: Db, variantId: string): Promise<boolean> {
    const [row] = await tx
      .select({ track: variants.trackStock })
      .from(variants)
      .where(eq(variants.id, variantId));
    return row?.track ?? false;
  },

  async setStatusTokenHash(tx: Db, id: string, hash: string) {
    await tx.update(orders).set({ statusTokenHash: hash }).where(eq(orders.id, id));
  },
};
