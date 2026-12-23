import { and, count, eq, gte, isNotNull } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type BiteshipPlan, shipments } from "../../db/schema/index.js";
import { localMonthStart, type ShopTimezone } from "../../lib/local-time.js";

/** Bookings a month on each Biteship plan; Enterprise is by contract, so it has no number. */
export const BITESHIP_PLAN_LIMITS: Record<BiteshipPlan, number | null> = {
  starter: 100,
  grow: 2000,
  scale: 10_000,
  enterprise: null,
};

/** The share of the limit at which the seller is warned. */
export const QUOTA_WARN_AT = 0.8;

/**
 * Parcels the shop booked with its aggregator since its calendar month began. Cancelled ones
 * count too: Biteship counts orders created.
 */
export async function bookingsThisMonth(
  tx: Db,
  shopId: string,
  timezone: ShopTimezone,
  now: Date
): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(shipments)
    .where(
      and(
        eq(shipments.operatorShopId, shopId),
        eq(shipments.providerKind, "aggregator"),
        isNotNull(shipments.externalId),
        gte(shipments.createdAt, localMonthStart(now, timezone))
      )
    );
  return row?.n ?? 0;
}

export const quotaWarns = (plan: BiteshipPlan, used: number): boolean => {
  const limit = BITESHIP_PLAN_LIMITS[plan];
  return limit !== null && used >= limit * QUOTA_WARN_AT;
};
