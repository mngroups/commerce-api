import { sql } from "drizzle-orm";
import { check, index, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { createdAt, inList, shopId } from "./columns.js";

export const PROTECTION_ACTIONS = ["freeze", "unfreeze", "graduate", "trial"] as const;
export type ProtectionAction = (typeof PROTECTION_ACTIONS)[number];

/** The history of a shop's buyer protection: freezes, unfreezes, graduation. Append-only. */
export const shopProtectionEvents = pgTable(
  "shop_protection_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    action: text("action", { enum: PROTECTION_ACTIONS }).notNull(),
    reason: text("reason"),
    note: text("note").notNull().default(""),
    /** `system` for the automatic rules, else the operator's id. */
    actor: text("actor").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "shop_protection_events_action_check",
      sql.raw(`action in (${inList(PROTECTION_ACTIONS)})`)
    ),
    index("shop_protection_events_shop_idx").on(t.shopId, t.createdAt.desc()),
  ]
);

export type ShopProtectionEventRow = typeof shopProtectionEvents.$inferSelect;
