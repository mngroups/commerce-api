import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { platformInvoices } from "./billing.js";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";

/** The purchase-form fields the admin knows how to render; an add-on lists a subset. */
export const ADDON_FORM_FIELDS = [
  "contact_whatsapp",
  "daily_budget",
  "product_ids",
  "attachments",
  "material_link",
  "notes",
] as const;
export type AddonFormField = (typeof ADDON_FORM_FIELDS)[number];

/** Badge icons an add-on card can show; the admin maps each key to a lucide icon. */
export const ADDON_ICONS = [
  "sparkles",
  "megaphone",
  "music",
  "search",
  "camera",
  "palette",
  "store",
  "mail",
  "message-circle",
  "chart-line",
] as const;
export type AddonIcon = (typeof ADDON_ICONS)[number];

/** Badge colours; the admin maps each key to a gradient. */
export const ADDON_COLORS = ["teal", "blue", "rose", "violet", "amber", "slate"] as const;
export type AddonColor = (typeof ADDON_COLORS)[number];

/**
 * MN's catalog of one-off services sellers buy from the admin (first: ads setup). Not
 * shop-scoped: every shop sees the same catalog; operators edit it.
 */
export const addons = pgTable(
  "addons",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: varchar("code", { length: 60 }).notNull().unique(),
    name: varchar("name", { length: 80 }).notNull(),
    summary: varchar("summary", { length: 160 }).notNull(),
    description: text("description").notNull(),
    price: money("price").notNull(),
    formFields: text("form_fields").array().notNull().default(sql`'{}'::text[]`),
    active: boolean("active").notNull().default(false),
    position: integer("position").notNull().default(0),
    /** Subtitle under the name on the card, e.g. "Facebook & Instagram". */
    tagline: varchar("tagline", { length: 80 }).notNull().default(""),
    /** "Yang Anda dapat": up to 5 short points; the card shows the first 4. */
    highlights: text("highlights").array().notNull().default(sql`'{}'::text[]`),
    icon: text("icon", { enum: ADDON_ICONS }).notNull().default("sparkles"),
    color: text("color", { enum: ADDON_COLORS }).notNull().default("teal"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("addons_price_check", sql`${t.price} > 0`),
    check("addons_code_check", sql`${t.code} ~ '^[a-z0-9-]+$'`),
    check("addons_highlights_check", sql`cardinality(${t.highlights}) <= 5`),
    check("addons_icon_check", sql.raw(`"icon" in (${inList(ADDON_ICONS)})`)),
    check("addons_color_check", sql.raw(`"color" in (${inList(ADDON_COLORS)})`)),
  ]
);

export const ADDON_PURCHASE_STATUSES = [
  "awaiting_payment",
  "queued",
  "in_progress",
  "done",
  "cancelled",
] as const;
export type AddonPurchaseStatus = (typeof ADDON_PURCHASE_STATUSES)[number];

/**
 * One shop's purchase of an add-on, paid through its own `addon` invoice. Name and price are
 * snapshots: repricing the catalog never changes a purchase. Shop-scoped with RLS.
 */
export const addonPurchases = pgTable(
  "addon_purchases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    addonId: uuid("addon_id")
      .notNull()
      .references(() => addons.id),
    addonName: varchar("addon_name", { length: 80 }).notNull(),
    price: money("price").notNull(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => platformInvoices.id),
    status: text("status", { enum: ADDON_PURCHASE_STATUSES }).notNull().default("awaiting_payment"),
    answers: jsonb("answers").notNull(),
    /** Shown to the seller; one field, overwritten on save. */
    operatorNote: text("operator_note"),
    operatorNoteAt: timestamp("operator_note_at", { withTimezone: true }),
    cancelReason: varchar("cancel_reason", { length: 200 }),
    boughtBy: text("bought_by").notNull(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    doneAt: timestamp("done_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // A double click on "Beli" finds the open purchase instead of making a second one.
    uniqueIndex("addon_purchases_open")
      .on(t.shopId, t.addonId)
      .where(sql`${t.status} = 'awaiting_payment'`),
    uniqueIndex("addon_purchases_invoice").on(t.invoiceId),
    check(
      "addon_purchases_status_check",
      sql.raw(`status in (${inList(ADDON_PURCHASE_STATUSES)})`)
    ),
    index("addon_purchases_status_created_idx").on(t.status, t.createdAt),
  ]
);

export type AddonRow = typeof addons.$inferSelect;
export type AddonPurchaseRow = typeof addonPurchases.$inferSelect;
