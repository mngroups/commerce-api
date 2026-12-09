import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, money, shopId } from "./columns.js";

/** Platform-wide: one buyer across every shop and the mall. Emails are stored lowercased. */
export const buyers = pgTable(
  "buyers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: varchar("email", { length: 254 }).notNull().unique(),
    name: varchar("name", { length: 100 }),
    phone: varchar("phone", { length: 20 }),
    phoneVerified: boolean("phone_verified").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [check("buyers_email_lower", sql`${t.email} = lower(${t.email})`)]
);

export const buyerSessions = pgTable("buyer_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  buyerId: uuid("buyer_id")
    .notNull()
    .references(() => buyers.id, { onDelete: "cascade" }),
  tokenHash: char("token_hash", { length: 64 }).notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const otpCodes = pgTable(
  "otp_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: varchar("email", { length: 254 }).notNull(),
    codeHash: char("code_hash", { length: 64 }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("otp_codes_email_idx").on(t.email, t.createdAt.desc())]
);

/** A buyer as one shop's customer: the shop's own customer data. Created on first paid order. */
export const shopCustomers = pgTable(
  "shop_customers",
  {
    shopId: shopId(),
    buyerId: uuid("buyer_id")
      .notNull()
      .references(() => buyers.id),
    firstOrderAt: timestamp("first_order_at", { withTimezone: true }).notNull(),
    lastOrderAt: timestamp("last_order_at", { withTimezone: true }).notNull(),
    orderCount: integer("order_count").notNull().default(0),
    totalSpent: money("total_spent").notNull().default(0),
    marketingConsent: boolean("marketing_consent").notNull().default(false),
    note: text("note").notNull().default(""),
  },
  (t) => [primaryKey({ columns: [t.shopId, t.buyerId] })]
);

export type BuyerRow = typeof buyers.$inferSelect;
export type ShopCustomerRow = typeof shopCustomers.$inferSelect;
