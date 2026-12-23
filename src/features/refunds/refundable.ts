import type { PaymentChannel } from "@mono/commerce";
import type { Db } from "../../db/client.js";
import type { OrderRow } from "../../db/schema/index.js";
import { accountById } from "../payments/accounts.js";

/** Channels the API can refund, per gateway. Anything not listed goes to a manual refund. */
const REFUNDABLE: Partial<Record<OrderRow["paymentMethod"], ReadonlySet<PaymentChannel>>> = {
  // Midtrans qris: refund attempted; a refusal (it depends on the payer's issuer) falls to manual.
  midtrans: new Set<PaymentChannel>(["card", "gopay", "shopeepay", "qris"]),
  // Xendit channels count as refundable for trial eligibility, but no Xendit refund API is wired
  // yet (refunds go manual until a sandbox probe).
  xendit: new Set<PaymentChannel>(["card", "ewallet", "shopeepay", "qris"]),
};

/** Whether a paid order's gateway and channel can be refunded through the API. */
export function refundable(
  method: OrderRow["paymentMethod"],
  channel: PaymentChannel | null
): boolean {
  if (channel === null) return false;
  return REFUNDABLE[method]?.has(channel) ?? false;
}

/** Gateways whose refund API is wired; the others are refunded by hand. */
const API_REFUND = new Set<OrderRow["paymentMethod"]>(["midtrans"]);

/** Whether Omza itself can send this order's refund: the gateway, channel and an active account. */
export async function refundViaApi(tx: Db, order: OrderRow): Promise<boolean> {
  const account = order.paymentAccountId ? await accountById(tx, order.paymentAccountId) : null;
  return (
    refundable(order.paymentMethod, order.paymentChannel) &&
    API_REFUND.has(order.paymentMethod) &&
    account?.status === "active" &&
    account.credentialsEnc !== ""
  );
}
