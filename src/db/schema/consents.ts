import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { inList, shopId } from "./columns.js";

export const CONSENT_KINDS = ["auto_refund"] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

/**
 * What a seller agreed to, who agreed and when. Rows are never deleted or edited, except to set
 * the `withdrawn_*` fields once. They go only with their whole shop, which had no transaction.
 */
export const shopConsents = pgTable(
  "shop_consents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    kind: text("kind", { enum: CONSENT_KINDS }).notNull(),
    version: text("version").notNull(),
    /** sha256 hex of the exact text accepted. */
    textSha256: text("text_sha256").notNull(),
    acceptedByUserId: text("accepted_by_user_id").notNull(),
    acceptedByName: text("accepted_by_name").notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull().defaultNow(),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    withdrawnByUserId: text("withdrawn_by_user_id"),
    withdrawnByName: text("withdrawn_by_name"),
  },
  (t) => [
    check("shop_consents_kind_check", sql.raw(`kind in (${inList(CONSENT_KINDS)})`)),
    index("shop_consents_shop_idx").on(t.shopId, t.kind, t.acceptedAt.desc()),
  ]
);

export type ShopConsentRow = typeof shopConsents.$inferSelect;
