import { and, count, desc, eq, gte, isNull, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  orders,
  type ProtectionAction,
  type ShopRow,
  shopProtectionEvents,
  shops,
} from "../../db/schema/index.js";

/** Sets the freeze only when the shop is not frozen; the row, or null when already frozen. */
export async function markFrozen(
  tx: Db,
  shopId: string,
  reason: string,
  now: Date
): Promise<ShopRow | null> {
  const [row] = await tx
    .update(shops)
    .set({ ordersFrozenAt: now, ordersFrozenReason: reason as ShopRow["ordersFrozenReason"] })
    .where(and(eq(shops.id, shopId), isNull(shops.ordersFrozenAt)))
    .returning();
  return row ?? null;
}

/** Clears the freeze only when set; true when it did. */
export async function markUnfrozen(tx: Db, shopId: string): Promise<boolean> {
  const rows = await tx
    .update(shops)
    .set({ ordersFrozenAt: null, ordersFrozenReason: null })
    .where(and(eq(shops.id, shopId), sql`${shops.ordersFrozenAt} is not null`))
    .returning({ id: shops.id });
  return rows.length > 0;
}

export async function recordEvent(
  tx: Db,
  e: {
    shopId: string;
    action: ProtectionAction;
    reason?: string | null;
    note?: string;
    actor: string;
  }
): Promise<void> {
  await tx.insert(shopProtectionEvents).values({
    shopId: e.shopId,
    action: e.action,
    reason: e.reason ?? null,
    note: e.note ?? "",
    actor: e.actor,
  });
}

/** The shop's protection columns, or null when there is no such shop. */
export async function protectionOf(
  tx: Db,
  shopId: string
): Promise<Pick<ShopRow, "trialGraduatedAt" | "ordersFrozenAt" | "ordersFrozenReason"> | null> {
  const [row] = await tx
    .select({
      trialGraduatedAt: shops.trialGraduatedAt,
      ordersFrozenAt: shops.ordersFrozenAt,
      ordersFrozenReason: shops.ordersFrozenReason,
    })
    .from(shops)
    .where(eq(shops.id, shopId));
  return row ?? null;
}

/** Newest first. */
export function recentEvents(tx: Db, shopId: string, limit: number) {
  return tx
    .select()
    .from(shopProtectionEvents)
    .where(eq(shopProtectionEvents.shopId, shopId))
    .orderBy(desc(shopProtectionEvents.createdAt), desc(shopProtectionEvents.id))
    .limit(limit);
}

/**
 * Graduates (`at` set) or returns to the trial (`at` null), only when that changes the shop;
 * true when it did.
 */
export async function setGraduated(tx: Db, shopId: string, at: Date | null): Promise<boolean> {
  const rows = await tx
    .update(shops)
    .set({ trialGraduatedAt: at })
    .where(
      and(
        eq(shops.id, shopId),
        at ? isNull(shops.trialGraduatedAt) : sql`${shops.trialGraduatedAt} is not null`
      )
    )
    .returning({ id: shops.id });
  return rows.length > 0;
}

/** Every order of the shop, protected or not, whose ship deadline was missed since `since`. */
export async function allMissedDeadlines(tx: Db, shopId: string, since: Date): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(orders)
    .where(
      and(
        eq(orders.shopId, shopId),
        eq(orders.deadlineMiss, "missed"),
        gte(orders.deadlineMissedAt, since)
      )
    );
  return row?.n ?? 0;
}

/** Protected orders of the shop whose ship deadline was missed since `since`. */
export async function missedDeadlines(tx: Db, shopId: string, since: Date): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(orders)
    .where(
      and(
        eq(orders.shopId, shopId),
        eq(orders.buyerProtected, true),
        eq(orders.deadlineMiss, "missed"),
        gte(orders.deadlineMissedAt, since)
      )
    );
  return row?.n ?? 0;
}
