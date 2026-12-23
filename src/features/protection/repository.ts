import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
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
