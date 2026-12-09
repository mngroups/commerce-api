import { STOCK_MOVEMENT_TYPES } from "@mono/commerce";
import { z } from "zod";

export const adjustBodySchema = z
  .object({
    variant_id: z.uuid(),
    type: z.enum(["receive", "adjust", "return"]),
    qty: z.number().int().min(-100_000).max(100_000),
    note: z.string().trim().max(255).default(""),
  })
  .refine((b) => b.qty !== 0 && (b.type === "adjust" || b.qty > 0), {
    path: ["qty"],
    message: "Jumlah tidak valid",
  });

export const variantStockSchema = z.object({
  variant_id: z.string(),
  on_hand: z.number(),
  reserved: z.number(),
  available: z.number(),
});

export const movementQuerySchema = z.object({
  variant_id: z.uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(20),
});

export const movementSchema = z.object({
  id: z.string(),
  variant_id: z.string(),
  type: z.enum(STOCK_MOVEMENT_TYPES),
  qty: z.number(),
  channel_id: z.string().nullable(),
  ref_type: z.string().nullable(),
  ref_id: z.string().nullable(),
  actor: z.string(),
  note: z.string(),
  created_at: z.string(),
});
export const movementListSchema = z.object({ items: z.array(movementSchema), total: z.number() });

export type AdjustBody = z.infer<typeof adjustBodySchema>;
export type VariantStock = z.infer<typeof variantStockSchema>;
export type MovementQuery = z.infer<typeof movementQuerySchema>;
