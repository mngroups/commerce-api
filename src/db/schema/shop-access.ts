import { index, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { createdAt } from "./columns.js";
import { shops } from "./shops.js";

/**
 * Which shops of an org a member may use. Not RLS-scoped by shop: read and written by
 * platform code, never by seller queries. `userId` is the monexa-auth user id.
 */
export const shopAccess = pgTable(
  "shop_access",
  {
    orgId: uuid("org_id").notNull(),
    userId: text("user_id").notNull(),
    shopId: uuid("shop_id")
      .notNull()
      .references(() => shops.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    createdBy: text("created_by"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.shopId] }),
    index("shop_access_org_user_idx").on(t.orgId, t.userId),
  ]
);

/** Members who may use every shop of an org, including shops added later. */
export const orgWideMembers = pgTable(
  "org_wide_members",
  {
    orgId: uuid("org_id").notNull(),
    userId: text("user_id").notNull(),
    createdAt: createdAt(),
    createdBy: text("created_by"),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] })]
);

export type ShopAccessRow = typeof shopAccess.$inferSelect;
export type OrgWideMemberRow = typeof orgWideMembers.$inferSelect;
