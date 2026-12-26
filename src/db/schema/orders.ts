import {
  type AdClick,
  ORDER_STATUSES,
  PAYMENT_CHANNELS,
  type PaymentChannel,
} from "@mono/commerce";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  char,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { buyers } from "./buyers.js";
import { salesChannels } from "./channels.js";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";
import { shopPaymentAccounts } from "./money.js";
import { shops } from "./shops.js";

/** `cod` and `seller_credit` are prepared (F7): no checkout path offers them yet. */
export const PAYMENT_METHODS = [
  "manual_transfer",
  "marketplace",
  "xendit",
  "midtrans",
  "cod",
  "seller_credit",
] as const;
export const STATUS_SOURCES = ["seller", "buyer", "system", "channel"] as const;
export type StatusSource = (typeof STATUS_SOURCES)[number];

export const DEADLINE_MISSES = ["missed", "quota"] as const;
export type DeadlineMiss = (typeof DEADLINE_MISSES)[number];

export type BuyerSnapshot = { email?: string; name?: string; phone?: string };
export type OrderAddress = Record<string, string>;
/** The last Meta ad click within 7 days, own-store orders only. Names and ids are clipped by the contract (`adClickSchema`). */
export type OrderAdClick = AdClick;

/** Ad click ids and the browser, sent by a storefront buyer who accepted cookies. Never an IP. */
export type OrderAttribution = {
  fbp: string | null;
  fbc: string | null;
  ttp: string | null;
  ttclid: string | null;
  user_agent: string | null;
};

/** Groups the per-shop orders of one buyer checkout (one payment under model B). */
export const checkouts = pgTable("checkouts", {
  id: uuid("id").primaryKey().defaultRandom(),
  buyerId: uuid("buyer_id").references(() => buyers.id),
  email: varchar("email", { length: 254 }).notNull(),
  total: money("total").notNull(),
  createdAt: createdAt(),
});

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The key also makes a checkout wait for a delete of its shop, then fail (`shops/delete.ts`). */
    shopId: shopId().references(() => shops.id),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => salesChannels.id),
    externalOrderId: varchar("external_order_id", { length: 120 }),
    checkoutId: uuid("checkout_id").references(() => checkouts.id),
    /** Null for marketplace orders: their buyers are not the shop's own customers. */
    buyerId: uuid("buyer_id").references(() => buyers.id),
    buyerSnapshot: jsonb("buyer_snapshot").$type<BuyerSnapshot>().notNull(),
    number: varchar("number", { length: 20 }).notNull(),
    status: text("status", { enum: ORDER_STATUSES }).notNull(),
    statusTokenHash: char("status_token_hash", { length: 64 }).notNull().unique(),
    subtotal: money("subtotal").notNull(),
    discountAmount: money("discount_amount").notNull().default(0),
    voucherCode: varchar("voucher_code", { length: 32 }),
    shippingCost: money("shipping_cost").notNull().default(0),
    taxAmount: money("tax_amount").notNull().default(0),
    total: money("total").notNull(),
    paymentMethod: text("payment_method", { enum: PAYMENT_METHODS })
      .notNull()
      .default("manual_transfer"),
    paymentExpiresAt: timestamp("payment_expires_at", { withTimezone: true }),
    /** Gateway account that owns this order's invoice; null for manual transfer. */
    paymentAccountId: uuid("payment_account_id").references(
      (): AnyPgColumn => shopPaymentAccounts.id
    ),
    /** Gateway invoice id and hosted page, once created. */
    paymentRef: varchar("payment_ref", { length: 120 }),
    paymentUrl: text("payment_url"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    /** How the buyer paid, normalised; null for manual transfer, COD and orders before this column. */
    paymentChannel: varchar("payment_channel", { length: 20 }).$type<PaymentChannel>(),
    /** Mall fee rate at checkout; 0 for own-store and channel orders. Never re-read from the plan. */
    platformFeeBps: integer("platform_fee_bps").notNull().default(0),
    address: jsonb("address").$type<OrderAddress>().notNull(),
    courier: varchar("courier", { length: 60 }).notNull(),
    service: varchar("service", { length: 60 }).notNull(),
    trackingNumber: varchar("tracking_number", { length: 64 }),
    trackingUrl: text("tracking_url"),
    /** What the buyer chose, in the aggregator's codes; null for the flat rate. */
    courierCode: varchar("courier_code", { length: 40 }),
    serviceCode: varchar("service_code", { length: 40 }),
    /** `normalizePhone` of the address phone, so `0812…` and `+62812…` are one buyer (COD rules). */
    buyerPhoneE164: varchar("buyer_phone_e164", { length: 20 }),
    /** When the seller was reminded that a COD order is about to time out. */
    codRemindedAt: timestamp("cod_reminded_at", { withTimezone: true }),
    /** For the shop's server-side ad events; null without the buyer's consent. */
    attribution: jsonb("attribution").$type<OrderAttribution>(),
    /** The last Meta ad click within 7 days, own-store orders only; null for organic orders. */
    adClick: jsonb("ad_click").$type<OrderAdClick>(),
    /** Set once the order's server-side ad events are queued: never queued twice. */
    serverEventsQueuedAt: timestamp("server_events_queued_at", { withTimezone: true }),
    /** Buyer protection: a direct order of a shop in the trial; the platform refunds a missed deadline. */
    buyerProtected: boolean("buyer_protected").notNull().default(false),
    /** `paid_at` + 72 hours for a direct paid order; null for external and COD orders. */
    shipDeadlineAt: timestamp("ship_deadline_at", { withTimezone: true }),
    /** Set once the deadline was extended (one 48-hour extension per order). */
    shipDeadlineExtendedAt: timestamp("ship_deadline_extended_at", { withTimezone: true }),
    /** When the seller was reminded that the deadline is near. */
    shipRemindedAt: timestamp("ship_reminded_at", { withTimezone: true }),
    deadlineMissedAt: timestamp("deadline_missed_at", { withTimezone: true }),
    /** Why the deadline lapsed: the seller was late, or Biteship's quota ran out. */
    deadlineMiss: text("deadline_miss", { enum: DEADLINE_MISSES }),
    /** The transaction that was actually paid (can differ from `payment_ref`); refunds target it. */
    paidRef: varchar("paid_ref", { length: 120 }),
    /** The last time the ship deadline sweep failed on this order; failing ones go last in a batch. */
    sweepFailedAt: timestamp("sweep_failed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("orders_shop_number").on(t.shopId, t.number),
    unique("orders_channel_external").on(t.channelId, t.externalOrderId),
    check("orders_status_check", sql.raw(`status in (${inList(ORDER_STATUSES)})`)),
    check("orders_payment_method_check", sql.raw(`payment_method in (${inList(PAYMENT_METHODS)})`)),
    check(
      "orders_payment_channel_check",
      sql.raw(`payment_channel in (${inList(PAYMENT_CHANNELS)})`)
    ),
    check("orders_fee_check", sql`${t.platformFeeBps} between 0 and 10000`),
    index("orders_shop_created_idx").on(t.shopId, t.createdAt.desc()),
    index("orders_pending_idx").on(t.status, t.paymentExpiresAt),
    index("orders_shop_phone_idx").on(t.shopId, t.buyerPhoneE164),
    check(
      "orders_deadline_miss_check",
      sql.raw(`deadline_miss is null or deadline_miss in (${inList(DEADLINE_MISSES)})`)
    ),
    index("orders_ship_deadline_idx").on(t.status, t.shipDeadlineAt),
  ]
);

