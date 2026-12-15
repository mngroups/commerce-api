import { themeManifestSchema } from "@mono/commerce";
import { eq, max, sql } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { shops, shopThemes, storefrontConfigs, themeVersions } from "../src/db/schema/index.js";
import { withSystem } from "../src/db/with-shop.js";
import { isBuiltin } from "../src/features/storefront/themes.js";
import { enqueue } from "../src/jobs/outbox.js";

export type ImportThemeResult = {
  id: string;
  version: number;
  granted: boolean;
  /** Stores told to re-read their look, because they publish this theme. */
  refreshed: number;
};

/**
 * Adds a custom theme, or a new version of one, and optionally lets a shop use it. All or
 * nothing: a refused manifest or an unknown shop writes no row.
 */
export async function importTheme(
  db: Db,
  manifest: unknown,
  opts: { actor: string; grantSlug?: string }
): Promise<ImportThemeResult> {
  const parsed = themeManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `- ${i.path.join(".") || "tema"}: ${i.message}`);
    throw new Error(`Tema tidak valid:\n${lines.join("\n")}`);
  }
  const theme = parsed.data;
  if (isBuiltin(theme.id)) throw new Error(`"${theme.id}" adalah tema bawaan, pakai id lain`);

  // system: themes belong to the platform, and the stores using one span shops.
  return withSystem(db, async (tx) => {
    // Two imports of one theme take turns, so they cannot pick the same version.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`theme:${theme.id}`}))`);
    const [last] = await tx
      .select({ version: max(themeVersions.version) })
      .from(themeVersions)
      .where(eq(themeVersions.themeId, theme.id));
    const version = (last?.version ?? 0) + 1;
    await tx
      .insert(themeVersions)
      .values({ themeId: theme.id, version, manifest: theme, createdBy: opts.actor });

    if (opts.grantSlug) {
      const [shop] = await tx
        .select({ id: shops.id })
        .from(shops)
        .where(eq(shops.slug, opts.grantSlug));
      if (!shop) throw new Error(`Toko "${opts.grantSlug}" tidak ditemukan`);
      await tx
        .insert(shopThemes)
        .values({ shopId: shop.id, themeId: theme.id, grantedBy: opts.actor })
        .onConflictDoNothing();
    }

    const using = await tx
      .select({ shopId: storefrontConfigs.shopId })
      .from(storefrontConfigs)
      .where(sql`${storefrontConfigs.published} -> 'theme' ->> 'preset' = ${theme.id}`);
    for (const { shopId } of using) {
      await enqueue(tx, { shopId, topic: "storefront.changed", payload: { tags: ["config"] } });
    }
    return {
      id: theme.id,
      version,
      granted: Boolean(opts.grantSlug),
      refreshed: using.length,
    };
  });
}
