import type { OrderStatus } from "@mono/commerce";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { OrderRow, ProductStatus } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { CSV_BOM, csvRow } from "../../lib/csv.js";
import { localDateTime, type ShopTimezone, TZ_LABEL } from "../../lib/local-time.js";
import { normalizePhone } from "../../lib/phone.js";
import { shopTimezone } from "../shops/timezone.js";
import { mediaUrlOf } from "../store-catalog/service.js";
import { shopExportRepository as repo } from "./repository.js";

/** Products or orders read per transaction. */
export const EXPORT_PAGE = 500;

export const PRODUCT_CSV_HEADER = [
  "Nama",
  "SKU",
  "Opsi",
  "Harga",
  "Berat (gram)",
  "Stok",
  "Status",
  "URL Foto",
];

/** The header names the shop's zone: the order dates are in it. */
export const orderCsvHeader = (tz: ShopTimezone) => [
  "Nomor Pesanan",
  `Tanggal (${TZ_LABEL[tz]})`,
  "Status",
  "Nama Pembeli",
  "Telepon",
  "Alamat",
  "SKU",
  "Produk",
  "Opsi",
  "Jumlah",
  "Harga Satuan",
  "Ongkir",
  "Diskon",
  "Total",
  "Kurir",
  "Nomor Resi",
];

// The words commerce-admin shows for the same statuses.
const PRODUCT_STATUS_LABEL: Record<ProductStatus, string> = {
  draft: "Draf",
  active: "Aktif",
  archived: "Diarsipkan",
};

const ORDER_STATUS_LABEL: Record<OrderStatus, string> = {
  pending_payment: "Menunggu pembayaran",
  paid: "Dibayar",
  processing: "Diproses",
  shipped: "Dikirim",
  completed: "Selesai",
  cancelled: "Dibatalkan",
  expired: "Kedaluwarsa",
  refunded: "Dikembalikan",
  awaiting_confirmation: "Perlu dikonfirmasi",
  returning: "Dikembalikan ke toko",
  returned: "Sudah kembali",
};

function groupBy<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

/** A marketplace order may have no buyer details or address at all. */
function buyerCells(order: OrderRow) {
  const { address, buyerSnapshot: buyer } = order;
  const phone = buyer.phone || address.phone;
  return [
    buyer.name || address.recipient || null,
    // `+62…`, never `08…`: a spreadsheet drops a leading 0 as if it were a number.
    phone ? (normalizePhone(phone) ?? phone) : null,
    [address.line1, address.district, address.city, address.province, address.postal_code]
      .filter(Boolean)
      .join(", "),
  ];
}

/**
 * The shop's own data as CSV, on every plan and also while the shop is closed. Each is read a
 * page at a time (one short transaction per page), so memory does not grow with the shop.
 */
export function createShopExportService(db: Db, opts: { mediaBaseUrl?: string } = {}) {
  const mediaUrl = mediaUrlOf(opts.mediaBaseUrl);
  const scoped = <T>(caller: ShopCaller, fn: (tx: Db) => Promise<T>) =>
    withShop(db, caller.shopId, fn);

  return {
    /** One row per variant. */
    async *products(caller: ShopCaller): AsyncGenerator<string> {
      // The header goes out with the first page read: a failing database answers an error,
      // not a 200 with a cut file.
      let header = `${CSV_BOM}${csvRow(PRODUCT_CSV_HEADER)}`;
      for (let offset = 0; ; offset += EXPORT_PAGE) {
        const page = await scoped(caller, async (tx) => {
          const rows = await repo.products(tx, { offset, limit: EXPORT_PAGE });
          const ids = rows.map((p) => p.id);
          if (ids.length === 0) return { rows, variants: [], media: [] };
          return {
            rows,
            variants: await repo.variantsOf(tx, ids),
            media: await repo.mediaOf(tx, ids),
          };
        });
        const variantsOf = groupBy(page.variants, (v) => v.productId);
        const mediaOf = groupBy(page.media, (m) => m.productId);
        const csv = page.rows
          .flatMap((p) => {
            // One cell: URLs hold no spaces, so a space separates them.
            const photos = (mediaOf.get(p.id) ?? []).map((m) => mediaUrl(m.s3Key)).join(" ");
            return (variantsOf.get(p.id) ?? []).map((v) =>
              csvRow([
                p.name,
                v.sku,
                Object.entries(v.options)
                  .map(([name, value]) => `${name}: ${value}`)
                  .join(" / "),
                v.price,
                v.weightGrams,
                // Empty, not 0: this variant's stock is not tracked.
                v.trackStock ? v.onHand : null,
                PRODUCT_STATUS_LABEL[p.status],
                photos,
              ])
            );
          })
          .join("");
        if (header) yield header;
        header = "";
        if (csv) yield csv;
        if (page.rows.length < EXPORT_PAGE) return;
      }
    },

    /** One row per order line; the order's amounts repeat on each of its lines. */
    async *orders(caller: ShopCaller): AsyncGenerator<string> {
      const tz = await scoped(caller, (tx) => shopTimezone(tx, caller.shopId));
      // Sent with the first page read, as for products.
      let header = `${CSV_BOM}${csvRow(orderCsvHeader(tz))}`;
      for (let offset = 0; ; offset += EXPORT_PAGE) {
        const page = await scoped(caller, async (tx) => {
          const rows = await repo.orders(tx, { offset, limit: EXPORT_PAGE });
          const ids = rows.map((o) => o.id);
          return { rows, lines: ids.length ? await repo.linesOf(tx, ids) : [] };
        });
        const linesOf = groupBy(page.lines, (l) => l.orderId);
        const csv = page.rows
          .flatMap((o) => {
            const head = [
              o.number,
              localDateTime(o.createdAt, tz),
              ORDER_STATUS_LABEL[o.status],
              ...buyerCells(o),
            ];
            const tail = [
              o.shippingCost,
              o.discountAmount,
              o.total,
              [o.courier, o.service].filter(Boolean).join(" "),
              o.trackingNumber,
            ];
            return (linesOf.get(o.id) ?? []).map((l) =>
              csvRow([...head, l.sku, l.productName, l.variantLabel, l.qty, l.unitPrice, ...tail])
            );
          })
          .join("");
        if (header) yield header;
        header = "";
        if (csv) yield csv;
        if (page.rows.length < EXPORT_PAGE) return;
      }
    },
  };
}

export type ShopExportService = ReturnType<typeof createShopExportService>;
