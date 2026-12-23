import type { PaymentChannel } from "@mono/commerce";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Ship within 72 calendar hours of `paid_at`. */
export const SHIP_DEADLINE_MS = 72 * HOUR_MS;
/** One extension while a booked courier is `booking`/`pending`. */
export const DEADLINE_EXTENSION_MS = 48 * HOUR_MS;
/** The seller is reminded this long before the deadline. */
export const SHIP_REMIND_BEFORE_MS = 24 * HOUR_MS;
/** Delivered Biteship shipments that graduate a shop. */
export const GRADUATE_DELIVERED = 20;
export const PROTECTION_WINDOW_MS = 30 * DAY_MS;
/** Missed deadlines within the window that freeze a shop. */
export const FREEZE_AFTER_MISSES = 2;

/** Channels a trial shop's buyers may pay with (the refundable ones). */
export const TRIAL_CHANNELS: Record<"midtrans" | "xendit", PaymentChannel[]> = {
  midtrans: ["card", "gopay", "shopeepay", "qris"],
  xendit: ["card", "ewallet", "shopeepay", "qris"],
};

export const MESSAGES_PROTECTION = {
  needsBiteship: "Toko ini belum bisa menerima pesanan",
  codOnly: "Toko ini hanya menerima bayar di tempat (COD)",
  shipByCourier:
    "Toko di masa awal mengirim lewat kurir Biteship. Pesan kurir dari halaman pesanan.",
  frozen: "Toko sedang tidak menerima pesanan",
} as const;

/**
 * Refund-consent versions that are no longer current. Empty until an owner decides that a new
 * text widens what Omza may do; older versions not listed here stay current.
 */
export const SUPERSEDED_REFUND_CONSENT_VERSIONS: readonly string[] = [];
