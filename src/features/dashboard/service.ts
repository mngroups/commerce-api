import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { withShop } from "../../db/with-shop.js";
import {
  localDate,
  localDayStart,
  localMonthStart,
  type ShopTimezone,
} from "../../lib/local-time.js";
import { shopTimezone } from "../shops/timezone.js";
import { LOW_STOCK_AT } from "../stock/service.js";
import { dashboardRepository as repo } from "./repository.js";
import type { Dashboard } from "./schema.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const TREND_DAYS = 30;
const LIST_SIZE = 5;

/** Last month from its 1st up to the same point in time as `now` is into this month. */
function sameDaysLastMonth(now: Date, tz: ShopTimezone): { from: Date; to: Date } {
  const monthStart = localMonthStart(now, tz);
  const from = localMonthStart(new Date(monthStart.getTime() - 1), tz);
  const to = new Date(
    Math.min(from.getTime() + (now.getTime() - monthStart.getTime()), monthStart.getTime())
  );
  return { from, to };
}

export function createDashboardService(db: Db) {
  return {
    summary(caller: ShopCaller, now: Date = new Date()): Promise<Dashboard> {
      return withShop(db, caller.shopId, async (tx) => {
        const tz = await shopTimezone(tx, caller.shopId);
        const dayStart = localDayStart(now, tz);
        const monthStart = localMonthStart(now, tz);
        const prev = sameDaysLastMonth(now, tz);
        const trendStart = new Date(dayStart.getTime() - (TREND_DAYS - 1) * DAY_MS);
        const [ordersToday, awaiting, toConfirm, ready, byChannel] = await Promise.all([
          repo.ordersBetween(tx, dayStart, new Date(dayStart.getTime() + DAY_MS)),
          repo.ordersIn(tx, ["pending_payment"]),
          repo.ordersIn(tx, ["awaiting_confirmation"]),
          repo.ordersIn(tx, ["paid", "processing"]),
          repo.revenueByChannel(tx, monthStart),
        ]);
        const [revenuePrev, ordersMonth, ordersPrev, byDay, low, recent] = await Promise.all([
          repo.revenueBetween(tx, prev.from, prev.to),
          repo.ordersBetween(tx, monthStart, now),
          repo.ordersBetween(tx, prev.from, prev.to),
          repo.revenueByDay(tx, trendStart, tz),
          repo.lowStock(tx, LOW_STOCK_AT, LIST_SIZE),
          repo.recentOrders(tx, LIST_SIZE),
        ]);
        const amountOn = new Map(byDay.map((d) => [d.date, d.amount]));
        return {
          revenue_prev_month: revenuePrev,
          orders_month: ordersMonth,
          orders_prev_month: ordersPrev,
          revenue_daily: Array.from({ length: TREND_DAYS }, (_, i) => {
            const date = localDate(new Date(trendStart.getTime() + i * DAY_MS), tz);
            return { date, amount: amountOn.get(date) ?? 0 };
          }),
          low_stock: low.map((v) => ({
            product_id: v.productId,
            product_name: v.productName,
            sku: v.sku,
            available: v.available,
          })),
          recent_orders: recent.map((o) => ({
            id: o.id,
            number: o.number,
            status: o.status,
            total: o.total,
            buyer_name: o.address.recipient ?? o.buyerSnapshot.name ?? "",
            created_at: o.createdAt.toISOString(),
          })),
          orders_today: ordersToday,
          awaiting_payment: awaiting,
          awaiting_confirmation: toConfirm,
          ready_to_ship: ready,
          revenue_month: byChannel.reduce((s, r) => s + r.amount, 0),
          revenue_by_channel: byChannel.map((r) => ({
            channel_type: r.channelType,
            amount: r.amount,
          })),
        };
      });
    },
  };
}

export type DashboardService = ReturnType<typeof createDashboardService>;
