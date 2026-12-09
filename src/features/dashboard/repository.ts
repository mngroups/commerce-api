import { and, count, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { ledgerEntries, orders, salesChannels } from "../../db/schema/index.js";

/** Queries only; callers pass a withShop transaction, so RLS scopes every row. */
export const dashboardRepository = {
  async ordersBetween(tx: Db, from: Date, to: Date): Promise<number> {
    const [row] = await tx
      .select({ n: count() })
      .from(orders)
      .where(and(gte(orders.createdAt, from), lt(orders.createdAt, to)));
    return row?.n ?? 0;
  },

  async ordersIn(tx: Db, statuses: (typeof orders.$inferSelect)["status"][]): Promise<number> {
    const [row] = await tx
      .select({ n: count() })
      .from(orders)
      .where(inArray(orders.status, statuses));
    return row?.n ?? 0;
  },

  /** `sale` + `discount` since `from`, per channel type. */
  revenueByChannel(tx: Db, from: Date) {
    const amount = sql<number>`coalesce(sum(${ledgerEntries.amount}), 0)`.mapWith(Number);
    return tx
      .select({ channelType: salesChannels.type, amount })
      .from(ledgerEntries)
      .innerJoin(salesChannels, eq(salesChannels.id, ledgerEntries.channelId))
      .where(
        and(inArray(ledgerEntries.type, ["sale", "discount"]), gte(ledgerEntries.occurredAt, from))
      )
      .groupBy(salesChannels.type)
      .orderBy(desc(amount));
  },
};
