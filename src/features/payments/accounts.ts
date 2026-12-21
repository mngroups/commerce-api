import { AppError } from "@mono/server-kit";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type ShopPaymentAccountRow, shopPaymentAccounts } from "../../db/schema/index.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type { GatewayCredentials, GatewayRegistry, PaymentGateway } from "../../ports/payment.js";
import { keyServesShop, MESSAGES_KEY_MODE, paymentKeyMode } from "./key-mode.js";

/** The shop's connected gateway account, if any. */
export async function activeAccount(tx: Db, shopId: string): Promise<ShopPaymentAccountRow | null> {
  const [row] = await tx
    .select()
    .from(shopPaymentAccounts)
    .where(and(eq(shopPaymentAccounts.shopId, shopId), eq(shopPaymentAccounts.status, "active")));
  return row ?? null;
}

export async function accountById(tx: Db, id: string): Promise<ShopPaymentAccountRow | null> {
  const [row] = await tx.select().from(shopPaymentAccounts).where(eq(shopPaymentAccounts.id, id));
  return row ?? null;
}

export async function insertAccount(
  tx: Db,
  values: { shopId: string; provider: string; credentialsEnc: string; clientKey?: string | null }
): Promise<ShopPaymentAccountRow> {
  const [row] = await tx.insert(shopPaymentAccounts).values(values).returning();
  return row as ShopPaymentAccountRow;
}

export async function disconnectActive(tx: Db, shopId: string): Promise<void> {
  await tx
    .update(shopPaymentAccounts)
    .set({ status: "disconnected" })
    .where(and(eq(shopPaymentAccounts.shopId, shopId), eq(shopPaymentAccounts.status, "active")));
}

export async function touchWebhook(tx: Db, id: string, at: Date): Promise<void> {
  await tx
    .update(shopPaymentAccounts)
    .set({ lastWebhookAt: at })
    .where(eq(shopPaymentAccounts.id, id));
}

export function sealCredentials(box: SecretBox, credentials: GatewayCredentials): string {
  return box.seal(JSON.stringify(credentials));
}

/** Throws when the keys were purged (`""`) or cannot be opened. */
export function credentialsOf(box: SecretBox, row: ShopPaymentAccountRow): GatewayCredentials {
  return JSON.parse(box.open(row.credentialsEnc)) as GatewayCredentials;
}

/**
 * The shop's active account when it may take this shop's orders: its gateway is registered, its
 * keys open (`box`), and their mode fits the shop (sandbox keys only in a sandbox shop).
 */
export async function servingPaymentAccount(
  tx: Db,
  shop: { id: string; isSandbox: boolean },
  registry: GatewayRegistry,
  box: SecretBox | null
): Promise<{ gateway: PaymentGateway; account: ShopPaymentAccountRow } | null> {
  if (!box) return null;
  const account = await activeAccount(tx, shop.id);
  const gateway = account ? registry[account.provider as PaymentGateway["method"]] : undefined;
  if (!account || !gateway || !account.credentialsEnc) return null;
  let credentials: GatewayCredentials;
  try {
    credentials = credentialsOf(box, account);
  } catch {
    return null;
  }
  return keyServesShop(paymentKeyMode(account.provider, credentials), shop)
    ? { gateway, account }
    : null;
}

/**
 * The gateway a new order of this shop uses: its serving account's gateway, otherwise manual
 * transfer. A sandbox shop never falls back to manual transfer: its buyers must not send real
 * money, so without a sandbox account it takes no orders.
 */
export async function resolveGateway(
  tx: Db,
  shop: { id: string; isSandbox: boolean },
  registry: GatewayRegistry,
  box: SecretBox | null
): Promise<{ gateway: PaymentGateway; accountId: string | null }> {
  const serving = await servingPaymentAccount(tx, shop, registry, box);
  if (serving) return { gateway: serving.gateway, accountId: serving.account.id };
  if (shop.isSandbox) throw new AppError(422, MESSAGES_KEY_MODE.noSandboxPayment);
  return { gateway: registry.manual_transfer as PaymentGateway, accountId: null };
}
