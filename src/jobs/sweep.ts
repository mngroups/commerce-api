import { and, eq, exists, gt, inArray, ne, notExists, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { orderRefunds, orders, shopPaymentAccounts } from "../db/schema/index.js";
import { withShop, withSystem } from "../db/with-shop.js";
import { codReminderMail } from "../features/orders/cod-mail.js";
import { LATE_CONFIRM_MS } from "../features/orders/confirm.js";
import { ordersRepository } from "../features/orders/repository.js";
import { transitionOrder } from "../features/orders/service.js";
import { COD_REMIND_BEFORE_MS } from "../features/shipping/cod.js";
import { releaseReservation } from "../features/stock/service.js";
import { releaseRedemption } from "../features/vouchers/service.js";
import { enqueue } from "./outbox.js";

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
      if (order?.status !== "pending_payment" && order?.status !== "awaiting_confirmation") return;
      // An unconfirmed COD order was never late with a payment: it is cancelled, not expired.
      const to = order.status === "awaiting_confirmation" ? "cancelled" : "expired";
      await transitionOrder(tx, { order, to, source: "system", actor: "system" });
      releasedReservations += await releaseReservation(tx, order.id, "system");
      await releaseRedemption(tx, order.id);
      expiredOrders += 1;
    });
  }
  return { expiredOrders, releasedReservations };
}

/**
 * Reminds the seller once, by the shop's billing email, that a COD order lapses within 6
 * hours. Returns how many reminders were queued.
 */
export async function remindCod(db: Db, now: Date): Promise<number> {
  const before = new Date(now.getTime() + COD_REMIND_BEFORE_MS);
  // system: due orders span shops; each is then handled inside its own shop.
  const due = await withSystem(db, (tx) =>
    ordersRepository.dueCodReminders(tx, now, before, BATCH)
  );
  let sent = 0;
  for (const d of due) {
    await withShop(db, d.shopId, async (tx) => {
      const order = await ordersRepository.lock(tx, d.id);
      if (order?.status !== "awaiting_confirmation" || order.codRemindedAt) return;
      const shop = await ordersRepository.shop(tx, d.shopId);
      if (!shop?.billingEmail) return;
      await enqueue(tx, {
        shopId: d.shopId,
        topic: "notification.send",
        payload: codReminderMail(order, shop.billingEmail),
      });
      await ordersRepository.markCodReminded(tx, order.id, now);
      sent += 1;
    });
  }
  return sent;
}

/**
 * Wipes the keys of disconnected gateway accounts that no order still needs (spec §8): a
 * pending order, or an expired or cancelled one whose invoice may still be paid (a late
 * payment is accepted for 7 days, and a refused one must still verify to be recorded), or a
 * refund that is still `requested`.
 */
export async function purgeDisconnectedKeys(db: Db, now = new Date()): Promise<number> {
  const lateSince = new Date(now.getTime() - LATE_CONFIRM_MS);
  // system: platform-wide housekeeping across shops; the query names no shop data it returns.
  return withSystem(db, async (tx) => {
    const pending = tx
      .select({ one: sql`1` })
      .from(orders)
      .where(
        and(
          eq(orders.paymentAccountId, shopPaymentAccounts.id),
          or(
            eq(orders.status, "pending_payment"),
            and(
              inArray(orders.status, ["expired", "cancelled"]),
              gt(orders.paymentExpiresAt, lateSince)
            ),
            // A refund still being sent or asked about needs the keys to finish.
            exists(
              tx
                .select({ one: sql`1` })
                .from(orderRefunds)
                .where(
                  and(eq(orderRefunds.orderId, orders.id), eq(orderRefunds.status, "requested"))
                )
            )
          )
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
