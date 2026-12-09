import { rupiahSchema } from "@mono/commerce";
import { z } from "zod";
import { VOUCHER_KINDS } from "../../db/schema/index.js";

const money = z.number().int().min(0).max(1_000_000_000);

const fields = {
  kind: z.enum(VOUCHER_KINDS),
  /** Percent (1–100) or whole rupiah. */
  value: z.number().int().min(1).max(1_000_000_000),
  max_discount: money.nullable(),
  min_spend: money,
  quota: z.number().int().min(1).nullable(),
  per_buyer_limit: z.number().int().min(1).max(100),
  starts_at: z.iso.datetime(),
  ends_at: z.iso.datetime(),
  active: z.boolean(),
};

export const voucherInputSchema = z.object({
  ...fields,
  code: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{3,32}$/, "Kode 3–32 huruf atau angka")
    .transform((c) => c.toUpperCase()),
  max_discount: fields.max_discount.default(null),
  min_spend: fields.min_spend.default(0),
  quota: fields.quota.default(null),
  per_buyer_limit: fields.per_buyer_limit.default(1),
  active: fields.active.default(true),
});

/** No defaults: an absent field stays unchanged. */
export const voucherPatchSchema = z.object(fields).partial();

export const voucherSchema = z.object({
  id: z.string(),
  code: z.string(),
  kind: z.enum(VOUCHER_KINDS),
  value: z.number(),
  max_discount: z.number().nullable(),
  min_spend: z.number(),
  quota: z.number().nullable(),
  per_buyer_limit: z.number(),
  used_count: z.number(),
  starts_at: z.string(),
  ends_at: z.string(),
  active: z.boolean(),
});
export const voucherListSchema = z.object({ items: z.array(voucherSchema), total: z.number() });
export const voucherIdParamsSchema = z.object({ id: z.uuid() });

export const voucherCheckInputSchema = z.object({
  shop_id: z.uuid(),
  code: z.string().trim().min(1).max(32),
  subtotal: rupiahSchema,
});
export const voucherCheckSchema = z.object({
  valid: z.boolean(),
  amount: rupiahSchema,
  message: z.string(),
});

export type VoucherInput = z.infer<typeof voucherInputSchema>;
export type VoucherPatch = z.infer<typeof voucherPatchSchema>;
export type Voucher = z.infer<typeof voucherSchema>;
export type VoucherCheck = z.infer<typeof voucherCheckSchema>;
