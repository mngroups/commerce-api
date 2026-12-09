import { LEDGER_TYPES } from "@mono/commerce";
import { sql } from "drizzle-orm";
import {
  char,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";
import { checkouts, orders } from "./orders.js";

/** Append-only. Signed: income is positive, costs negative. */
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    orderId: uuid("order_id").references(() => orders.id),
    checkoutId: uuid("checkout_id").references(() => checkouts.id),
    channelId: uuid("channel_id"),
    type: text("type", { enum: LEDGER_TYPES }).notNull(),
    amount: money("amount").notNull(),
    currency: char("currency", { length: 3 }).notNull().default("IDR"),
    externalRef: varchar("external_ref", { length: 120 }),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("ledger_entries_type_check", sql.raw(`type in (${inList(LEDGER_TYPES)})`)),
    index("ledger_entries_shop_time_idx").on(t.shopId, t.occurredAt),
    index("ledger_entries_order_idx").on(t.orderId),
  ]
);

/** Every gateway callback, first-write-wins: a duplicate delivery is a no-op. */
export const paymentEvents = pgTable(
  "payment_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: varchar("provider", { length: 40 }).notNull(),
    externalRef: varchar("external_ref", { length: 120 }).notNull(),
    event: varchar("event", { length: 40 }).notNull(),
    payload: jsonb("payload").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("payment_events_dedupe").on(t.provider, t.externalRef, t.event)]
);

/** Per-shop gateway credentials (project 2). Empty in project 1. */
export const shopPaymentAccounts = pgTable("shop_payment_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  shopId: shopId(),
  provider: varchar("provider", { length: 40 }).notNull(),
  credentialsEnc: text("credentials_enc").notNull(),
  status: varchar("status", { length: 20 }).notNull().default("active"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export type LedgerEntryRow = typeof ledgerEntries.$inferSelect;
