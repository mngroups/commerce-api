import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, inList, money, shopId } from "./columns.js";
import { orders } from "./orders.js";

export const VOUCHER_KINDS = ["percent", "fixed"] as const;

/** Codes are stored uppercased, unique per shop. */
export const vouchers = pgTable(
  "vouchers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    code: varchar("code", { length: 32 }).notNull(),
    kind: text("kind", { enum: VOUCHER_KINDS }).notNull(),
    value: integer("value").notNull(),
    maxDiscount: money("max_discount"),
    minSpend: money("min_spend").notNull().default(0),
    quota: integer("quota"),
    perBuyerLimit: integer("per_buyer_limit").notNull().default(1),
    usedCount: integer("used_count").notNull().default(0),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    unique("vouchers_shop_code").on(t.shopId, t.code),
    check("vouchers_code_upper", sql`${t.code} = upper(${t.code})`),
    check("vouchers_kind_check", sql.raw(`kind in (${inList(VOUCHER_KINDS)})`)),
    check("vouchers_quota_check", sql`${t.quota} is null or ${t.usedCount} <= ${t.quota}`),
    check("vouchers_value_check", sql`${t.value} > 0`),
  ]
);

export const voucherRedemptions = pgTable("voucher_redemptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  shopId: shopId(),
  voucherId: uuid("voucher_id")
    .notNull()
    .references(() => vouchers.id),
  orderId: uuid("order_id")
    .notNull()
    .unique()
    .references(() => orders.id),
  buyerEmail: varchar("buyer_email", { length: 254 }).notNull(),
  createdAt: createdAt(),
});

export type VoucherRow = typeof vouchers.$inferSelect;
