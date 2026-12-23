import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { carts } from "./carts.js";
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
  /** Asked the aggregator; its answer is not known yet. */
  "booking",
  "pending",
  "picked_up",
  "in_transit",
  "delivered",
  "returning",
  "failed",
  "returned",
] as const;
export type ShipmentProviderKind = (typeof SHIPMENT_PROVIDER_KINDS)[number];
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];
export type ShipmentProof = { photo_key?: string; recipient_code?: string };

export const COD_LIMIT_DEFAULT = 1_000_000;
export const COD_LIMIT_MIN = 10_000;
/** Biteship's own ceiling for one COD parcel. */
export const COD_LIMIT_MAX = 15_000_000;

export const SHIPPING_MODES = ["sandbox", "live"] as const;
export const SHIPPING_ACCOUNT_STATUSES = ["active", "disconnected"] as const;
/** Where the courier picks parcels up, and whom they call. */
export type Pickup = { name: string; phone: string; address: string; postal_code: string };

/** `code` is the aggregator's own; `since` is when it was first seen. */
export type RatesProblem = { reason: string; code: number; since: string };
/** Biteship refused a booking because the monthly order quota is used up. */
export type QuotaProblem = { code: number; since: string };

export const BITESHIP_PLANS = ["starter", "grow", "scale", "enterprise"] as const;
export type BiteshipPlan = (typeof BITESHIP_PLANS)[number];

/**
 * A shop's own aggregator account (Biteship), like `shop_payment_accounts`: sealed with
 * `PAYMENT_CREDENTIALS_KEY`, and a new key adds a row, so parcels on their way keep the account
 * that booked them. `""` = key purged by the sweep.
 */
export const shopShippingAccounts = pgTable(
  "shop_shipping_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    provider: varchar("provider", { length: 40 }).notNull().default("biteship"),
    credentialsEnc: text("credentials_enc").notNull(),
    webhookSecretEnc: text("webhook_secret_enc").notNull(),
    mode: text("mode", { enum: SHIPPING_MODES }).notNull(),
    /** Courier codes the shop offers. */
    couriers: text("couriers").array().notNull(),
    pickup: jsonb("pickup").$type<Pickup>().notNull(),
    status: text("status", { enum: SHIPPING_ACCOUNT_STATUSES }).notNull().default("active"),
    /** The last refused price check; null again after one that works. */
    ratesProblem: jsonb("rates_problem").$type<RatesProblem>(),
    /** Set by a booking Biteship refused for the order quota; cleared by a booking that works. */
    quotaProblem: jsonb("quota_problem").$type<QuotaProblem>(),
    /** The seller's Biteship plan, which sets the monthly order cap. */
    biteshipPlan: text("biteship_plan", { enum: BITESHIP_PLANS }).notNull().default("starter"),
    /** Cash on delivery: off until the seller turns it on, and only on a live account. */
    codEnabled: boolean("cod_enabled").notNull().default(false),
    /** The highest order total COD is offered for. */
    codLimit: money("cod_limit").notNull().default(COD_LIMIT_DEFAULT),
    lastWebhookAt: timestamp("last_webhook_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("shop_shipping_accounts_mode_check", sql.raw(`mode in (${inList(SHIPPING_MODES)})`)),
    check(
      "shop_shipping_accounts_status_check",
      sql.raw(`status in (${inList(SHIPPING_ACCOUNT_STATUSES)})`)
    ),
    check(
      "shop_shipping_accounts_cod_limit_check",
      sql.raw(`cod_limit between ${COD_LIMIT_MIN} and ${COD_LIMIT_MAX}`)
    ),
    check(
      "shop_shipping_accounts_biteship_plan_check",
      sql.raw(`biteship_plan in (${inList(BITESHIP_PLANS)})`)
    ),
    uniqueIndex("shop_shipping_accounts_one_active")
      .on(t.shopId)
      .where(sql`${t.status} = 'active'`),
  ]
);

/**
 * A price shown at checkout, held for an hour so the buyer pays what they saw. The row's id is
 * the `option_id`. `fingerprint` is everything the price depended on. `courier_code` `flat` is
 * the shop's flat rate, offered when the aggregator could not answer.
 */
export const shippingQuotes = pgTable(
  "shipping_quotes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    cartId: uuid("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    fingerprint: char("fingerprint", { length: 64 }).notNull(),
    courierCode: varchar("courier_code", { length: 40 }).notNull(),
    courierName: varchar("courier_name", { length: 60 }).notNull(),
    serviceCode: varchar("service_code", { length: 40 }).notNull(),
    serviceName: varchar("service_name", { length: 60 }).notNull(),
    cost: money("cost").notNull(),
    etdDays: varchar("etd_days", { length: 20 }).notNull(),
    codAvailable: boolean("cod_available").notNull().default(false),
    codFee: money("cod_fee").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("shipping_quotes_money_check", sql`${t.cost} >= 0 and ${t.codFee} >= 0`),
    index("shipping_quotes_lookup_idx").on(t.shopId, t.cartId, t.fingerprint),
    index("shipping_quotes_expires_idx").on(t.expiresAt),
  ]
);

/**
 * F6: a parcel on its way. One shipment may carry several orders (titip belanja).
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
    codFee: money("cod_fee").notNull().default(0),
    /** Aggregator parcels only: whose account booked it, its id there and its tracking page. */
    shippingAccountId: uuid("shipping_account_id").references(() => shopShippingAccounts.id),
    externalId: varchar("external_id", { length: 80 }),
    trackingUrl: text("tracking_url"),
    /** Why the booking failed: a `BookFailure`, or the aggregator's own status. */
    failure: varchar("failure", { length: 40 }),
    /** When the last applied answer was asked for; an older answer is ignored. */
    syncedAt: timestamp("synced_at", { withTimezone: true }),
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
    check(
      "shipments_money_check",
      sql`${t.cost} >= 0 and ${t.codAmount} >= 0 and ${t.codFee} >= 0`
    ),
    uniqueIndex("shipments_external_idx").on(t.shippingAccountId, t.externalId),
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

export type ShopShippingAccountRow = typeof shopShippingAccounts.$inferSelect;
export type ShippingQuoteRow = typeof shippingQuotes.$inferSelect;
export type ShipmentRow = typeof shipments.$inferSelect;
export type ShipmentOrderRow = typeof shipmentOrders.$inferSelect;
