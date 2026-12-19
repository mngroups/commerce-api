import { and, asc, count, desc, eq, ilike, like, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type BuyerRow,
  buyers,
  orders,
  type ShopCustomerRow,
  shopCustomers,
  shops,
} from "../../db/schema/index.js";
import { escapeLike } from "../../lib/like.js";
import { phoneSearch } from "../../lib/phone.js";

export type CustomerRow = {
  customer: ShopCustomerRow;
  buyer: BuyerRow;
  /** The address on the buyer's latest order with this shop: names guests who never logged in. */
  lastAddress: Record<string, string> | null;
};

const lastAddress = sql<Record<string, string> | null>`(
  select ${orders.address} from ${orders}
  where ${orders.buyerId} = ${shopCustomers.buyerId} and ${orders.shopId} = ${shopCustomers.shopId}
  order by ${orders.createdAt} desc limit 1)`;

/**
 * The phone the seller sees (`toCustomer` picks the same one), spelled `+62812…`: contact and
 * address phones are stored as typed. The rewrite mirrors `toInternational` in `lib/phone.ts`.
 */
const shownPhone = sql<string | null>`regexp_replace(regexp_replace(regexp_replace(regexp_replace(
  coalesce(${buyers.phoneE164}, ${buyers.phone}, ${lastAddress} ->> 'phone'),
  '[^0-9+]', '', 'g'), '^00', '+'), '^[+]?620?', '+62'), '^(0|(?=8))', '+62')`;

/** Queries only; callers pass a withShop transaction, so RLS keeps `shop_customers` to the shop. */
export const customersRepository = {
  async timezoneOf(tx: Db, shopId: string) {
    const [row] = await tx
      .select({ timezone: shops.timezone })
      .from(shops)
      .where(eq(shops.id, shopId));
    return row?.timezone ?? "Asia/Makassar";
  },

  async list(
    tx: Db,
    p: { offset: number; limit: number; search?: string; order?: "recent" | "stable" }
  ) {
    const conds: SQL[] = [];
    if (p.search) {
      const term = `%${escapeLike(p.search)}%`;
      const phone = phoneSearch(p.search);
      conds.push(
        or(
          ilike(buyers.name, term),
          ilike(buyers.email, term),
          ...(phone ? [like(shownPhone, `%${phone.digits}%`)] : []),
          ...(phone?.prefix ? [like(shownPhone, `${phone.prefix}%`)] : [])
        ) as SQL
      );
    }
    const where = conds.length ? and(...conds) : undefined;
    const orderBy =
      p.order === "stable"
        ? [asc(shopCustomers.buyerId)]
        : [desc(shopCustomers.lastOrderAt), asc(shopCustomers.buyerId)];
    const [rows, totals] = await Promise.all([
      tx
        .select({ customer: shopCustomers, buyer: buyers, lastAddress })
        .from(shopCustomers)
        .innerJoin(buyers, eq(buyers.id, shopCustomers.buyerId))
        .where(where)
        .orderBy(...orderBy)
        .limit(p.limit)
        .offset(p.offset),
      tx
        .select({ total: count() })
        .from(shopCustomers)
        .innerJoin(buyers, eq(buyers.id, shopCustomers.buyerId))
        .where(where),
    ]);
    return { rows: rows as CustomerRow[], total: (totals[0] as { total: number }).total };
  },

  async find(tx: Db, buyerId: string): Promise<CustomerRow | null> {
    const [row] = await tx
      .select({ customer: shopCustomers, buyer: buyers, lastAddress })
      .from(shopCustomers)
      .innerJoin(buyers, eq(buyers.id, shopCustomers.buyerId))
      .where(eq(shopCustomers.buyerId, buyerId));
    return row ?? null;
  },

  ordersOf(tx: Db, buyerId: string) {
    return tx
      .select()
      .from(orders)
      .where(eq(orders.buyerId, buyerId))
      .orderBy(desc(orders.createdAt))
      .limit(100);
  },

  async setNote(tx: Db, buyerId: string, note: string) {
    await tx.update(shopCustomers).set({ note }).where(eq(shopCustomers.buyerId, buyerId));
  },
};
