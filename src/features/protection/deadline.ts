import type { Db } from "../../db/client.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { ordersRepository } from "../orders/repository.js";
import { returnStock } from "../orders/returns.js";
import { transitionOrder } from "../orders/service.js";
import { freezeIfTrial, requestRefund } from "../refunds/service.js";
import { shipmentsRepository } from "../shipments/repository.js";
import { type BookingService, coming, unansweredBooking } from "../shipping/booking.js";
import { releaseRedemption } from "../vouchers/service.js";
import { mailAutoCancelled, shipReminderMail } from "./mail.js";
import { missedDeadlines } from "./repository.js";
import {
  DEADLINE_EXTENSION_MS,
  FREEZE_AFTER_MISSES,
  PROTECTION_WINDOW_MS,
  SHIP_REMIND_BEFORE_MS,
} from "./rules.js";

const BATCH = 100;
const SHIPPABLE = ["paid", "processing"];

/** Reminds the seller once, 24 hours before a protected order's ship deadline. */
export async function remindShipDeadlines(db: Db, now: Date): Promise<number> {
  const before = new Date(now.getTime() + SHIP_REMIND_BEFORE_MS);
  // system: due orders span shops; each is then handled inside its own shop.
  const due = await withSystem(db, (tx) =>
    ordersRepository.dueShipReminders(tx, now, before, BATCH)
  );
  let sent = 0;
  for (const d of due) {
    await withShop(db, d.shopId, async (tx) => {
      const order = await ordersRepository.lock(tx, d.id);
      if (!order || !SHIPPABLE.includes(order.status) || order.shipRemindedAt) return;
      const shop = await ordersRepository.shop(tx, d.shopId);
      if (!shop?.billingEmail) return;
      await enqueue(tx, {
        shopId: d.shopId,
        topic: "notification.send",
        payload: shipReminderMail(order, shop, shop.billingEmail),
      });
      await ordersRepository.markShipReminded(tx, order.id, now);
      sent += 1;
    });
  }
  return sent;
}

/** Still late and unsettled, under the row lock. */
const stillLate = (
  o: { status: string; shipDeadlineAt: Date | null; deadlineMissedAt: Date | null },
  now: Date
) =>
  SHIPPABLE.includes(o.status) &&
  !o.deadlineMissedAt &&
  o.shipDeadlineAt !== null &&
  o.shipDeadlineAt < now;

/**
 * Settles orders past their ship deadline. Protected ones are cancelled and refunded (after one
 * 48-hour extension while a booked courier is still coming); unprotected ones are only listed.
 */
export async function cancelLateOrders(
  db: Db,
  deps: {
    couriers: Pick<BookingService, "cancelComing">;
    log?: { error(obj: object, msg: string): void };
    /** Orders per run; tests make it small. */
    batch?: number;
  },
  now: Date
): Promise<{ cancelled: number; extended: number; listed: number }> {
  const result = { cancelled: 0, extended: 0, listed: 0 };
  // system: due orders span shops; each is then handled inside its own shop.
  const due = await withSystem(db, (tx) =>
    ordersRepository.dueShipDeadlines(tx, now, deps.batch ?? BATCH)
  );
  const settle = async (d: (typeof due)[number]): Promise<void> => {
    if (!d.buyerProtected) {
      await withShop(db, d.shopId, async (tx) => {
        const order = await ordersRepository.lock(tx, d.id);
        if (!order || order.buyerProtected || !stillLate(order, now)) return;
        await ordersRepository.markDeadlineMissed(tx, order.id, now);
        result.listed += 1;
      });
      return;
    }
    const first = await withShop(db, d.shopId, (tx) => shipmentsRepository.liveForOrder(tx, d.id));
    // A booking Biteship never answered cannot be cancelled there: give it up, like the seller's release.
    const stuck = unansweredBooking(first, now);
    if (stuck) await deps.couriers.cancelComing(d.shopId, d.id);
    const live = stuck
      ? await withShop(db, d.shopId, (tx) => shipmentsRepository.liveForOrder(tx, d.id))
      : first;
    if (coming(live)) {
      const extended = await withShop(db, d.shopId, async (tx) => {
        const order = await ordersRepository.lock(tx, d.id);
        if (!order || !stillLate(order, now)) return "skip" as const;
        if (order.shipDeadlineExtendedAt) return "spent" as const;
        await ordersRepository.extendShipDeadline(tx, order, DEADLINE_EXTENSION_MS, now);
        return "extended" as const;
      });
      if (extended === "extended") result.extended += 1;
      if (extended !== "spent") return;
      // Biteship is asked outside any transaction.
      if ((await deps.couriers.cancelComing(d.shopId, d.id)) === "picked") return;
    }
    await withShop(db, d.shopId, async (tx) => {
      const order = await ordersRepository.lock(tx, d.id);
      if (!order?.buyerProtected || !stillLate(order, now)) return;
      if (coming(await shipmentsRepository.liveForOrder(tx, order.id))) return;
      await transitionOrder(tx, {
        order,
        to: "cancelled",
        source: "system",
        actor: "system",
        note: "Tidak dikirim sebelum batas waktu",
      });
      await returnStock(tx, order, { actor: "system", note: "Tidak dikirim sebelum batas waktu" });
      await releaseRedemption(tx, order.id);
      // Biteship refusing the booking over the seller's quota is not the seller's miss.
      const attempt = await shipmentsRepository.latestForOrder(tx, order.id);
      const quota = attempt?.providerKind === "aggregator" && attempt.failure === "limit";
      await ordersRepository.markDeadlineMissed(tx, order.id, now, quota ? "quota" : "missed");
      await requestRefund(tx, order, now);
      const shop = await ordersRepository.shop(tx, order.shopId);
      if (shop) await mailAutoCancelled(tx, order, shop);
      const since = new Date(now.getTime() - PROTECTION_WINDOW_MS);
      if ((await missedDeadlines(tx, order.shopId, since)) >= FREEZE_AFTER_MISSES)
        await freezeIfTrial(tx, order, { actor: "system", now, reason: "missed_deadlines" });
      result.cancelled += 1;
    });
  };
  for (const d of due) {
    try {
      await settle(d);
    } catch (err) {
      // One stuck order (a Biteship fault, say) must not stop the others or the rest of the sweep.
      deps.log?.error({ err, orderId: d.id }, "ship deadline sweep failed for an order");
      // Next run tries the others first.
      await withShop(db, d.shopId, (tx) => ordersRepository.markSweepFailed(tx, d.id, now)).catch(
        () => undefined
      );
    }
  }
  return result;
}
