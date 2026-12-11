import { and, eq, ne, notExists, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { orders, shopPaymentAccounts } from "../db/schema/index.js";
import { withShop, withSystem } from "../db/with-shop.js";
import { ordersRepository } from "../features/orders/repository.js";
import { transitionOrder } from "../features/orders/service.js";
import { releaseReservation } from "../features/stock/service.js";
import { releaseRedemption } from "../features/vouchers/service.js";

const BATCH = 100;

/**
 * Expires unpaid orders past `payment_expires_at` and releases their stock, one order per
 * transaction. Correctness never depends on it running on time: availability already
 * ignores expired reservations.
 */
export async function sweepExpired(
  db: Db,
  now: Date
): Promise<{ expiredOrders: number; releasedReservations: number }> {
  let expiredOrders = 0;
  let releasedReservations = 0;
  for (const due of await ordersRepository.duePending(db, now, BATCH)) {
    await withShop(db, due.shopId, async (tx) => {
      const order = await ordersRepository.lock(tx, due.id);
      if (order?.status !== "pending_payment") return;
      await transitionOrder(tx, { order, to: "expired", source: "system", actor: "system" });
      releasedReservations += await releaseReservation(tx, order.id, "system");
      await releaseRedemption(tx, order.id);
      expiredOrders += 1;
    });
  }
  return { expiredOrders, releasedReservations };
}

/**
 * Wipes the keys of disconnected gateway accounts that no pending order still needs
 * (spec §8): until then they verify webhooks and checks for those orders.
 */
export async function purgeDisconnectedKeys(db: Db): Promise<number> {
  // system: platform-wide housekeeping across shops; the query names no shop data it returns.
  return withSystem(db, async (tx) => {
    const pending = tx
      .select({ one: sql`1` })
      .from(orders)
      .where(
        and(
          eq(orders.paymentAccountId, shopPaymentAccounts.id),
          eq(orders.status, "pending_payment")
        )
      );
    const purged = await tx
      .update(shopPaymentAccounts)
      .set({ credentialsEnc: "" })
      .where(
        and(
          eq(shopPaymentAccounts.status, "disconnected"),
          ne(shopPaymentAccounts.credentialsEnc, ""),
          notExists(pending)
        )
      )
      .returning({ id: shopPaymentAccounts.id });
    return purged.length;
  });
}
