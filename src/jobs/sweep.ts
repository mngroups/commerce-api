import type { Db } from "../db/client.js";

/**
 * Expires unpaid orders past `payment_expires_at` and releases their stock.
 * Filled in with the order service (Task 12); correctness never depends on it running on
 * time, because availability already ignores expired reservations.
 */
export async function sweepExpired(
  _db: Db,
  _now: Date
): Promise<{ expiredOrders: number; releasedReservations: number }> {
  return { expiredOrders: 0, releasedReservations: 0 };
}
