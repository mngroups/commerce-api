import type { Db } from "../../db/client.js";
import type { OrderRow } from "../../db/schema/index.js";
import { enqueue } from "../../jobs/outbox.js";
import { mailPayload } from "../mail/content.js";
import { formatRupiah } from "../vouchers/service.js";

/** The buyer's money went back through the seller's gateway. */
export async function mailRefunded(tx: Db, order: OrderRow): Promise<void> {
  const to = order.buyerSnapshot.email;
  if (!to) return;
  await enqueue(tx, {
    shopId: order.shopId,
    topic: "notification.send",
    payload: mailPayload(to, `Dana dikembalikan — ${order.number}`, {
      title: "Dana dikembalikan",
      intro: `Pesananmu ${order.number} dibatalkan dan uangmu sudah dikembalikan.`,
      rows: [
        { label: "Pesanan", value: order.number },
        { label: "Jumlah", value: formatRupiah(order.total) },
      ],
      note: "Dana kembali ke metode pembayaranmu; waktu masuknya tergantung bank atau e-wallet.",
    }),
  });
}

/** The refund failed or needs the shop's hands: the buyer is told Omza follows up. */
export async function mailShopMustRefund(tx: Db, order: OrderRow): Promise<void> {
  const to = order.buyerSnapshot.email;
  if (!to) return;
  await enqueue(tx, {
    shopId: order.shopId,
    topic: "notification.send",
    payload: mailPayload(to, `Pengembalian dana pesanan ${order.number}`, {
      title: "Pengembalian dana pesanan",
      intro: `Pesananmu ${order.number} dibatalkan. Toko wajib mengembalikan danamu. Omza sedang menindaklanjuti.`,
      rows: [
        { label: "Pesanan", value: order.number },
        { label: "Jumlah", value: formatRupiah(order.total) },
      ],
    }),
  });
}
