import type { PaymentChannel } from "@mono/commerce";

const MIDTRANS: Record<string, PaymentChannel> = {
  credit_card: "card",
  gopay: "gopay",
  shopeepay: "shopeepay",
  qris: "qris",
  bank_transfer: "va",
  echannel: "va",
  permata: "va",
};

/**
 * The channel of a Midtrans notification, by `payment_type` alone. `issuer`/`acquirer` are
 * accepted but unused: a sandbox probe must confirm them before anything branches on them.
 */
export function midtransChannel(n: {
  payment_type?: unknown;
  issuer?: unknown;
  acquirer?: unknown;
}): PaymentChannel {
  return typeof n.payment_type === "string" ? (MIDTRANS[n.payment_type] ?? "other") : "other";
}

/**
 * The channel of a Xendit invoice. The `payment_method`/`payment_channel` names on the
 * Invoice callback are unconfirmed: a sandbox probe must confirm them.
 */
export function xenditChannel(inv: {
  payment_method?: unknown;
  payment_channel?: unknown;
}): PaymentChannel {
  const method = typeof inv.payment_method === "string" ? inv.payment_method.toUpperCase() : "";
  const channel = typeof inv.payment_channel === "string" ? inv.payment_channel.toUpperCase() : "";
  if (method === "CREDIT_CARD") return "card";
  if (method === "EWALLET") return channel === "SHOPEEPAY" ? "shopeepay" : "ewallet";
  if (method === "QR_CODE") return channel === "QRIS" ? "qris" : "other";
  if (method === "BANK_TRANSFER") return "va";
  return "other";
}
