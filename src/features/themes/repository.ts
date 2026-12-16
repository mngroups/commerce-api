import type { ThemeManifest } from "@mono/commerce";
import { and, asc, count, desc, eq, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { shops, shopThemes, storefrontConfigs, themeVersions } from "../../db/schema/index.js";

const published = sql<string | null>`${storefrontConfigs.published} -> 'theme' ->> 'preset'`;
const drafted = sql<string | null>`${storefrontConfigs.draft} -> 'theme' ->> 'preset'`;

/** Queries only. The platform's view of themes spans shops: call these inside withSystem. */
export const themesRepository = {
  /** Until the transaction ends, no one else can add a version of this theme. */
  async lock(tx: Db, themeId: string): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`theme:${themeId}`}))`);
  },

  /** Every version of one theme, newest first. */
  versions(tx: Db, themeId: string) {
    return tx
      .select()
      .from(themeVersions)
      .where(eq(themeVersions.themeId, themeId))
      .orderBy(desc(themeVersions.version));
  },

  /** The newest version of every custom theme, by id. */
  newest(tx: Db) {
    return tx
      .selectDistinctOn([themeVersions.themeId])
      .from(themeVersions)
      .orderBy(asc(themeVersions.themeId), desc(themeVersions.version));
  },

  async addVersion(
    tx: Db,
    row: { themeId: string; version: number; manifest: ThemeManifest; createdBy: string }
  ): Promise<void> {
    await tx.insert(themeVersions).values(row);
  },

  grantCounts(tx: Db) {
    return tx
      .select({ themeId: shopThemes.themeId, n: count() })
      .from(shopThemes)
      .groupBy(shopThemes.themeId);
  },

  liveCounts(tx: Db) {
    return tx
      .select({ themeId: published, n: count() })
      .from(storefrontConfigs)
      .where(isNotNull(published))
      .groupBy(published);
  },

  /** Stores whose published look is this theme, suspended ones included. */
  liveShops(tx: Db, themeId: string) {
    return tx
      .select({ id: shops.id, name: shops.name, slug: shops.slug, status: shops.status })
      .from(storefrontConfigs)
      .innerJoin(shops, eq(shops.id, storefrontConfigs.shopId))
      .where(eq(published, themeId))
      .orderBy(asc(shops.name));
  },

  /** Every shop that may pick the theme, or has it in its draft or published look. */
  shopsOf(tx: Db, themeId: string) {
    return tx
      .select({
        id: shops.id,
        name: shops.name,
        slug: shops.slug,
        grantedBy: shopThemes.grantedBy,
        grantedAt: shopThemes.createdAt,
        published,
        drafted,
      })
      .from(shops)
      .leftJoin(shopThemes, and(eq(shopThemes.shopId, shops.id), eq(shopThemes.themeId, themeId)))
      .leftJoin(storefrontConfigs, eq(storefrontConfigs.shopId, shops.id))
      .where(or(isNotNull(shopThemes.shopId), eq(published, themeId), eq(drafted, themeId)))
      .orderBy(asc(shops.name), asc(shops.slug));
  },

  async shopId(tx: Db, by: { id: string } | { slug: string }): Promise<string | null> {
    const [row] = await tx
      .select({ id: shops.id })
      .from(shops)
      .where("id" in by ? eq(shops.id, by.id) : eq(shops.slug, by.slug));
    return row?.id ?? null;
  },

  async grant(tx: Db, shopId: string, themeId: string, grantedBy: string): Promise<void> {
    await tx.insert(shopThemes).values({ shopId, themeId, grantedBy }).onConflictDoNothing();
  },

  /** Whether there was a grant to take away. */
  async revoke(tx: Db, shopId: string, themeId: string): Promise<boolean> {
    const gone = await tx
      .delete(shopThemes)
      .where(and(eq(shopThemes.shopId, shopId), eq(shopThemes.themeId, themeId)))
      .returning({ shopId: shopThemes.shopId });
    return gone.length > 0;
  },
};
