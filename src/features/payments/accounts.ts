import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { type ShopPaymentAccountRow, shopPaymentAccounts } from "../../db/schema/index.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type { GatewayCredentials, GatewayRegistry, PaymentGateway } from "../../ports/payment.js";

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
  values: { shopId: string; provider: string; credentialsEnc: string }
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
 * The gateway a new order of this shop uses: its active account's gateway when that gateway is
 * registered and credentials can be opened (`box`), otherwise manual transfer.
 */
export async function resolveGateway(
  tx: Db,
  shopId: string,
  registry: GatewayRegistry,
  box: SecretBox | null
): Promise<{ gateway: PaymentGateway; accountId: string | null }> {
  const manual = registry.manual_transfer as PaymentGateway;
  if (!box) return { gateway: manual, accountId: null };
  const account = await activeAccount(tx, shopId);
  const gateway = account ? registry[account.provider as PaymentGateway["method"]] : undefined;
  if (!account || !gateway) return { gateway: manual, accountId: null };
  return { gateway, accountId: account.id };
}
