import { and, asc, count, desc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { ledgerEntries, orders, products, salesChannels, variants } from "../../db/schema/index.js";
import type { ShopTimezone } from "../../lib/local-time.js";

const NET_SALES = inArray(ledgerEntries.type, ["sale", "discount"]);
const sumAmount = () => sql<number>`coalesce(sum(${ledgerEntries.amount}), 0)`.mapWith(Number);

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

  /** `sale` + `discount` in `[from, to)`. */
  async revenueBetween(tx: Db, from: Date, to: Date): Promise<number> {
    const [row] = await tx
      .select({ amount: sumAmount() })
      .from(ledgerEntries)
      .where(and(NET_SALES, gte(ledgerEntries.occurredAt, from), lt(ledgerEntries.occurredAt, to)));
    return row?.amount ?? 0;
  },

  /** `sale` + `discount` since `from`, per day in `tz` (`YYYY-MM-DD`); days without sales absent. */
  revenueByDay(tx: Db, from: Date, tz: ShopTimezone) {
    const day = sql<string>`to_char(${ledgerEntries.occurredAt} at time zone ${sql.raw(`'${tz}'`)}, 'YYYY-MM-DD')`;
    return tx
      .select({ date: day, amount: sumAmount() })
      .from(ledgerEntries)
      .where(and(NET_SALES, gte(ledgerEntries.occurredAt, from)))
      .groupBy(day);
  },

  /** Tracked active variants of active products at `threshold` or fewer available. */
  lowStock(tx: Db, threshold: number, limit: number) {
    const available = sql<number>`${variants.onHand} - ${variants.reserved}`.mapWith(Number);
    return tx
      .select({
        productId: products.id,
        productName: products.name,
        sku: variants.sku,
        available,
      })
      .from(variants)
      .innerJoin(products, eq(products.id, variants.productId))
      .where(
        and(
          eq(variants.trackStock, true),
          eq(variants.status, "active"),
          eq(products.status, "active"),
          lte(available, threshold)
        )
      )
      .orderBy(asc(available), asc(variants.sku))
      .limit(limit);
  },

  recentOrders(tx: Db, limit: number) {
    return tx.select().from(orders).orderBy(desc(orders.createdAt)).limit(limit);
  },

  /** `sale` + `discount` since `from`, per channel type. */
  revenueByChannel(tx: Db, from: Date) {
    const amount = sumAmount();
    return tx
      .select({ channelType: salesChannels.type, amount })
      .from(ledgerEntries)
      .innerJoin(salesChannels, eq(salesChannels.id, ledgerEntries.channelId))
      .where(and(NET_SALES, gte(ledgerEntries.occurredAt, from)))
      .groupBy(salesChannels.type)
      .orderBy(desc(amount));
  },
};
