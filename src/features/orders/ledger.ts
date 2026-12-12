import type { LedgerType } from "@mono/commerce";
import type { Db } from "../../db/client.js";
import { ledgerEntries, type OrderRow } from "../../db/schema/index.js";

export type LedgerInput = {
  shopId: string;
  orderId?: string;
  checkoutId?: string;
  channelId?: string;
  type: LedgerType;
  /** Signed rupiah: income positive, costs negative. */
  amount: number;
  externalRef?: string;
  occurredAt?: Date;
};

/** Append-only: the ledger is never updated or deleted. */
export async function postLedger(tx: Db, entries: LedgerInput[]): Promise<void> {
  if (entries.length === 0) return;
  await tx.insert(ledgerEntries).values(entries);
}

type FeeOrder = Pick<OrderRow, "id" | "shopId" | "channelId" | "number" | "platformFeeBps">;

/**
 * What a paid direct order posts: sale, discount, shipping, and the platform fee at the rate
 * snapshotted on the order at checkout (0 for anything but a mall-type channel).
 */
export function paymentEntries(
  order: FeeOrder & Pick<OrderRow, "subtotal" | "discountAmount" | "shippingCost" | "total">,
  occurredAt?: Date
): LedgerInput[] {
  const base = {
    shopId: order.shopId,
    orderId: order.id,
    channelId: order.channelId,
    externalRef: order.number,
    occurredAt,
  };
  const fee = Math.floor((order.total * order.platformFeeBps) / 10_000);
  const entries: LedgerInput[] = [{ ...base, type: "sale", amount: order.subtotal }];
  if (order.discountAmount > 0)
    entries.push({ ...base, type: "discount", amount: -order.discountAmount });
  if (order.shippingCost > 0)
    entries.push({ ...base, type: "shipping_fee", amount: order.shippingCost });
  if (fee > 0) entries.push({ ...base, type: "platform_fee", amount: -fee });
  return entries;
}

/** Gives back the fee on a refunded amount at the order's snapshotted rate; null when 0. */
export function feeReversal(
  order: FeeOrder,
  refundedAmount: number,
  occurredAt?: Date
): LedgerInput | null {
  const amount = Math.floor((refundedAmount * order.platformFeeBps) / 10_000);
  if (amount <= 0) return null;
  return {
    shopId: order.shopId,
    orderId: order.id,
    channelId: order.channelId,
    type: "platform_fee",
    amount,
    externalRef: order.number,
    occurredAt,
  };
}
