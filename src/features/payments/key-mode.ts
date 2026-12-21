import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { shops } from "../../db/schema/index.js";
import type { GatewayCredentials } from "../../ports/payment.js";

export type KeyMode = "sandbox" | "live";

/**
 * Whether a gateway key takes real money. Read from the key itself: Midtrans sandbox server keys
 * start `SB-`, Xendit test keys `xnd_development_`. Anything else counts as live.
 */
export function paymentKeyMode(provider: string, c: GatewayCredentials): KeyMode {
  if (provider === "midtrans") return c.secretKey.startsWith("SB-") ? "sandbox" : "live";
  if (provider === "xendit") return c.secretKey.startsWith("xnd_development_") ? "sandbox" : "live";
  return "live";
}

/** Midtrans Client Keys follow the server key's prefix: `SB-Mid-client-…` in sandbox. */
export const clientKeyMode = (clientKey: string): KeyMode =>
  clientKey.startsWith("SB-") ? "sandbox" : "live";

/** A sandbox shop runs on sandbox keys only; any other shop on live keys only. */
export const keyServesShop = (mode: KeyMode, shop: { isSandbox: boolean }) =>
  shop.isSandbox ? mode === "sandbox" : mode === "live";

export const MESSAGES_KEY_MODE = {
  sandboxShop: "Toko mode uji hanya menerima key sandbox",
  liveShop: "Key sandbox hanya untuk toko mode uji. Pakai key production",
  noSandboxPayment: "Toko uji coba ini belum tersambung ke pembayaran sandbox",
  clientKeyMismatch: "Client key dan server key harus sama-sama sandbox atau sama-sama production",
} as const;

/** The refusal for a key whose mode does not fit the shop, or null when it fits. */
export const keyModeRefusal = (mode: KeyMode, shop: { isSandbox: boolean }): string | null =>
  keyServesShop(mode, shop)
    ? null
    : shop.isSandbox
      ? MESSAGES_KEY_MODE.sandboxShop
      : MESSAGES_KEY_MODE.liveShop;

/** Refuses a key that does not fit the shop's mode (checked before the key is tried). */
export async function assertKeyFitsShop(tx: Db, shopId: string, mode: KeyMode): Promise<void> {
  const [shop] = await tx
    .select({ isSandbox: shops.isSandbox })
    .from(shops)
    .where(eq(shops.id, shopId));
  const refusal = keyModeRefusal(mode, { isSandbox: Boolean(shop?.isSandbox) });
  if (refusal) throw new AppError(422, refusal);
}
