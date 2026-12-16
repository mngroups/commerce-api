import { themeIdSchema } from "@mono/commerce";
import { z } from "zod";
import { themeOptionSchema } from "../storefront/schema.js";

/** What a theme looks like at a glance: the picker's fields, without a shop's rights to it. */
const themeLookSchema = themeOptionSchema.pick({
  name: true,
  description: true,
  brand_color: true,
  palette: true,
});
export type ThemeLook = z.infer<typeof themeLookSchema>;

const shopRefSchema = z.object({ id: z.string(), name: z.string(), slug: z.string() });

export const themeIssueSchema = z.object({
  /** The field, as `tokens.light.text`; empty for the whole file. */
  path: z.string(),
  message: z.string(),
});
export type ThemeIssue = z.infer<typeof themeIssueSchema>;

const manifestField = z.unknown().describe("A theme manifest, checked by the API");

export const checkThemeBodySchema = z.object({ manifest: manifestField });
export const themeCheckSchema = z.object({
  /** Null when the manifest has issues. */
  theme: themeLookSchema.extend({ id: z.string() }).nullable(),
  issues: z.array(themeIssueSchema),
  /** The version live now; 0 for a new theme. Saving sends it back. */
  base_version: z.number(),
  /** Stores whose buyers see this theme, so a new version changes them at once. */
  live_shops: z.array(shopRefSchema),
});
export type ThemeCheck = z.infer<typeof themeCheckSchema>;

export const saveThemeBodySchema = z.object({
  manifest: manifestField,
  base_version: z.number().int().min(0),
});
export const savedThemeSchema = z.object({
  id: z.string(),
  version: z.number(),
  refreshed: z.number(),
});
export type SavedTheme = z.infer<typeof savedThemeSchema>;

export const themePreviewBodySchema = z.union([
  z.strictObject({ shop_id: z.uuid(), theme_id: themeIdSchema }),
  z.strictObject({ shop_id: z.uuid(), manifest: manifestField }),
]);
export type ThemePreviewBody = z.infer<typeof themePreviewBodySchema>;

export const platformThemeSchema = z.object({
  id: z.string(),
  version: z.number(),
  imported_by: z.string(),
  imported_at: z.string(),
  /** Null when the stored manifest no longer fits the schema: stores show Segar instead. */
  look: themeLookSchema.nullable(),
  /** Shops that may pick it. */
  grants: z.number(),
  /** Stores whose buyers see it. */
  live_shops: z.number(),
});
export type PlatformTheme = z.infer<typeof platformThemeSchema>;
export const platformThemeListSchema = z.object({ items: z.array(platformThemeSchema) });

export const platformThemeDetailSchema = platformThemeSchema.extend({
  versions: z.array(
    z.object({ version: z.number(), imported_by: z.string(), imported_at: z.string() })
  ),
  /** Every shop that may pick the theme or still uses it. */
  shops: z.array(
    shopRefSchema.extend({
      /** Null when access was taken away while the shop uses it. */
      granted_by: z.string().nullable(),
      granted_at: z.string().nullable(),
      live: z.boolean(),
      in_draft: z.boolean(),
    })
  ),
});
export type PlatformThemeDetail = z.infer<typeof platformThemeDetailSchema>;

export const themeParamsSchema = z.object({ id: themeIdSchema });
export const themeShopParamsSchema = themeParamsSchema.extend({ shopId: z.uuid() });
