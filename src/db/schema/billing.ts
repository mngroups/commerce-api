import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";
import { shops } from "./shops.js";

export const INVOICE_STATUSES = ["draft", "issued", "paid", "void"] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];
export const INVOICE_LINE_KINDS = [
  "subscription",
  "setup",
  "mall_fee",
  "adjustment",
  "addon",
] as const;
export type InvoiceLineKind = (typeof INVOICE_LINE_KINDS)[number];
/**
 * `monthly`: the period bill the billing job drafts; `addon`: one paid-up-front add-on purchase;
 * `upfront`: what a shop pays before it gets it, such as the setup fee.
 */
export const INVOICE_KINDS = ["monthly", "addon", "upfront"] as const;
export type InvoiceKind = (typeof INVOICE_KINDS)[number];
/** Computed from the setup invoices, never stored. `waived`: nothing to pay. */
export const SETUP_STATES = ["none", "unpaid", "partial", "paid", "waived"] as const;
export type SetupState = (typeof SETUP_STATES)[number];

/**
 * MN's monthly bill to a shop: subscription + mall fees for one period (`YYYY-MM` in the
 * shop's own zone). Shop-scoped with RLS so sellers read their own; jobs use withSystem.
 */
export const platformInvoices = pgTable(
  "platform_invoices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Like `orders`: a shop that was billed can never be deleted. */
    shopId: shopId().references(() => shops.id),
    period: varchar("period", { length: 7 }).notNull(),
    kind: text("kind", { enum: INVOICE_KINDS }).notNull().default("monthly"),
    /** The invoices of one setup request (a split one has two) share this. */
    upfrontBatch: uuid("upfront_batch"),
    number: varchar("number", { length: 20 }).notNull().unique(),
    status: text("status", { enum: INVOICE_STATUSES }).notNull().default("draft"),
    total: money("total").notNull(),
    dueAt: timestamp("due_at", { withTimezone: true }),
    issuedAt: timestamp("issued_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    /** MN's gateway payment id (Xendit invoice id, Midtrans order_id) and hosted page. */
    paymentRef: varchar("payment_ref", { length: 120 }),
    paymentUrl: text("payment_url"),
    /** When the payment link stops working; past it, issuing again makes a fresh link. */
    paymentExpiresAt: timestamp("payment_expires_at", { withTimezone: true }),
    /** When each overdue rule acted on this invoice; each acts once, so an operator lift sticks. */
    pastDueAppliedAt: timestamp("past_due_applied_at", { withTimezone: true }),
    suspendAppliedAt: timestamp("suspend_applied_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // One live monthly invoice per shop and period; a void one can be replaced by a fresh
    // draft. The other kinds are not limited.
    uniqueIndex("platform_invoices_shop_period")
      .on(t.shopId, t.period)
      .where(sql`${t.kind} = 'monthly' and ${t.status} <> 'void'`),
    check("platform_invoices_kind_check", sql.raw(`kind in (${inList(INVOICE_KINDS)})`)),
    check("platform_invoices_status_check", sql.raw(`status in (${inList(INVOICE_STATUSES)})`)),
    check("platform_invoices_period_check", sql`${t.period} ~ '^[0-9]{4}-[0-9]{2}$'`),
    index("platform_invoices_status_due_idx").on(t.status, t.dueAt),
  ]
);

/** `amount` is the signed unit amount; a line's value is `amount × quantity`. */
export const platformInvoiceLines = pgTable(
  "platform_invoice_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => platformInvoices.id, { onDelete: "cascade" }),
    shopId: shopId(),
    kind: text("kind", { enum: INVOICE_LINE_KINDS }).notNull(),
    description: varchar("description", { length: 200 }).notNull(),
    quantity: integer("quantity").notNull().default(1),
    amount: money("amount").notNull(),
    /** "system" for lines the billing job writes; an operator's name for setup and adjustments. */
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("platform_invoice_lines_kind_check", sql.raw(`kind in (${inList(INVOICE_LINE_KINDS)})`)),
    check("platform_invoice_lines_qty_check", sql`${t.quantity} > 0`),
    index("platform_invoice_lines_invoice_idx").on(t.invoiceId),
  ]
);

export type PlatformInvoiceRow = typeof platformInvoices.$inferSelect;
export type PlatformInvoiceLineRow = typeof platformInvoiceLines.$inferSelect;
