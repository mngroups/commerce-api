import type { PlatformCategory } from "@mono/commerce";
import type { Db } from "../../db/client.js";
import type { PlatformCategoryRow } from "../../db/schema/index.js";
import { platformCategoriesRepository as repo } from "./repository.js";

export const toPlatformCategory = (r: PlatformCategoryRow): PlatformCategory => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  parent_id: r.parentId,
});

/** The mall taxonomy, for sellers picking a category and for the mall's navigation. */
export function createPlatformCategoriesService(db: Db) {
  return {
    async list(): Promise<PlatformCategory[]> {
      return (await repo.active(db)).map(toPlatformCategory);
    },
  };
}

export type PlatformCategoriesService = ReturnType<typeof createPlatformCategoriesService>;
