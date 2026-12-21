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
  uniqueIndex,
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

export const PAYMENT_ACCOUNT_STATUSES = ["active", "disconnected"] as const;

/**
 * Per-shop gateway credentials, sealed with `PAYMENT_CREDENTIALS_KEY` (`v1:` ciphertext).
 * Replacing keys adds a row and disconnects the old one, so pending orders keep verifying
 * against the account that created their invoice. `""` = keys purged by the sweep.
 */
export const shopPaymentAccounts = pgTable(
  "shop_payment_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    provider: varchar("provider", { length: 40 }).notNull(),
    credentialsEnc: text("credentials_enc").notNull(),
    /**
     * The gateway's browser key (Midtrans Client Key): public by design, so stored in plain
     * text. Lets the storefront open the payment popup; null keeps the hosted page.
     */
    clientKey: varchar("client_key", { length: 200 }),
    status: varchar("status", { length: 20, enum: PAYMENT_ACCOUNT_STATUSES })
      .notNull()
      .default("active"),
    lastWebhookAt: timestamp("last_webhook_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("shop_payment_accounts_one_active").on(t.shopId).where(sql`${t.status} = 'active'`),
  ]
);

export type LedgerEntryRow = typeof ledgerEntries.$inferSelect;
export type ShopPaymentAccountRow = typeof shopPaymentAccounts.$inferSelect;
