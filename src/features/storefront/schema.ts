import { STOREFRONT_PRESETS, storefrontConfigSchema, themeManifestSchema } from "@mono/commerce";
import { z } from "zod";

const themePaletteSchema = themeManifestSchema.shape.tokens.shape.light;

/** A theme as the picker shows it. */
export const themeOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  brand_color: z.string(),
  /** The light palette, for the sample. */
  palette: themePaletteSchema,
  /** In the list, but not in the shop's plan. */
  locked: z.boolean(),
  /** Made for this shop. */
  custom: z.boolean(),
});
export type ThemeOption = z.infer<typeof themeOptionSchema>;

export const storefrontSellerViewSchema = z.object({
  draft: storefrontConfigSchema,
  published: storefrontConfigSchema.nullable(),
  published_at: z.string().nullable(),
  allowed_presets: z.array(z.enum(STOREFRONT_PRESETS)),
  all_presets: z.array(z.enum(STOREFRONT_PRESETS)),
  themes: z.array(themeOptionSchema),
  custom_domain_allowed: z.boolean(),
  is_demo: z.boolean(),
});
export type StorefrontSellerView = z.infer<typeof storefrontSellerViewSchema>;

export const previewTokenSchema = z.object({ token: z.string(), expires_at: z.string() });
export type PreviewToken = z.infer<typeof previewTokenSchema>;
