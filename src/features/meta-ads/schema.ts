import { z } from "zod";

export const metaStatusSchema = z.object({
  available: z.boolean(),
  status: z.enum(["none", "pending_account", "active", "reconnect"]),
  ad_account: z.object({ id: z.string(), name: z.string(), currency: z.string() }).nullable(),
  currency_supported: z.boolean(),
  token_expires_at: z.string().nullable(),
  last_synced_at: z.string().nullable(),
  spend_since: z.string().nullable(),
  last_error: z.string().nullable(),
});
export type MetaStatus = z.infer<typeof metaStatusSchema>;

export const metaConnectSchema = z.object({ url: z.string() });

export const metaAdAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
  currency: z.string(),
  timezone_name: z.string(),
  account_status: z.number(),
});

export const pickAccountBodySchema = z.object({ ad_account_id: z.string().min(1).max(64) });

export const metaCallbackQuerySchema = z.object({
  code: z.string().max(2000).optional(),
  state: z.string().max(2000).optional(),
  error: z.string().max(200).optional(),
});

export const completeBodySchema = z.object({
  code: z.string().min(1).max(2000),
  state: z.string().min(1).max(2000),
});
export const completeResultSchema = z.object({
  result: z.enum(["connected", "pick"]),
  status: metaStatusSchema,
});
