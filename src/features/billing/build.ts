import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { periodRange, previousPeriod } from "../../lib/local-time.js";
import { plansRepository } from "../plans/repository.js";
import { statusEventsFor } from "../shops/status.js";
import { openShare } from "./open-share.js";
import { billingRepository as repo, type SystemLine } from "./repository.js";

export const MESSAGES_BILLING = {
  notFound: "Tagihan tidak ditemukan",
  notDraft: "Hanya draf yang bisa diubah",
  notPositive: "Total tagihan harus lebih dari nol",
  noGateway: "Pembayaran MN belum dikonfigurasi",
  badWebhook: "Webhook tidak valid",
  notAdjustment: "Hanya baris penyesuaian yang bisa dihapus",
  cannotVoid: "Tagihan ini tidak bisa dibatalkan",
  addonVoid: "Tagihan add-on dibatalkan dari halaman Add-ons toko",
  addonPayWindow: "Batas pembayaran add-on ini sudah lewat",
  notIssued: "Tagihan ini sudah lunas atau dibatalkan",
  linkFailed: "Link pembayaran belum bisa dibuat, coba lagi",
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

export type BuildResult = { created: number; updated: number; skipped: number };

/**
 * The 1st-of-month run, safe on any day and any number of times: each current
 * subscription's shop, unless it is still in setup, gets one draft for its previous period (in
 * its own zone).
 * - `mall_fee`: net platform fees posted in the period;
 * - `subscription`: only when the plan was active for the whole period, less the time an
 *   operator kept the shop closed (`openShare`);
 * - `setup`: only for a subscription from before setup had its own invoices, when it became
 *   active in the period and no `upfront` or other month's invoice bills it (a shop put back on
 *   trial becomes active a second time).
 * Both prices are the ones the shop agreed to, not the plan's of today.
 * A draft is recomputed (adjustments kept); anything issued or later is left alone.
 * A shop with nothing to bill and no invoice yet is skipped.
 */
export async function buildDrafts(
  db: Db,
  now: Date,
  log?: { warn(obj: object, msg: string): void }
): Promise<BuildResult> {
  const result: BuildResult = { created: 0, updated: 0, skipped: 0 };
  // system: the billing job reads every shop's current subscription.
  const work = await withSystem(db, (tx) => repo.billable(tx));
  for (const { sub, plan, shop } of work) {
    const period = previousPeriod(now, shop.timezone);
    const range = periodRange(period, shop.timezone);
    if (shop.createdAt >= range.end) {
      result.skipped += 1;
      continue;
    }
    try {
      // system: one transaction per shop; every query names this shop.
      const outcome = await withSystem(db, async (tx) => {
        const lines: SystemLine[] = [];
        const mallFee = await repo.mallFeeNet(tx, shop.id, range);
        if (mallFee !== 0) {
          lines.push({
            kind: "mall_fee",
            description: `Potongan mall ${period}`,
            amount: mallFee,
            quantity: 1,
          });
        }
        const activated = sub.activatedAt;
        if (sub.status !== "trial" && activated && activated < range.start) {
          const share = openShare(await statusEventsFor(tx, shop.id, range), range);
          const amount = Math.round(sub.agreedMonthlyPrice * share);
          const days = (range.end.getTime() - range.start.getTime()) / DAY_MS;
          const prorated = share < 1 ? ` (${Math.round(share * days)} hari)` : "";
          if (amount !== 0) {
            lines.push({
              kind: "subscription",
              description: `Langganan ${plan.name} ${period}${prorated}`,
              amount,
              quantity: 1,
            });
          }
        }
        const activatedNow = activated && activated >= range.start && activated < range.end;
        if (activatedNow && !sub.setupBilledUpfront && sub.agreedSetupPrice !== 0) {
          // The lock createSetupDrafts takes: setup is never on both invoices.
          await plansRepository.lockShop(tx, shop.id);
          // A draft counts too: it can still be issued. This period's own is being recomputed.
          const billed = (await repo.setupInvoices(tx, shop.id)).some(
            (i) => i.status !== "void" && (i.kind === "upfront" || i.period !== period)
          );
          if (!billed) {
            lines.push({
              kind: "setup",
              description: `Biaya setup ${plan.name}`,
              amount: sub.agreedSetupPrice,
              quantity: 1,
            });
          }
        }
        const existing = await repo.byShopPeriod(tx, shop.id, period);
        if (existing && existing.status !== "draft") return "skipped" as const;
        if (!existing && lines.reduce((s, l) => s + l.amount * l.quantity, 0) === 0) {
          return "skipped" as const;
        }
        const invoice =
          existing ??
          (await repo.insertInvoice(tx, {
            shopId: shop.id,
            period,
            number: await repo.nextNumber(tx, period),
            total: 0,
          }));
        await repo.replaceSystemLines(tx, invoice.id, shop.id, lines);
        await repo.updateInvoice(tx, invoice.id, { total: await repo.totalOf(tx, invoice.id) });
        return existing ? ("updated" as const) : ("created" as const);
      });
      result[outcome] += 1;
    } catch (err) {
      log?.warn({ err, shopId: shop.id, period }, "billing draft failed");
      result.skipped += 1;
    }
  }
  return result;
}
