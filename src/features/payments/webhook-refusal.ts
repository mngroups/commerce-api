import type { ShopPaymentAccountRow } from "../../db/schema/index.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type { GatewayCredentials } from "../../ports/payment.js";

/** Why a webhook was refused, for the log: the gateway's dashboard only says "failed". */
export function refusalReason(p: {
  gateway: unknown;
  account: ShopPaymentAccountRow | null;
  name: string;
  box: SecretBox | null;
  credentials: GatewayCredentials | null;
}): string {
  if (!p.gateway) return "unknown_gateway";
  if (!p.account) return "unknown_account";
  if (p.account.provider !== p.name) return "provider_mismatch";
  if (p.account.status !== "active" && !p.account.credentialsEnc) return "keys_purged";
  if (!p.box || !p.credentials) return "keys_unavailable";
  return "verification_failed";
}

/** Midtrans keys say their environment (`SB-` = sandbox); a test from the other one never verifies. */
export const keyModeOf = (name: string, c: GatewayCredentials) =>
  name === "midtrans" ? (c.secretKey.startsWith("SB-") ? "sandbox" : "production") : undefined;

/** Which fields a refused notification carried, and their types; values only for ids. */
export function notificationShape(body: unknown): Record<string, string> | string {
  if (!body || typeof body !== "object") return typeof body;
  const b = body as Record<string, unknown>;
  const shape: Record<string, string> = {};
  for (const [k, v] of Object.entries(b)) shape[k] = typeof v;
  for (const k of ["order_id", "merchant_id", "status_code", "gross_amount", "external_id"]) {
    if (typeof b[k] === "string") shape[k] = String(b[k]).slice(0, 80);
  }
  return shape;
}
