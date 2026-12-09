import type { VoucherRow } from "../../../db/schema/index.js";
import { calcDiscount } from "../calc.js";

const now = new Date("2026-12-10T00:00:00Z");
const base: VoucherRow = {
  id: "v",
  shopId: "s",
  code: "HEMAT",
  kind: "percent",
  value: 10,
  maxDiscount: null,
  minSpend: 0,
  quota: null,
  perBuyerLimit: 1,
  usedCount: 0,
  startsAt: new Date("2026-12-01T00:00:00Z"),
  endsAt: new Date("2026-12-31T00:00:00Z"),
  active: true,
  createdAt: now,
};

describe("calcDiscount", () => {
  it.each([
    ["10% of 150000", {}, 150000, 15000],
    ["10% capped at 10000", { maxDiscount: 10000 }, 150000, 10000],
    ["fixed 20000 on 15000", { kind: "fixed" as const, value: 20000 }, 15000, 15000],
    ["fixed 20000 on 50000", { kind: "fixed" as const, value: 20000 }, 50000, 20000],
    ["floors rupiah", { value: 15 }, 9999, 1499],
  ])("%s", (_, patch, subtotal, amount) => {
    expect(calcDiscount({ ...base, ...patch }, subtotal, now)).toEqual({ ok: true, amount });
  });

  it.each([
    ["inactive", { active: false }, 100000],
    ["not_started", { startsAt: new Date("2026-12-11T00:00:00Z") }, 100000],
    ["ended", { endsAt: now }, 100000],
    ["min_spend", { minSpend: 200000 }, 100000],
    ["quota", { quota: 5, usedCount: 5 }, 100000],
  ])("%s", (reason, patch, subtotal) => {
    expect(calcDiscount({ ...base, ...patch }, subtotal, now)).toEqual({ ok: false, reason });
  });
});
