import { AppError } from "@mono/server-kit";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type OrderRow, type StatusSource, shopCustomers, shops } from "../../db/schema/index.js";
import { stockRepository } from "../stock/repository.js";
import { convertReservation, MESSAGES_STOCK, reserve } from "../stock/service.js";
import { reclaimRedemption } from "../vouchers/service.js";
import { paymentEntries, postLedger } from "./ledger.js";
import { ordersRepository as repo } from "./repository.js";
import { SOLD_STATUSES, transitionOrder } from "./service.js";

export const MESSAGES_CONFIRM = {
  stockGone: "Stok habis: kembalikan dana",
  tooLate: "Pesanan sudah kedaluwarsa lebih dari 7 hari",
} as const;

export const LATE_CONFIRM_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Turns the order's stock into a sale. Lines whose reservation is no longer held (expired
 * and released, possibly by another checkout) are reserved again first; short stock → 409.
 */
async function sellStock(tx: Db, order: OrderRow, actor: string, now: Date) {
  const held = new Set((await stockRepository.heldForOrder(tx, order.id)).map((r) => r.variantId));
  const missing = (await repo.linesOf(tx, [order.id]))
    .filter((l) => !held.has(l.variantId))
    .map((l) => ({ variantId: l.variantId, qty: l.qty }));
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
        throw new AppError(409, MESSAGES_CONFIRM.stockGone);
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
  p: { source: StatusSource; actor: string; now: Date; gatewayFee?: number; externalRef?: string }
): Promise<OrderRow> {
  const order = await repo.lock(tx, orderId);
  if (!order) throw new AppError(404, "Pesanan tidak ditemukan");
  if (SOLD_STATUSES.includes(order.status)) return order;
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
  const paid = await transitionOrder(tx, { order, to: "paid", source: p.source, actor: p.actor });
  const [shop] = await tx
    .select({ bps: shops.platformFeeBps })
    .from(shops)
    .where(eq(shops.id, paid.shopId));
  const entries = paymentEntries(paid, shop?.bps ?? 0, p.now);
  if (p.gatewayFee) {
    entries.push({
      shopId: paid.shopId,
      orderId: paid.id,
      channelId: paid.channelId,
      type: "gateway_fee",
      amount: -p.gatewayFee,
      externalRef: p.externalRef,
      occurredAt: p.now,
    });
  }
  await postLedger(tx, entries);
  if (paid.buyerId) {
    await tx
      .insert(shopCustomers)
      .values({
        shopId: paid.shopId,
        buyerId: paid.buyerId,
        firstOrderAt: p.now,
        lastOrderAt: p.now,
        orderCount: 1,
        totalSpent: paid.total,
      })
      .onConflictDoUpdate({
        target: [shopCustomers.shopId, shopCustomers.buyerId],
        set: {
          lastOrderAt: p.now,
          orderCount: sql`${shopCustomers.orderCount} + 1`,
          totalSpent: sql`${shopCustomers.totalSpent} + ${paid.total}`,
        },
      });
  }
  return paid;
}
