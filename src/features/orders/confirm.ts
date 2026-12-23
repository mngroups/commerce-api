import type { PaymentChannel } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import { sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type OrderRow, type StatusSource, shopCustomers } from "../../db/schema/index.js";
import { SHIP_DEADLINE_MS } from "../protection/rules.js";
import { inTrial } from "../protection/trial.js";
import { queueServerEvents } from "../server-events/service.js";
import { MESSAGES_COD } from "../shipping/cod.js";
import { hasCurrentConsent } from "../shop-consents/service.js";
import { stockRepository } from "../stock/repository.js";
import { baseQty, convertReservation, MESSAGES_STOCK, reserve } from "../stock/service.js";
import { reclaimRedemption } from "../vouchers/service.js";
import { type LedgerInput, paymentEntries, postLedger } from "./ledger.js";
import { moneyReceived } from "./paid.js";
import { ordersRepository as repo } from "./repository.js";
import { transitionOrder } from "./service.js";
import { channelKind } from "./state-machine.js";

export const MESSAGES_CONFIRM = {
  stockGone: "Stok habis: kembalikan dana",
  tooLate: "Pesanan sudah kedaluwarsa lebih dari 7 hari",
} as const;

export const LATE_CONFIRM_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Turns the order's stock into a sale. Lines whose reservation is no longer held (expired
 * and released, possibly by another checkout) are reserved again first; short stock → 409
 * with `gone`: a paid order says to refund, a COD order has nothing to refund.
 */
export async function sellStock(
  tx: Db,
  order: OrderRow,
  actor: string,
  now: Date,
  gone: string = MESSAGES_CONFIRM.stockGone
) {
  const held = new Set((await stockRepository.heldForOrder(tx, order.id)).map((r) => r.variantId));
  const missing = (await repo.linesOf(tx, [order.id]))
    .filter((l) => !held.has(l.variantId))
    .map((l) => ({ variantId: l.variantId, qty: baseQty(l) }));
  if (missing.length > 0) {
    try {
      await reserve(tx, {
        shopId: order.shopId,
        orderId: order.id,
        lines: missing,
        channelId: order.channelId,
        expiresAt: new Date(now.getTime() + 60_000),
        actor,
      });
    } catch (err) {
      if (err instanceof AppError && err.message === MESSAGES_STOCK.short) {
        throw new AppError(409, gone);
      }
      throw err;
    }
  }
  await convertReservation(tx, order.id, actor);
}

/**
 * The one payment path, for the seller's manual confirm and for gateway webhooks.
 * Idempotent: an order already sold is returned unchanged, with no second sale or ledger.
 * A late payment (order expired ≤ 7 days ago) is accepted only if the stock is still there.
 */
export async function confirmPaid(
  tx: Db,
  orderId: string,
  p: {
    source: StatusSource;
    actor: string;
    now: Date;
    gatewayFee?: number;
    externalRef?: string;
    channel?: PaymentChannel;
  }
): Promise<OrderRow> {
  const order = await repo.lock(tx, orderId);
  if (!order) throw new AppError(404, "Pesanan tidak ditemukan");
  // A COD order is paid in cash at the door; only its delivery posts the income.
  if (order.paymentMethod === "cod") throw new AppError(422, MESSAGES_COD.notPaid);
  if (moneyReceived(order)) return order;
  if (
    order.status === "expired" &&
    p.now.getTime() - (order.paymentExpiresAt?.getTime() ?? 0) > LATE_CONFIRM_MS
  ) {
    throw new AppError(422, MESSAGES_CONFIRM.tooLate);
  }
  if (order.status === "pending_payment" || order.status === "expired") {
    await sellStock(tx, order, p.actor, p.now);
  }
  if (order.status === "expired") await reclaimRedemption(tx, order);
  // A direct order must ship within 72 hours of payment; only a trial shop's order is protected.
  // An external channel's marketplace sets its own rules, so it keeps no deadline.
  const channel = await repo.channel(tx, order.channelId);
  const direct = channelKind(channel?.type ?? "own_store") === "direct";
  const shop = direct ? await repo.shop(tx, order.shopId) : null;
  // Protected only while the shop is in trial AND its refund consent stands at payment time.
  const protectedNow = shop ? inTrial(shop) && (await hasCurrentConsent(tx, order.shopId)) : false;
  const paid = await transitionOrder(tx, {
    order,
    to: "paid",
    source: p.source,
    actor: p.actor,
    patch: {
      paymentChannel: p.channel ?? null,
      paidAt: p.now,
      shipDeadlineAt:
        direct && (protectedNow || !(shop && inTrial(shop)))
          ? new Date(p.now.getTime() + SHIP_DEADLINE_MS)
          : null,
      buyerProtected: protectedNow,
    },
  });
  const fee: LedgerInput[] = p.gatewayFee
    ? [
        {
          shopId: paid.shopId,
          orderId: paid.id,
          channelId: paid.channelId,
          type: "gateway_fee",
          amount: -p.gatewayFee,
          externalRef: p.externalRef,
          occurredAt: p.now,
        },
      ]
    : [];
  await recordIncome(tx, paid, p.now, fee);
  await queueServerEvents(tx, paid);
  return paid;
}

/**
 * The order's income: sale, discount, shipping and mall fee entries plus `extra`, and the
 * customer's order count and spend. Used by confirmPaid and by COD delivery; the caller's
 * status change is what keeps it from running twice.
 */
export async function recordIncome(
  tx: Db,
  paid: OrderRow,
  now: Date,
  extra: LedgerInput[] = []
): Promise<void> {
  await postLedger(tx, [...paymentEntries(paid, now), ...extra]);
  if (paid.buyerId) {
    await tx
      .insert(shopCustomers)
      .values({
        shopId: paid.shopId,
        buyerId: paid.buyerId,
        firstOrderAt: now,
        lastOrderAt: now,
        orderCount: 1,
        totalSpent: paid.total,
      })
      .onConflictDoUpdate({
        target: [shopCustomers.shopId, shopCustomers.buyerId],
        set: {
          lastOrderAt: now,
          orderCount: sql`${shopCustomers.orderCount} + 1`,
          totalSpent: sql`${shopCustomers.totalSpent} + ${paid.total}`,
        },
      });
  }
}
