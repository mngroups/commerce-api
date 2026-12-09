import type { Db } from "../db/client.js";
import { withShop } from "../db/with-shop.js";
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
