import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { type ShopPaymentAccountRow, shops } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type { GatewayRegistry } from "../../ports/payment.js";
import { inTrial } from "../protection/trial.js";
import { activeAccount, disconnectActive, insertAccount, sealCredentials } from "./accounts.js";
import { MESSAGES_PAYMENTS } from "./ensure.js";
import { assertKeyFitsShop, clientKeyMode, MESSAGES_KEY_MODE, paymentKeyMode } from "./key-mode.js";

export type PaymentProvider = "xendit" | "midtrans";

export type PaymentAccountView = {
  provider: PaymentProvider;
  status: "active";
  connected_at: string;
  last_webhook_at: string | null;
  webhook_url: string;
  client_key: string | null;
};

export type ConnectBody =
  | { provider: "xendit"; secret_key: string; callback_token: string }
  | { provider: "midtrans"; server_key: string; signature_key: string; client_key: string };

/** Midtrans: the server key calls the API, the Signature Secret Key verifies notifications. */
const credentialsOfBody = (body: ConnectBody) =>
  body.provider === "midtrans"
    ? { secretKey: body.server_key, callbackToken: body.signature_key }
    : { secretKey: body.secret_key, callbackToken: body.callback_token };

/**
 * A new shop's buyers are refunded automatically, so while in masa awal it may only connect a
 * gateway that can. Sandbox shops take no real money.
 */
async function assertNotInTrial(tx: Db, shopId: string): Promise<void> {
  const [shop] = await tx
    .select({ trialGraduatedAt: shops.trialGraduatedAt, isSandbox: shops.isSandbox })
    .from(shops)
    .where(eq(shops.id, shopId));
  if (shop && inTrial(shop) && !shop.isSandbox) {
    throw new AppError(422, MESSAGES_PAYMENTS.trialNeedsRefunds);
  }
}

/** A seller connects, views and disconnects the shop's own gateway account (spec §5). */
export function createPaymentAccountService(
  db: Db,
  deps: { gateways: GatewayRegistry; box: SecretBox | null }
) {
  function boxOrFail(): SecretBox {
    if (!deps.box) throw new AppError(503, MESSAGES_PAYMENTS.unavailable);
    return deps.box;
  }

  const view = (row: ShopPaymentAccountRow, base: string): PaymentAccountView => ({
    provider: row.provider as PaymentProvider,
    status: "active",
    connected_at: row.createdAt.toISOString(),
    last_webhook_at: row.lastWebhookAt?.toISOString() ?? null,
    webhook_url: `${base.replace(/\/+$/, "")}/store/v1/payments/webhook/${row.provider}/${row.id}`,
    client_key: row.clientKey,
  });

  return {
    async get(caller: ShopCaller, base: string): Promise<PaymentAccountView | null> {
      boxOrFail();
      const row = await withShop(db, caller.shopId, (tx) => activeAccount(tx, caller.shopId));
      return row ? view(row, base) : null;
    },

    /** Tests the keys with the gateway first; then the new account replaces the active one. */
    async connect(
      caller: ShopCaller,
      body: ConnectBody,
      base: string
    ): Promise<PaymentAccountView> {
      const box = boxOrFail();
      const gateway = deps.gateways[body.provider];
      if (!gateway) throw new AppError(503, MESSAGES_PAYMENTS.unavailable);
      const credentials = credentialsOfBody(body);
      const clientKey = body.provider === "midtrans" ? body.client_key : null;
      if (clientKey && clientKeyMode(clientKey) !== paymentKeyMode(body.provider, credentials)) {
        throw new AppError(422, MESSAGES_KEY_MODE.clientKeyMismatch);
      }
      await withShop(db, caller.shopId, async (tx) => {
        await assertKeyFitsShop(tx, caller.shopId, paymentKeyMode(body.provider, credentials));
        if (!gateway.refund) await assertNotInTrial(tx, caller.shopId);
      });
      await gateway.testCredentials?.(credentials);
      const row = await withShop(db, caller.shopId, async (tx) => {
        await disconnectActive(tx, caller.shopId);
        return insertAccount(tx, {
          shopId: caller.shopId,
          provider: body.provider,
          credentialsEnc: sealCredentials(box, credentials),
          clientKey,
        });
      });
      return view(row, base);
    },

    /** New checkouts use manual transfer; pending gateway orders keep their account. */
    async disconnect(caller: ShopCaller): Promise<null> {
      boxOrFail();
      await withShop(db, caller.shopId, (tx) => disconnectActive(tx, caller.shopId));
      return null;
    },
  };
}

export type PaymentAccountService = ReturnType<typeof createPaymentAccountService>;
