import { and, asc, desc, eq, gte, lt } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type ShopStatus,
  type SuspendReason,
  shopStatusEvents,
  shops,
} from "../../db/schema/index.js";
import { enqueue } from "../../jobs/outbox.js";

export type StatusEvent = { at: Date; status: ShopStatus; reason: SuspendReason | null };

/**
 * Changes a shop's status, records it and queues a storefront refresh. Call inside withSystem.
 * Returns false when the shop already is that way (or does not exist): nothing is written.
 */
export async function setShopStatus(
  tx: Db,
  p: {
    shopId: string;
    status: ShopStatus;
    reason: SuspendReason | null;
    actorUserId: string | null;
    /** Tests fix the time. By default it is read once the shop is locked, so events never run backwards. */
    now?: Date;
  }
): Promise<boolean> {
  // Locked, so two changes at once cannot both record one.
  const [shop] = await tx
    .select({ status: shops.status, reason: shops.suspendedReason })
    .from(shops)
    .where(eq(shops.id, p.shopId))
    .for("update");
  if (!shop || (shop.status === p.status && shop.reason === p.reason)) return false;
  const now = p.now ?? new Date();
  await tx
    .update(shops)
    .set({
      status: p.status,
      suspendedReason: p.reason,
      suspendedAt: p.status === "suspended" ? now : null,
    })
    .where(eq(shops.id, p.shopId));
  await tx.insert(shopStatusEvents).values({
    shopId: p.shopId,
    status: p.status,
    reason: p.reason,
    at: now,
    actorUserId: p.actorUserId,
  });
  // The storefront caches the shop view; without this a closed store stays open for a while.
  await enqueue(tx, {
    shopId: p.shopId,
    topic: "storefront.changed",
    payload: { tags: ["config"] },
  });
  return true;
}

const eventColumns = {
  at: shopStatusEvents.at,
  status: shopStatusEvents.status,
  reason: shopStatusEvents.reason,
};

/** The events in `[start, end)`, plus the last one before it (the state at the start). */
export async function statusEventsFor(
  tx: Db,
  shopId: string,
  range: { start: Date; end: Date }
): Promise<StatusEvent[]> {
  const before = await tx
    .select(eventColumns)
    .from(shopStatusEvents)
    .where(and(eq(shopStatusEvents.shopId, shopId), lt(shopStatusEvents.at, range.start)))
    .orderBy(desc(shopStatusEvents.at))
    .limit(1);
  const inside = await tx
    .select(eventColumns)
    .from(shopStatusEvents)
    .where(
      and(
        eq(shopStatusEvents.shopId, shopId),
        gte(shopStatusEvents.at, range.start),
        lt(shopStatusEvents.at, range.end)
      )
    )
    .orderBy(asc(shopStatusEvents.at));
  return [...before, ...inside];
}
