import type { Db } from "../../db/client.js";
import type { PlatformInvoiceRow } from "../../db/schema/index.js";
import { enqueue } from "../../jobs/outbox.js";
import { mailPayload } from "../mail/content.js";
import { formatRupiah } from "../vouchers/service.js";
import { addonsRepository as repo } from "./repository.js";

async function shopOf(tx: Db, shopId: string) {
  const shop = await repo.shop(tx, shopId);
  return { name: shop?.name ?? "", billingEmail: shop?.billingEmail ?? null };
}

/**
 * Inside the paid-event transaction: the add-on purchase behind a just-paid invoice moves to
 * the team's queue; the team (each `notify` address) and the seller get an email.
 */
export async function onAddonInvoicePaid(
  tx: Db,
  inv: PlatformInvoiceRow,
  now: Date,
  notify: readonly string[]
): Promise<void> {
  const purchase = await repo.purchaseByInvoice(tx, inv.id, { lock: true });
  if (purchase?.status !== "awaiting_payment") return;
  await repo.updatePurchase(tx, purchase.id, { status: "queued", paidAt: now });
  const shop = await shopOf(tx, inv.shopId);
  for (const to of notify) {
    await enqueue(tx, {
      shopId: inv.shopId,
      topic: "notification.send",
      payload: mailPayload(to, `Add-on dibayar: ${purchase.addonName} — ${shop.name}`, {
        from: "omza",
        title: "Add-on dibayar",
        intro: `${shop.name} membayar ${purchase.addonName}. Pesanan masuk antrean Add-ons toko.`,
        rows: [
          { label: "Toko", value: shop.name },
          { label: "Add-on", value: purchase.addonName },
          { label: "Nomor tagihan", value: inv.number },
          { label: "Total", value: formatRupiah(inv.total) },
        ],
      }),
    });
  }
  if (shop.billingEmail) {
    await enqueue(tx, {
      shopId: inv.shopId,
      topic: "notification.send",
      payload: mailPayload(shop.billingEmail, `Pembayaran diterima: ${purchase.addonName}`, {
        from: "omza",
        title: "Pembayaran diterima",
        intro: `Terima kasih. Tim kami akan menghubungi Anda lewat WhatsApp untuk memulai ${purchase.addonName}.`,
        rows: [
          { label: "Nomor tagihan", value: inv.number },
          { label: "Total", value: formatRupiah(inv.total) },
        ],
      }),
    });
  }
}

/** A payment on a void add-on or setup invoice: it stays void; the team refunds it. */
export async function onLatePayment(
  tx: Db,
  inv: PlatformInvoiceRow,
  amount: number,
  notify: readonly string[]
): Promise<void> {
  if (notify.length === 0) return;
  const [subject, bill] =
    inv.kind === "upfront" ? ["tagihan setup", "tagihan setup"] : ["add-on", "tagihan add-on"];
  const shop = await shopOf(tx, inv.shopId);
  for (const to of notify) {
    await enqueue(tx, {
      shopId: inv.shopId,
      topic: "notification.send",
      payload: mailPayload(
        to,
        `Pembayaran masuk untuk ${subject} yang sudah dibatalkan — perlu refund`,
        {
          from: "omza",
          title: "Perlu refund",
          intro: `${shop.name} membayar ${bill} yang sudah dibatalkan. Kembalikan dananya lewat Midtrans.`,
          rows: [
            { label: "Toko", value: shop.name },
            { label: "Nomor tagihan", value: inv.number },
            { label: "Dibayar", value: formatRupiah(amount) },
          ],
        }
      ),
    });
  }
}
