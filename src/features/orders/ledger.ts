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

/** What a paid direct order posts (Task 13): sale, discount, shipping, platform fee. */
export function paymentEntries(
  order: Pick<
    OrderRow,
    | "id"
    | "shopId"
    | "channelId"
    | "number"
    | "subtotal"
    | "discountAmount"
    | "shippingCost"
    | "total"
  >,
  platformFeeBps: number,
  occurredAt?: Date
): LedgerInput[] {
  const base = {
    shopId: order.shopId,
    orderId: order.id,
    channelId: order.channelId,
    externalRef: order.number,
    occurredAt,
  };
  const fee = Math.floor((order.total * platformFeeBps) / 10_000);
  const entries: LedgerInput[] = [{ ...base, type: "sale", amount: order.subtotal }];
  if (order.discountAmount > 0)
    entries.push({ ...base, type: "discount", amount: -order.discountAmount });
  if (order.shippingCost > 0)
    entries.push({ ...base, type: "shipping_fee", amount: order.shippingCost });
  if (fee > 0) entries.push({ ...base, type: "platform_fee", amount: -fee });
  return entries;
}
