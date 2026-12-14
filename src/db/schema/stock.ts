import { STOCK_MOVEMENT_TYPES } from "@mono/commerce";
import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { variants } from "./catalog.js";
import { createdAt, inList, shopId } from "./columns.js";

/** `wholesale_order`: goods received from a grosir order (prepared, F9). */
export const STOCK_REF_TYPES = [
  "order",
  "reservation",
  "manual",
  "import",
  "wholesale_order",
] as const;
export const RESERVATION_STATUSES = ["held", "converted", "released"] as const;

/** The stock ledger: one row per change, signed `qty`. */
export const stockMovements = pgTable(
  "stock_movements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => variants.id),
    type: text("type", { enum: STOCK_MOVEMENT_TYPES }).notNull(),
    qty: integer("qty").notNull(),
    channelId: uuid("channel_id"),
    refType: text("ref_type", { enum: STOCK_REF_TYPES }),
    refId: uuid("ref_id"),
    actor: text("actor").notNull(),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [
    check("stock_movements_type_check", sql.raw(`type in (${inList(STOCK_MOVEMENT_TYPES)})`)),
    index("stock_movements_variant_idx").on(t.shopId, t.variantId, t.createdAt.desc()),
  ]
);

export const stockReservations = pgTable(
  "stock_reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => variants.id),
    orderId: uuid("order_id").notNull(),
    qty: integer("qty").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    status: text("status", { enum: RESERVATION_STATUSES }).notNull().default("held"),
  },
  (t) => [
    check(
      "stock_reservations_status_check",
      sql.raw(`status in (${inList(RESERVATION_STATUSES)})`)
    ),
    check("stock_reservations_qty_check", sql`${t.qty} > 0`),
    index("stock_reservations_status_idx").on(t.status, t.expiresAt),
    index("stock_reservations_order_idx").on(t.orderId),
  ]
);

export type StockMovementRow = typeof stockMovements.$inferSelect;
export type StockReservationRow = typeof stockReservations.$inferSelect;
