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
  /** Cannot be picked: outside the plan, and not in use. */
  locked: z.boolean(),
  /** Not in the plan; still usable while it is the live theme or the draft's. */
  outside_plan: z.boolean(),
  /** The cheapest plan that has it, when it is outside this one. */
  unlocked_by: z.string().nullable(),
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
