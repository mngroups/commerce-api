import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { withShop } from "../../db/with-shop.js";
import { localDayStart, localMonthStart } from "../../lib/local-time.js";
import { dashboardRepository as repo } from "./repository.js";
import type { Dashboard } from "./schema.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export function createDashboardService(db: Db) {
  return {
    summary(caller: ShopCaller, now: Date = new Date()): Promise<Dashboard> {
      return withShop(db, caller.shopId, async (tx) => {
        const dayStart = localDayStart(now);
        const [ordersToday, awaiting, ready, byChannel] = await Promise.all([
          repo.ordersBetween(tx, dayStart, new Date(dayStart.getTime() + DAY_MS)),
          repo.ordersIn(tx, ["pending_payment"]),
          repo.ordersIn(tx, ["paid", "processing"]),
          repo.revenueByChannel(tx, localMonthStart(now)),
        ]);
        return {
          orders_today: ordersToday,
          awaiting_payment: awaiting,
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
