import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  integer,
  pgTable,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, updatedAt } from "./columns.js";

/**
 * The mall's own taxonomy (platform-wide, no RLS), two levels deep. Rows are data: the
 * launch set is seeded by migration and edited in the database, never in code.
 */
export const platformCategories = pgTable(
  "platform_categories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: varchar("slug", { length: 60 }).notNull().unique(),
    name: varchar("name", { length: 80 }).notNull(),
    parentId: uuid("parent_id").references((): AnyPgColumn => platformCategories.id, {
      onDelete: "restrict",
    }),
    position: integer("position").notNull().default(0),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check("platform_categories_not_own_parent", sql`${t.id} <> ${t.parentId}`)]
);

export type PlatformCategoryRow = typeof platformCategories.$inferSelect;
