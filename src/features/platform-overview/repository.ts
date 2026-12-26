import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { CURRENT_SUBSCRIPTION_STATUSES, shopSubscriptions, shops } from "../../db/schema/index.js";

/** Queries only. Spans every shop: call inside `withSystem`. */
export const platformOverviewRepository = {
  /** Every shop by name, with its current subscription when it has one. */
  shopsWithPlan(tx: Db) {
    return tx
      .select({
        id: shops.id,
        orgId: shops.orgId,
        name: shops.name,
        createdAt: shops.createdAt,
        suspendedReason: shops.suspendedReason,
        planCode: shopSubscriptions.planCode,
        status: shopSubscriptions.status,
        periodEnd: shopSubscriptions.currentPeriodEnd,
      })
      .from(shops)
      .leftJoin(
        shopSubscriptions,
        and(
          eq(shopSubscriptions.shopId, shops.id),
          inArray(shopSubscriptions.status, [...CURRENT_SUBSCRIPTION_STATUSES])
        )
      )
      .orderBy(asc(shops.name));
  },
};
