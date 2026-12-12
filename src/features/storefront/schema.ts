import { STOREFRONT_PRESETS, storefrontConfigSchema } from "@mono/commerce";
import { z } from "zod";

export const storefrontSellerViewSchema = z.object({
  draft: storefrontConfigSchema,
  published: storefrontConfigSchema.nullable(),
  published_at: z.string().nullable(),
  allowed_presets: z.array(z.enum(STOREFRONT_PRESETS)),
  all_presets: z.array(z.enum(STOREFRONT_PRESETS)),
  custom_domain_allowed: z.boolean(),
  is_demo: z.boolean(),
});
export type StorefrontSellerView = z.infer<typeof storefrontSellerViewSchema>;
