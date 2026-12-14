import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";

export const BUYER_KINDS = ["person", "business"] as const;
export const OTP_CHANNELS = ["email", "whatsapp"] as const;

/**
 * Platform-wide: one buyer across every shop and the mall. Emails are stored lowercased.
 * `phone_e164` is written only after an OTP proves it; `phone` is unverified contact data.
 */
export const buyers = pgTable(
  "buyers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: varchar("email", { length: 254 }).unique(),
    phoneE164: varchar("phone_e164", { length: 16 }).unique(),
    kind: text("kind", { enum: BUYER_KINDS }).notNull().default("person"),
    name: varchar("name", { length: 100 }),
    phone: varchar("phone", { length: 20 }),
    phoneVerified: boolean("phone_verified").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("buyers_email_lower", sql`${t.email} = lower(${t.email})`),
    check("buyers_identity", sql`${t.email} is not null or ${t.phoneE164} is not null`),
    check("buyers_kind_check", sql.raw(`kind in (${inList(BUYER_KINDS)})`)),
  ]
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
    channel: text("channel", { enum: OTP_CHANNELS }).notNull(),
    /** A lowercased email or an E.164 number. */
    destination: varchar("destination", { length: 254 }).notNull(),
    codeHash: char("code_hash", { length: 64 }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("otp_codes_destination_idx").on(t.channel, t.destination, t.createdAt.desc()),
    check("otp_codes_channel_check", sql.raw(`channel in (${inList(OTP_CHANNELS)})`)),
  ]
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

/** A buyer's saved delivery addresses (platform-wide, like `buyers`). */
export const buyerAddresses = pgTable(
  "buyer_addresses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    buyerId: uuid("buyer_id")
      .notNull()
      .references(() => buyers.id, { onDelete: "cascade" }),
    label: varchar("label", { length: 40 }).notNull(),
    recipient: varchar("recipient", { length: 100 }).notNull(),
    phone: varchar("phone", { length: 20 }).notNull(),
    line1: varchar("line1", { length: 255 }).notNull(),
    district: varchar("district", { length: 100 }).notNull(),
    city: varchar("city", { length: 100 }).notNull(),
    province: varchar("province", { length: 100 }).notNull(),
    postalCode: varchar("postal_code", { length: 5 }).notNull(),
    note: varchar("note", { length: 255 }).notNull().default(""),
    lat: numeric("lat", { precision: 9, scale: 6, mode: "number" }),
    lng: numeric("lng", { precision: 9, scale: 6, mode: "number" }),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("buyer_addresses_buyer_idx").on(t.buyerId),
    uniqueIndex("buyer_addresses_one_default").on(t.buyerId).where(sql`${t.isDefault}`),
  ]
);

/** Prepared for Pasar Grosir (project 8): a buyer that is a business. Unused for now. */
export const buyerBusinesses = pgTable("buyer_businesses", {
  buyerId: uuid("buyer_id")
    .primaryKey()
    .references(() => buyers.id, { onDelete: "cascade" }),
  businessName: varchar("business_name", { length: 150 }).notNull(),
  /** A warung that is itself an Omza shop (monexa-auth org id, so no foreign key). */
  linkedShopId: uuid("linked_shop_id"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  verifiedBy: text("verified_by"),
  createdAt: createdAt(),
});

/** Audit of two buyer accounts merged into one. The absorbed row is deleted. */
export const buyerMerges = pgTable("buyer_merges", {
  id: uuid("id").primaryKey().defaultRandom(),
  survivorId: uuid("survivor_id")
    .notNull()
    .references(() => buyers.id),
  absorbedId: uuid("absorbed_id").notNull(),
  absorbedEmail: varchar("absorbed_email", { length: 254 }),
  absorbedPhoneE164: varchar("absorbed_phone_e164", { length: 16 }),
  moved: jsonb("moved").$type<Record<string, number>>().notNull(),
  createdAt: createdAt(),
});

export type BuyerRow = typeof buyers.$inferSelect;
export type ShopCustomerRow = typeof shopCustomers.$inferSelect;
export type BuyerAddressRow = typeof buyerAddresses.$inferSelect;
export type BuyerMergeRow = typeof buyerMerges.$inferSelect;
