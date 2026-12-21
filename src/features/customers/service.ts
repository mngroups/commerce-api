import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { withShop } from "../../db/with-shop.js";
import { localDateTime, type ShopTimezone, TZ_LABEL } from "../../lib/local-time.js";
import { normalizePhone } from "../../lib/phone.js";
import { assertCanExportCustomers } from "../plans/service.js";
import { shopTimezone } from "../shops/timezone.js";
import { type CustomerRow, customersRepository as repo } from "./repository.js";
import type { Customer, CustomerDetail, CustomerListQuery } from "./schema.js";

export const MESSAGES_CUSTOMERS = { notFound: "Pelanggan tidak ditemukan" } as const;

/** The header names the shop's zone: the times below are in it. */
export const csvHeader = (tz: ShopTimezone) => [
  "Nama",
  "Email",
  "Telepon",
  "Jumlah Pesanan",
  "Total Belanja",
  `Pesanan Terakhir (${TZ_LABEL[tz]})`,
  "Setuju Promosi",
];
const EXPORT_PAGE = 500;

function toCustomer({ customer: c, buyer: b, lastAddress }: CustomerRow): Customer {
  return {
    buyer_id: b.id,
    name: b.name ?? lastAddress?.recipient ?? null,
    email: b.email,
    phone: b.phoneE164 ?? b.phone ?? lastAddress?.phone ?? null,
    order_count: c.orderCount,
    total_spent: c.totalSpent,
    last_order_at: c.lastOrderAt.toISOString(),
    marketing_consent: c.marketingConsent,
  };
}

/** One CSV cell: formula-looking text is defused with `'`, then quoted when needed. */
export function csvCell(value: string | number | null): string {
  let s = value === null ? "" : String(value);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

const csvRow = (cells: (string | number | null)[]) => `${cells.map(csvCell).join(",")}\r\n`;

export function createCustomersService(db: Db, opts: { singleShopId?: string }) {
  const scoped = <T>(caller: ShopCaller, fn: (tx: Db) => Promise<T>) =>
    withShop(db, caller.shopId, fn);

  async function detail(tx: Db, buyerId: string): Promise<CustomerDetail> {
    const row = await repo.find(tx, buyerId);
    if (!row) throw new AppError(404, MESSAGES_CUSTOMERS.notFound);
    const orders = await repo.ordersOf(tx, buyerId);
    return {
      ...toCustomer(row),
      first_order_at: row.customer.firstOrderAt.toISOString(),
      note: row.customer.note,
      orders: orders.map((o) => ({
        id: o.id,
        number: o.number,
        status: o.status,
        total: o.total,
        created_at: o.createdAt.toISOString(),
      })),
    };
  }

  return {
    list(caller: ShopCaller, q: CustomerListQuery) {
      return scoped(caller, async (tx) => {
        const { rows, total } = await repo.list(tx, {
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
          search: q.search,
        });
        return { items: rows.map(toCustomer), total };
      });
    },

    get(caller: ShopCaller, buyerId: string): Promise<CustomerDetail> {
      return scoped(caller, (tx) => detail(tx, buyerId));
    },

    setNote(caller: ShopCaller, buyerId: string, note: string): Promise<CustomerDetail> {
      return scoped(caller, async (tx) => {
        await detail(tx, buyerId);
        await repo.setNote(tx, buyerId, note);
        return detail(tx, buyerId);
      });
    },

    /** The plan check for `exportCsv`, apart so a refusal comes before the stream starts. */
    assertCanExport(caller: ShopCaller): Promise<void> {
      return scoped(caller, (tx) =>
        assertCanExportCustomers(tx, caller.shopId, { singleShop: Boolean(opts.singleShopId) })
      );
    },

    /** The CSV, a page of 500 customers at a time (one short transaction per page). */
    async *exportCsv(caller: ShopCaller): AsyncGenerator<string> {
      const tz = await scoped(caller, (tx) => shopTimezone(tx, caller.shopId));
      yield `﻿${csvRow(csvHeader(tz))}`;
      for (let offset = 0; ; offset += EXPORT_PAGE) {
        const { rows } = await scoped(caller, (tx) =>
          repo.list(tx, { offset, limit: EXPORT_PAGE, order: "stable" })
        );
        if (rows.length > 0) {
          yield rows
            .map(toCustomer)
            .map((c) =>
              csvRow([
                c.name,
                c.email,
                // `+62…`, never `08…`: a spreadsheet drops a leading 0 as if it were a number.
                c.phone && (normalizePhone(c.phone) ?? c.phone),
                c.order_count,
                c.total_spent,
                localDateTime(new Date(c.last_order_at), tz),
                c.marketing_consent ? "Ya" : "Tidak",
              ])
            )
            .join("");
        }
        if (rows.length < EXPORT_PAGE) return;
      }
    },
  };
}

export type CustomersService = ReturnType<typeof createCustomersService>;
