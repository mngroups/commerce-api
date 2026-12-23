import type { Db } from "../../db/client.js";
import type { OrderRow, ShopRow } from "../../db/schema/index.js";
import { enqueue } from "../../jobs/outbox.js";
import { formatLocal } from "../../lib/local-time.js";
import { mailPayload } from "../mail/content.js";
import { formatRupiah } from "../vouchers/service.js";

/** Once, 24 hours before the ship deadline. */
export function shipReminderMail(
  order: OrderRow,
  shop: Pick<ShopRow, "timezone">,
  to: string
): ReturnType<typeof mailPayload> {
  const by = formatLocal(order.shipDeadlineAt ?? new Date(), shop.timezone);
  return mailPayload(to, `Pengingat: kirim pesanan ${order.number} sebelum ${by}`, {
    title: "Pesanan belum dikirim",
    intro: `Kirim pesanan ini sebelum ${by}. Lewat dari itu pesanan dibatalkan otomatis dan dana dikembalikan ke pembeli.`,
    rows: [
      { label: "Pesanan", value: order.number },
      { label: "Total", value: formatRupiah(order.total) },
    ],
  });
}

/** The sweep cancelled a protected order the seller did not ship in time. */
export async function mailAutoCancelled(
  tx: Db,
  order: OrderRow,
  shop: Pick<ShopRow, "billingEmail">
): Promise<void> {
  if (!shop.billingEmail) return;
  await enqueue(tx, {
    shopId: order.shopId,
    topic: "notification.send",
    payload: mailPayload(shop.billingEmail, `Pesanan ${order.number} dibatalkan otomatis`, {
      title: "Pesanan dibatalkan otomatis",
      intro:
        "Pesanan ini tidak dikirim sebelum batas waktu, jadi dibatalkan dan dananya dikembalikan ke pembeli.",
      rows: [
        { label: "Pesanan", value: order.number },
        { label: "Total", value: formatRupiah(order.total) },
      ],
    }),
  });
}
