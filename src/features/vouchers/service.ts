import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { VoucherRow } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { isUniqueViolation } from "../../lib/db-errors.js";
import { assertCanEditVouchers, assertCanUseVouchers } from "../plans/service.js";
import { calcDiscount, type DiscountResult } from "./calc.js";
import { vouchersRepository as repo } from "./repository.js";
import type { Voucher, VoucherCheck, VoucherInput, VoucherPatch } from "./schema.js";

export const MESSAGES_VOUCHERS = {
  codeTaken: "Kode voucher sudah dipakai",
  notFound: "Voucher tidak ditemukan",
  invalid: "Voucher tidak berlaku",
  valid: "Voucher berlaku",
  notStarted: "Voucher belum berlaku",
  ended: "Voucher sudah berakhir",
  quota: "Kuota voucher sudah habis",
  usedByBuyer: "Voucher ini sudah kamu pakai",
  dates: "Tanggal berakhir harus setelah tanggal mulai",
  percent: "Persentase diskon maksimal 100",
} as const;

/** Why a voucher cannot be used, in the buyer's words; unknown and inactive codes stay vague. */
export function refusalOf(v: VoucherRow | null | undefined, result: DiscountResult | null): string {
  if (!v || !result || result.ok) return MESSAGES_VOUCHERS.invalid;
  switch (result.reason) {
    case "min_spend":
      return `Minimal belanja ${formatRupiah(v.minSpend)}`;
    case "quota":
      return MESSAGES_VOUCHERS.quota;
    case "ended":
      return MESSAGES_VOUCHERS.ended;
    case "not_started":
      return MESSAGES_VOUCHERS.notStarted;
    default:
      return MESSAGES_VOUCHERS.invalid;
  }
}

/** A checkout's refused voucher: `field` lets the storefront drop the discount it showed. */
export const voucherRefused = (message: string) =>
  new AppError(422, message, { data: { field: "voucher" } });

export function toVoucher(v: VoucherRow): Voucher {
  return {
    id: v.id,
    code: v.code,
    kind: v.kind,
    value: v.value,
    max_discount: v.maxDiscount,
    min_spend: v.minSpend,
    quota: v.quota,
    per_buyer_limit: v.perBuyerLimit,
    used_count: v.usedCount,
    starts_at: v.startsAt.toISOString(),
    ends_at: v.endsAt.toISOString(),
    active: v.active,
  };
}

export const formatRupiah = (n: number) => `Rp${n.toLocaleString("id-ID")}`;

type Values = Parameters<typeof repo.update>[2];

function toValues(input: VoucherPatch): Values {
  const out: Values = {};
  if (input.kind !== undefined) out.kind = input.kind;
  if (input.value !== undefined) out.value = input.value;
  if (input.max_discount !== undefined) out.maxDiscount = input.max_discount;
  if (input.min_spend !== undefined) out.minSpend = input.min_spend;
  if (input.quota !== undefined) out.quota = input.quota;
  if (input.per_buyer_limit !== undefined) out.perBuyerLimit = input.per_buyer_limit;
  if (input.starts_at !== undefined) out.startsAt = new Date(input.starts_at);
  if (input.ends_at !== undefined) out.endsAt = new Date(input.ends_at);
  if (input.active !== undefined) out.active = input.active;
  return out;
}

/** Rules that span fields, checked on the merged result of create or patch. */
function assertShape(v: { kind: string; value: number; startsAt: Date; endsAt: Date }) {
  if (v.endsAt <= v.startsAt) throw new AppError(422, MESSAGES_VOUCHERS.dates);
  if (v.kind === "percent" && v.value > 100) throw new AppError(422, MESSAGES_VOUCHERS.percent);
}

/**
 * Applies a voucher to an order inside the caller's withShop transaction (Task 12's
 * checkout). Locks the voucher row so quota and per-buyer limits hold under concurrency.
 */
export async function redeem(
  tx: Db,
  p: {
    shopId: string;
    code: string;
    orderId: string;
    buyerEmail: string;
    subtotal: number;
    now: Date;
  }
): Promise<{ voucherId: string; amount: number }> {
  const email = p.buyerEmail.trim().toLowerCase();
  const v = await repo.findByCode(tx, p.shopId, p.code.trim().toUpperCase(), { lock: true });
  const result = v ? calcDiscount(v, p.subtotal, p.now) : null;
  if (!v || !result?.ok) throw voucherRefused(refusalOf(v, result));
  if ((await repo.buyerUses(tx, v.id, email)) >= v.perBuyerLimit)
    throw voucherRefused(MESSAGES_VOUCHERS.usedByBuyer);
  await repo.redeem(tx, {
    shopId: p.shopId,
    voucherId: v.id,
    orderId: p.orderId,
    buyerEmail: email,
  });
  return { voucherId: v.id, amount: result.amount };
}

