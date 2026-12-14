import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type PlatformCategoryRow, platformCategories } from "../../db/schema/index.js";

/** Queries only. `platform_categories` is platform-wide (no RLS). */
export const platformCategoriesRepository = {
  /** Active rows, roots first, then by position and name. */
  active(tx: Db): Promise<PlatformCategoryRow[]> {
    return tx
      .select()
      .from(platformCategories)
      .where(eq(platformCategories.active, true))
      .orderBy(
        sql`${platformCategories.parentId} is not null`,
        asc(platformCategories.position),
        asc(platformCategories.name)
      );
  },
};
