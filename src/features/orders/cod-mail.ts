import type { OrderRow, ShopRow } from "../../db/schema/index.js";
import { mailPayload } from "../mail/content.js";
import { formatRupiah } from "../vouchers/service.js";

/**
 * A COD order just placed: the buyer learns what cash to keep ready, and the seller, when
 * the shop has a billing email, that the order waits for them for 24 hours.
 */
export function codMails(p: {
  order: OrderRow;
  shop: Pick<ShopRow, "name" | "billingEmail">;
}): ReturnType<typeof mailPayload>[] {
  const { order, shop } = p;
  const total = formatRupiah(order.total);
  // Checkout always stores the contact email it was given.
  const buyer = mailPayload(
    order.buyerSnapshot.email ?? "",
    `Pesanan COD diterima — ${order.number}`,
    {
      title: "Bayar di tempat",
      intro: `Terima kasih! ${shop.name} akan mengonfirmasi pesananmu. Siapkan uang tunai ${total} saat kurir datang.`,
      rows: [
        { label: "Pesanan", value: order.number },
        { label: "Total", value: total },
      ],
      note: "Pesanan batal otomatis kalau toko tidak mengonfirmasi dalam 24 jam.",
    }
  );
  if (!shop.billingEmail) return [buyer];
  const seller = mailPayload(shop.billingEmail, `Pesanan COD baru — ${order.number}`, {
    title: "Pesanan COD menunggu konfirmasi",
    intro: `Ada pesanan bayar di tempat senilai ${total}. Konfirmasi atau tolak dalam 24 jam, atau pesanan batal otomatis.`,
    rows: [
      { label: "Pesanan", value: order.number },
      { label: "Penerima", value: order.buyerSnapshot.name ?? "-" },
    ],
  });
  return [buyer, seller];
}

/** Once, 6 hours before an unconfirmed COD order lapses. */
export function codReminderMail(order: OrderRow, to: string): ReturnType<typeof mailPayload> {
  return mailPayload(to, `Pengingat: pesanan COD ${order.number} menunggu konfirmasi`, {
    title: "Pesanan COD belum dikonfirmasi",
    intro: `Pesanan ini batal otomatis dalam 6 jam kalau belum dikonfirmasi.`,
    rows: [
      { label: "Pesanan", value: order.number },
      { label: "Total", value: formatRupiah(order.total) },
    ],
  });
}