/**
 * An unpaid order that expires or is cancelled gives its voucher use back (quota and the
 * buyer's limit). Called after the stock is released, so locks go variants → voucher.
 */
export async function releaseRedemption(tx: Db, orderId: string): Promise<boolean> {
  const r = await repo.redemptionFor(tx, orderId);
  if (!r) return false;
  await repo.lockById(tx, r.voucherId);
  await repo.unredeem(tx, r.voucherId, orderId);
  return true;
}

/**
 * A late payment for an expired order takes the voucher use again when the quota still
 * allows; otherwise the discount the buyer already paid stands, unrecorded.
 */
export async function reclaimRedemption(
  tx: Db,
  order: {
    id: string;
    shopId: string;
    voucherCode: string | null;
    buyerSnapshot: { email?: string };
  }
): Promise<boolean> {
  if (!order.voucherCode || (await repo.redemptionFor(tx, order.id))) return false;
  const found = await repo.findByCode(tx, order.shopId, order.voucherCode, { lock: true });
  if (!found || (found.quota !== null && found.usedCount >= found.quota)) return false;
  await repo.redeem(tx, {
    shopId: order.shopId,
    voucherId: found.id,
    orderId: order.id,
    buyerEmail: (order.buyerSnapshot.email ?? "").toLowerCase(),
  });
  return true;
}

/** Ending a voucher early: the only change left on a plan without vouchers. */
const isEnding = (patch: VoucherPatch) =>
  patch.active === false &&
  Object.entries(patch).every(([key, value]) => key === "active" || value === undefined);

export function createVouchersService(db: Db, opts: { singleShopId?: string }) {
  const plan = { singleShop: Boolean(opts.singleShopId) };
  const scoped = <T>(caller: ShopCaller, fn: (tx: Db) => Promise<T>) =>
    withShop(db, caller.shopId, fn);

  async function found(tx: Db, id: string): Promise<VoucherRow> {
    const row = await repo.find(tx, id);
    if (!row) throw new AppError(404, MESSAGES_VOUCHERS.notFound);
    return row;
  }

  return {
    list(caller: ShopCaller, q: { page: number; page_size: number }) {
      return scoped(caller, async (tx) => {
        const { rows, total } = await repo.list(tx, {
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
        });
        return { items: rows.map(toVoucher), total };
      });
    },

    get(caller: ShopCaller, id: string): Promise<Voucher> {
      return scoped(caller, async (tx) => toVoucher(await found(tx, id)));
    },

    async create(caller: ShopCaller, input: VoucherInput): Promise<Voucher> {
      const values = { ...toValues(input), code: input.code } as Required<Values> & {
        code: string;
      };
      assertShape(values);
      try {
        return await scoped(caller, async (tx) => {
          await assertCanUseVouchers(tx, caller.shopId, plan);
          return toVoucher(await repo.insert(tx, caller.shopId, values));
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw new AppError(409, MESSAGES_VOUCHERS.codeTaken);
        throw err;
      }
    },

    update(caller: ShopCaller, id: string, patch: VoucherPatch): Promise<Voucher> {
      return scoped(caller, async (tx) => {
        const current = await found(tx, id);
        if (!isEnding(patch)) await assertCanEditVouchers(tx, caller.shopId, plan);
        const values = toValues(patch);
        assertShape({ ...current, ...values });
        return toVoucher(await repo.update(tx, id, values));
      });
    },

    /** Store API preview; the real check happens again in `redeem`. Never throws for a bad code. */
    check(p: { shop_id: string; code: string; subtotal: number }): Promise<VoucherCheck> {
      return withShop(db, p.shop_id, async (tx) => {
        const v = await repo.findByCode(tx, p.shop_id, p.code.trim().toUpperCase());
        const result = v ? calcDiscount(v, p.subtotal, new Date()) : null;
        if (result?.ok)
          return { valid: true, amount: result.amount, message: MESSAGES_VOUCHERS.valid };
        return { valid: false, amount: 0, message: refusalOf(v, result) };
      });
    },
  };
}

export type VouchersService = ReturnType<typeof createVouchersService>;
