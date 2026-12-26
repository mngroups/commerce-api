import { randomUUID } from "node:crypto";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { SetupState } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { periodOf } from "../../lib/local-time.js";
import { plansRepository as plans } from "../plans/repository.js";
import { billingRepository as repo } from "./repository.js";
import type { SetupInvoiceBody } from "./schema.js";

export const MESSAGES_SETUP = {
  noShop: "Toko tidak ditemukan",
  noSubscription: "Toko belum punya paket",
  noSplit: "Setup paket Mulai ditagih sekaligus, tidak bisa dibagi dua",
  tooSmall: "Biaya setup terlalu kecil untuk dibagi dua",
  /** A paid invoice cannot be voided, so only `unpaid` may ask for that. */
  exists: {
    unpaid: "Tagihan setup toko ini sudah ada. Batalkan dulu untuk membuat yang baru.",
    partial: "Sebagian setup toko ini sudah dibayar, jadi tagihannya tidak bisa dibuat ulang.",
    paid: "Setup toko ini sudah dibayar. Tagih tambahannya lewat penyesuaian di tagihan bulanan.",
  },
} as const;

/**
 * Whether the shop's setup is paid. Mode uji does not matter: a client's shop is in it while it is
 * being built. Call inside withSystem; every query names the shop.
 */
export async function setupState(tx: Db, shopId: string): Promise<SetupState> {
  const invoices = await repo.setupInvoices(tx, shopId);

  const upfront = invoices.filter((i) => i.kind === "upfront");
  const batchOf = (i: (typeof upfront)[number]) => i.upfrontBatch ?? i.id;
  const newest = upfront.find((i) => i.status !== "void");
  if (newest) {
    // A void half counts as not paid.
    const batch = upfront.filter((i) => batchOf(i) === batchOf(newest));
    const paid = batch.filter((i) => i.status === "paid").length;
    if (paid === batch.length) return "paid";
    return paid > 0 ? "partial" : "unpaid";
  }

  // Before setup had its own invoices it was a line on a monthly one.
  const monthly = invoices.find(
    (i) => i.kind === "monthly" && (i.status === "issued" || i.status === "paid")
  );
  if (monthly) return monthly.status === "paid" ? "paid" : "unpaid";

  const current = await plans.current(tx, shopId);
  return current?.sub.agreedSetupPrice === 0 ? "waived" : "none";
}

type SetupLine = { description: string; amount: number };

/** One draft's lines, or two halves; the odd rupiah of odd lines alternates between them. */
function draftsOf(lines: SetupLine[], split: boolean): SetupLine[][] {
  if (!split) return [lines];
  const halves: [SetupLine[], SetupLine[]] = [[], []];
  let odd = 0;
  for (const { description, amount } of lines) {
    const half = Math.floor(amount / 2);
    const extra = amount % 2 === 0 ? -1 : odd++ % 2;
    halves.forEach((draft, i) => {
      const part = half + (i === extra ? 1 : 0);
      if (part > 0) draft.push({ description: `${description} (${i + 1} dari 2)`, amount: part });
    });
  }
  return halves;
}

/**
 * Bills setup before the work: the agreed setup price and the extras, on one `upfront` draft
 * or split over two. Refused while an earlier setup invoice stands. A free setup without
 * extras creates nothing. Returns the drafts' ids; an operator issues them like any other.
 */
export function createSetupDrafts(
  db: Db,
  p: SetupInvoiceBody & { shopId: string; actor: string; now: Date }
): Promise<string[]> {
  // system: an operator bills any shop; every query names it.
  return withSystem(db, async (tx) => {
    // First, so a second request sees this one's drafts.
    const shop = await plans.lockShopRow(tx, p.shopId);
    if (!shop) throw new AppError(404, MESSAGES_SETUP.noShop);
    const current = await plans.current(tx, shop.id);
    if (!current) throw new AppError(404, MESSAGES_SETUP.noSubscription);
    if (p.split && current.plan.code === "mulai") throw new AppError(422, MESSAGES_SETUP.noSplit);
    // Before the state is read: a monthly draft with setup may be being issued right now.
    const monthlyDrafts = await repo.lockMonthlyDrafts(tx, shop.id);
    const state = await setupState(tx, shop.id);
    if (state !== "none" && state !== "waived") {
      throw new AppError(409, MESSAGES_SETUP.exists[state]);
    }

    const price = current.sub.agreedSetupPrice;
    const base = { description: `Biaya setup ${current.plan.name}`, amount: price };
    const lines = [...(price > 0 ? [base] : []), ...p.extras];
    if (lines.length === 0) return [];
    const drafts = draftsOf(lines, p.split);
    if (drafts.some((d) => d.length === 0)) throw new AppError(422, MESSAGES_SETUP.tooSmall);

    const period = periodOf(p.now, shop.timezone);
    const upfrontBatch = randomUUID();
    const ids: string[] = [];
    for (const draft of drafts) {
      const invoice = await repo.insertInvoice(tx, {
        shopId: shop.id,
        period,
        kind: "upfront",
        upfrontBatch,
        number: await repo.nextNumber(tx, period),
        total: draft.reduce((sum, l) => sum + l.amount, 0),
      });
      for (const [i, line] of draft.entries()) {
        await repo.insertLine(tx, {
          ...line,
          invoiceId: invoice.id,
          shopId: shop.id,
          kind: "setup",
          createdBy: p.actor,
          // Lines are read back in this order; the first one names the invoice.
          createdAt: new Date(p.now.getTime() + i),
        });
      }
      ids.push(invoice.id);
    }
    // A shop from before may have setup on a monthly draft: never bill it twice.
    await repo.dropSetupLines(tx, monthlyDrafts);
    return ids;
  });
}
