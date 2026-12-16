import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { readManifest } from "./issues.js";
import { themesRepository as repo } from "./repository.js";
import type { ThemeIssue } from "./schema.js";

export const MESSAGE_STALE =
  "Tema ini baru saja diimpor orang lain. Periksa file sekali lagi sebelum menyimpan";

export type ImportThemeResult = {
  id: string;
  version: number;
  granted: boolean;
  /** Stores told to re-read their look, because they publish this theme. */
  refreshed: number;
};

export const invalidTheme = (issues: ThemeIssue[]) =>
  new AppError(
    422,
    `Tema tidak valid:\n${issues.map((i) => `- ${i.path || "tema"}: ${i.message}`).join("\n")}`
  );

/**
 * Adds a custom theme, or a new version of one, and optionally lets a shop use it. All or
 * nothing: a refused manifest, an unknown shop or a `baseVersion` that is no longer the newest
 * writes no row. Used by the operator's screen and by `pnpm theme:import`.
 */
export async function importTheme(
  db: Db,
  manifest: unknown,
  opts: { actor: string; grantSlug?: string; baseVersion?: number }
): Promise<ImportThemeResult> {
  const { theme, issues } = readManifest(manifest);
  if (!theme) throw invalidTheme(issues);

  // system: themes belong to the platform, and the stores using one span shops.
  return withSystem(db, async (tx) => {
    // Two imports of one theme take turns, so they cannot pick the same version.
    await repo.lock(tx, theme.id);
    const current = (await repo.versions(tx, theme.id))[0]?.version ?? 0;
    if (opts.baseVersion !== undefined && opts.baseVersion !== current)
      throw new AppError(409, MESSAGE_STALE);
    const version = current + 1;
    await repo.addVersion(tx, {
      themeId: theme.id,
      version,
      manifest: theme,
      createdBy: opts.actor,
    });

    if (opts.grantSlug) {
      const shopId = await repo.shopId(tx, { slug: opts.grantSlug });
      if (!shopId) throw new AppError(404, `Toko "${opts.grantSlug}" tidak ditemukan`);
      await repo.grant(tx, shopId, theme.id, opts.actor);
    }

    const using = await repo.liveShops(tx, theme.id);
    for (const { id: shopId } of using) {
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
