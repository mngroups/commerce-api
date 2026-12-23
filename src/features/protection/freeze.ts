import type { FreezeReason } from "@mono/commerce";
import type { Db } from "../../db/client.js";
import { enqueue } from "../../jobs/outbox.js";
import { mailPayload } from "../mail/content.js";
import { markFrozen, markUnfrozen, recordEvent } from "./repository.js";

/** What the seller reads for each reason, and what to do about it. */
export const FREEZE_REASON_TEXT: Record<FreezeReason, string> = {
  missed_deadlines:
    "Beberapa pesanan tidak dikirim sebelum batas waktu pengiriman, sehingga toko berhenti menerima pesanan baru.",
  refund_failed:
    "Pengembalian dana ke pembeli gagal diproses, sehingga toko berhenti menerima pesanan baru.",
  operator: "Tim Omza membekukan toko ini untuk sementara agar bisa kami periksa.",
};

/**
 * Stops the shop taking new orders. False when it is already frozen: nothing is written
 * and nobody is mailed twice. Buyers keep their order pages.
 */
export async function freezeShop(
  tx: Db,
  p: { shopId: string; reason: FreezeReason; actor: string; note?: string; now: Date }
): Promise<boolean> {
  const shop = await markFrozen(tx, p.shopId, p.reason, p.now);
  if (!shop) return false;
  await recordEvent(tx, {
    shopId: p.shopId,
    action: "freeze",
    reason: p.reason,
    note: p.note,
    actor: p.actor,
  });
  await enqueue(tx, {
    shopId: p.shopId,
    topic: "storefront.changed",
    payload: { tags: ["config"] },
  });
  if (shop.billingEmail) {
    await enqueue(tx, {
      shopId: p.shopId,
      topic: "notification.send",
      payload: mailPayload(shop.billingEmail, `Toko dibekukan — ${shop.name}`, {
        title: "Toko dibekukan sementara",
        intro: FREEZE_REASON_TEXT[p.reason],
        note: "Pesanan yang sudah masuk tetap berjalan. Untuk membukanya kembali, hubungi dukungan Omza dan sebutkan nama tokomu.",
        from: "omza",
      }),
    });
  }
  await enqueue(tx, {
    shopId: p.shopId,
    topic: "operator.alert",
    payload: { shop_id: p.shopId, kind: "frozen", reason: p.reason },
  });
  return true;
}

/** Opens the shop again. It does not graduate the shop. False when it was not frozen. */
export async function unfreezeShop(
  tx: Db,
  p: { shopId: string; actor: string; note: string }
): Promise<boolean> {
  if (!(await markUnfrozen(tx, p.shopId))) return false;
  await recordEvent(tx, { shopId: p.shopId, action: "unfreeze", note: p.note, actor: p.actor });
  await enqueue(tx, {
    shopId: p.shopId,
    topic: "storefront.changed",
    payload: { tags: ["config"] },
  });
  return true;
}