export const orderLines = pgTable(
  "order_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    shopId: shopId(),
    variantId: uuid("variant_id").notNull(),
    productName: varchar("product_name", { length: 200 }).notNull(),
    variantLabel: varchar("variant_label", { length: 200 }).notNull(),
    sku: varchar("sku", { length: 64 }).notNull(),
    unitPrice: money("unit_price").notNull(),
    qty: integer("qty").notNull(),
    weightGrams: integer("weight_grams").notNull(),
    lineTotal: money("line_total").notNull(),
    /** F8 (prepared): the unit sold; stock moves `qty × unit_factor` base units. */
    unit: varchar("unit", { length: 16 }).notNull().default("pcs"),
    unitFactor: integer("unit_factor").notNull().default(1),
    priceList: varchar("price_list", { length: 32 }).notNull().default("retail"),
  },
  (t) => [
    index("order_lines_order_idx").on(t.orderId),
    check("order_lines_unit_factor_check", sql`${t.unitFactor} >= 1`),
  ]
);

export const orderStatusHistory = pgTable(
  "order_status_history",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    fromStatus: text("from_status", { enum: ORDER_STATUSES }),
    toStatus: text("to_status", { enum: ORDER_STATUSES }).notNull(),
    source: text("source", { enum: STATUS_SOURCES }).notNull(),
    actor: text("actor").notNull(),
    note: text("note").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [
    check("order_status_history_source_check", sql.raw(`source in (${inList(STATUS_SOURCES)})`)),
    index("order_status_history_order_idx").on(t.orderId, t.createdAt),
  ]
);

export type CheckoutRow = typeof checkouts.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;
export type OrderLineRow = typeof orderLines.$inferSelect;
export type OrderStatusHistoryRow = typeof orderStatusHistory.$inferSelect;
