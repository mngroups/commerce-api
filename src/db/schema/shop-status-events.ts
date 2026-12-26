import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { inList, shopId } from "./columns.js";
import { SHOP_STATUSES, SUSPEND_REASONS, shops } from "./shops.js";

/** Every change of a shop's status, oldest first: pro-rata billing reads it. */
export const shopStatusEvents = pgTable(
  "shop_status_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId().references(() => shops.id, { onDelete: "cascade" }),
    status: text("status", { enum: SHOP_STATUSES }).notNull(),
    reason: text("reason", { enum: SUSPEND_REASONS }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    /** Null when a job changed it. */
    actorUserId: uuid("actor_user_id"),
  },
  (t) => [
    check("shop_status_events_status_check", sql.raw(`status in (${inList(SHOP_STATUSES)})`)),
    check(
      "shop_status_events_reason_check",
      sql.raw(`reason is null or reason in (${inList(SUSPEND_REASONS)})`)
    ),
    index("shop_status_events_shop_at_idx").on(t.shopId, t.at),
  ]
);
