import type { ThemeManifest } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { themeVersions } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { signPreviewToken } from "../../lib/preview-token.js";
import type { PreviewToken } from "../storefront/schema.js";
import { usable } from "../storefront/themes.js";
import { importTheme, invalidTheme, MESSAGE_STALE } from "./import.js";
import { builtinMessage, readManifest } from "./issues.js";
import { themesRepository as repo } from "./repository.js";
import type {
  PlatformTheme,
  PlatformThemeDetail,
  SavedTheme,
  ThemeCheck,
  ThemeLook,
  ThemePreviewBody,
} from "./schema.js";

export const MESSAGES_THEMES = {
  builtin: builtinMessage,
  stale: MESSAGE_STALE,
  notFound: "Tema tidak ditemukan",
  shopNotFound: "Toko tidak ditemukan",
  unreadable: "Tema ini tidak cocok lagi dengan format terbaru. Impor versi baru",
  previewOff: "Pratinjau belum dikonfigurasi",
} as const;

const PREVIEW_TTL = 900;

const lookOf = (m: ThemeManifest): ThemeLook => ({
  name: m.name,
  description: m.description,
  brand_color: m.brand_color,
  palette: m.tokens.light,
});

function summary(
  row: typeof themeVersions.$inferSelect,
  grants: number,
  live: number
): PlatformTheme {
  const manifest = usable(row.manifest);
  return {
    id: row.themeId,
    version: row.version,
    imported_by: row.createdBy,
    imported_at: row.createdAt.toISOString(),
    look: manifest && lookOf(manifest),
    grants,
    live_shops: live,
  };
}

/** MN operators: custom themes, what they look like on a store, and who may use them. */
export function createPlatformThemesService(
  db: Db,
  opts: { previewSecret?: string; log?: { info(obj: object, msg: string): void } }
) {
  async function detailOf(tx: Db, id: string): Promise<PlatformThemeDetail> {
    const versions = await repo.versions(tx, id);
    const [newest] = versions;
    if (!newest) throw new AppError(404, MESSAGES_THEMES.notFound);
    const shops = (await repo.shopsOf(tx, id)).map((s) => ({
      id: s.id,
      name: s.name,
      slug: s.slug,
      granted_by: s.grantedBy,
      granted_at: s.grantedAt?.toISOString() ?? null,
      live: s.published === id,
      in_draft: s.drafted === id,
    }));
    return {
      ...summary(
        newest,
        shops.filter((s) => s.granted_at).length,
        shops.filter((s) => s.live).length
      ),
      versions: versions.map((v) => ({
        version: v.version,
        imported_by: v.createdBy,
        imported_at: v.createdAt.toISOString(),
      })),
      shops,
    };
  }

  /** Both must exist before a grant is given or taken. */
  async function assertThemeAndShop(tx: Db, id: string, shopId: string): Promise<void> {
    if ((await repo.versions(tx, id)).length === 0)
      throw new AppError(404, MESSAGES_THEMES.notFound);
    await assertShop(tx, shopId);
  }

  async function assertShop(tx: Db, id: string): Promise<void> {
    if (!(await repo.shopId(tx, { id }))) throw new AppError(404, MESSAGES_THEMES.shopNotFound);
  }

  return {
    list(): Promise<PlatformTheme[]> {
      // system: an operator sees every theme and counts the shops behind it
      return withSystem(db, async (tx) => {
        const rows = await repo.newest(tx);
        const grants = new Map((await repo.grantCounts(tx)).map((r) => [r.themeId, r.n]));
        const live = new Map((await repo.liveCounts(tx)).map((r) => [r.themeId, r.n]));
        return rows.map((r) => summary(r, grants.get(r.themeId) ?? 0, live.get(r.themeId) ?? 0));
      });
    },

    detail(id: string): Promise<PlatformThemeDetail> {
      // system: an operator sees every shop that has or uses this theme
      return withSystem(db, (tx) => detailOf(tx, id));
    },

    /** What saving this manifest would do. Writes nothing. */
    async check(manifest: unknown): Promise<ThemeCheck> {
      const { theme, issues } = readManifest(manifest);
      if (!theme) return { theme: null, issues, base_version: 0, live_shops: [] };
      // system: the stores a new version changes span shops
      return withSystem(db, async (tx) => ({
        theme: { id: theme.id, ...lookOf(theme) },
        issues: [],
        base_version: (await repo.versions(tx, theme.id))[0]?.version ?? 0,
        // Buyers cannot open a suspended store, so nothing changes for them there.
        live_shops: (await repo.liveShops(tx, theme.id))
          .filter((s) => s.status === "active")
          .map(({ id, name, slug }) => ({ id, name, slug })),
      }));
    },

    async save(manifest: unknown, baseVersion: number, actor: string): Promise<SavedTheme> {
      const { id, version, refreshed } = await importTheme(db, manifest, { actor, baseVersion });
      return { id, version, refreshed };
    },

    /** A token that shows the shop's published look in this theme, stored or not. */
    async previewToken(body: ThemePreviewBody, now = new Date()): Promise<PreviewToken> {
      const { previewSecret } = opts;
      if (!previewSecret) throw new AppError(503, MESSAGES_THEMES.previewOff);
      // system: an operator previews any shop; the token names the shop
      const theme = await withSystem(db, async (tx) => {
        await assertShop(tx, body.shop_id);
        if ("theme_id" in body) {
          const [newest] = await repo.versions(tx, body.theme_id);
          if (!newest) throw new AppError(404, MESSAGES_THEMES.notFound);
          const stored = usable(newest.manifest);
          if (!stored) throw new AppError(422, MESSAGES_THEMES.unreadable);
          return stored;
        }
        const read = readManifest(body.manifest);
        if (!read.theme) throw invalidTheme(read.issues);
        return read.theme;
      });
      return {
        token: signPreviewToken(previewSecret, body.shop_id, now, PREVIEW_TTL, theme),
        expires_at: new Date(now.getTime() + PREVIEW_TTL * 1000).toISOString(),
      };
    },

    grant(id: string, shopId: string, actor: string): Promise<PlatformThemeDetail> {
      // system: only the platform grants themes; the row names its shop
      return withSystem(db, async (tx) => {
        await assertThemeAndShop(tx, id, shopId);
        await repo.grant(tx, shopId, id, actor);
        return detailOf(tx, id);
      });
    },

    /** The store keeps its look; its seller cannot save another change in this theme. */
    async revoke(id: string, shopId: string, userId: string): Promise<PlatformThemeDetail> {
      // system: only the platform takes themes back; the row names its shop
      const { detail, revoked } = await withSystem(db, async (tx) => {
        await assertThemeAndShop(tx, id, shopId);
        const revoked = await repo.revoke(tx, shopId, id);
        return { detail: await detailOf(tx, id), revoked };
      });
      // The row is gone, so the log is the only record of who did it.
      if (revoked) opts.log?.info({ themeId: id, shopId, userId }, "theme access revoked");
      return detail;
    },
  };
}

export type PlatformThemesService = ReturnType<typeof createPlatformThemesService>;
