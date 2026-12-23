import { REFUND_STATUSES } from "@mono/commerce";
import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";
import { orders } from "./orders.js";

/** One gateway refund per order: a cancelled protected order is refunded exactly once. */
export const orderRefunds = pgTable(
  "order_refunds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    amount: money("amount").notNull(),
    provider: varchar("provider", { length: 20 }).notNull(),
    status: text("status", { enum: REFUND_STATUSES }).notNull(),
    gatewayRef: varchar("gateway_ref", { length: 120 }),
    failure: varchar("failure", { length: 200 }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    /** Who settled a manual refund; null otherwise. */
    settledBy: text("settled_by"),
    /** How the seller refunded the buyer outside Omza, as the operator wrote it when settling. */
    settleNote: text("settle_note"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("order_refunds_order_unique").on(t.orderId),
    check("order_refunds_status_check", sql.raw(`status in (${inList(REFUND_STATUSES)})`)),
    index("order_refunds_status_idx").on(t.status, t.createdAt),
  ]
);

export type OrderRefundRow = typeof orderRefunds.$inferSelect;
