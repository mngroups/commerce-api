import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, primaryKey, text, uuid, varchar } from "drizzle-orm/pg-core";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";
import { orders } from "./orders.js";
import { shops } from "./shops.js";

export const SHIPMENT_PROVIDER_KINDS = [
  "aggregator",
  "seller_own",
  "pickup",
  "local_network",
] as const;
export const SHIPMENT_STATUSES = [
  "pending",
  "picked_up",
  "in_transit",
  "delivered",
  "failed",
  "returned",
] as const;
export type ShipmentProviderKind = (typeof SHIPMENT_PROVIDER_KINDS)[number];
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];
export type ShipmentProof = { photo_key?: string; recipient_code?: string };

/**
 * F6 (prepared): a parcel on its way. One shipment may carry several orders (titip belanja).
 * RLS follows the shop that created it; a cross-shop shipment comes only from the courier
 * network (project 10), through withSystem.
 *
 * Not every order has one: orders shipped before this table existed, and marketplace orders
 * (their logistics are the marketplace's), have none. Readers fall back to the order's own
 * `courier`/`tracking_number`.
 */
export const shipments = pgTable(
  "shipments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    operatorShopId: uuid("operator_shop_id")
      .notNull()
      .references(() => shops.id),
    providerKind: text("provider_kind", { enum: SHIPMENT_PROVIDER_KINDS }).notNull(),
    provider: varchar("provider", { length: 60 }).notNull(),
    service: varchar("service", { length: 60 }).notNull(),
    trackingNumber: varchar("tracking_number", { length: 64 }),
    status: text("status", { enum: SHIPMENT_STATUSES }).notNull().default("pending"),
    cost: money("cost").notNull().default(0),
    codAmount: money("cod_amount").notNull().default(0),
    /** The local courier (project 10); no foreign key until that table exists. */
    courierRef: uuid("courier_ref"),
    proof: jsonb("proof").$type<ShipmentProof>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "shipments_provider_kind_check",
      sql.raw(`provider_kind in (${inList(SHIPMENT_PROVIDER_KINDS)})`)
    ),
    check("shipments_status_check", sql.raw(`status in (${inList(SHIPMENT_STATUSES)})`)),
    check("shipments_provider_check", sql`${t.provider} <> ''`),
    check("shipments_money_check", sql`${t.cost} >= 0 and ${t.codAmount} >= 0`),
    index("shipments_operator_idx").on(t.operatorShopId, t.createdAt.desc()),
  ]
);

/** Which orders ride in a shipment. RLS follows the order's own shop. */
export const shipmentOrders = pgTable(
  "shipment_orders",
  {
    shipmentId: uuid("shipment_id")
      .notNull()
      .references(() => shipments.id, { onDelete: "cascade" }),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    shopId: shopId(),
  },
  (t) => [
    primaryKey({ columns: [t.shipmentId, t.orderId] }),
    index("shipment_orders_order_idx").on(t.orderId),
  ]
);

export type ShipmentRow = typeof shipments.$inferSelect;
export type ShipmentOrderRow = typeof shipmentOrders.$inferSelect;
