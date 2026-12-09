import type { VoucherRow } from "../../db/schema/index.js";

export type DiscountResult =
  | { ok: true; amount: number }
  | { ok: false; reason: "inactive" | "not_started" | "ended" | "min_spend" | "quota" };

/** Pure: what a voucher takes off `subtotal` at `now`. Never more than the subtotal. */
export function calcDiscount(v: VoucherRow, subtotal: number, now: Date): DiscountResult {
  if (!v.active) return { ok: false, reason: "inactive" };
  if (now < v.startsAt) return { ok: false, reason: "not_started" };
  if (now >= v.endsAt) return { ok: false, reason: "ended" };
  if (subtotal < v.minSpend) return { ok: false, reason: "min_spend" };
  if (v.quota !== null && v.usedCount >= v.quota) return { ok: false, reason: "quota" };
  const raw =
    v.kind === "percent" ? Math.floor((subtotal * v.value) / 100) : Math.min(v.value, subtotal);
  const amount = v.maxDiscount === null ? raw : Math.min(raw, v.maxDiscount);
  return { ok: true, amount: Math.min(amount, subtotal) };
}
