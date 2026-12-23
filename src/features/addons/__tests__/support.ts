import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import type { Harness } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { addons, shops } from "../../../db/schema/index.js";
import type { GatewayPayment, PaymentGateway, WebhookEvent } from "../../../ports/payment.js";

export const PLATFORM = {
  PLATFORM_XENDIT_SECRET_KEY: "xnd_platform",
  PLATFORM_XENDIT_CALLBACK_TOKEN: "platform-cb-token",
};
export const SELLER = ["shop.addon:manage"];
export const OPERATOR = ["platform:all"];

/** In-memory Xendit for MN's own account; `lose` makes link creation fail. */
export function fakeGateway() {
  const state = {
    creates: [] as { id: string; amount: number }[],
    lose: false,
    expired: [] as string[],
  };
  const gateway: PaymentGateway = {
    method: "xendit",
    async createPayment({ payable, amount }) {
      if (state.lose) throw new AppError(502, "Gagal menghubungi Xendit, coba lagi");
      state.creates.push({ id: payable.id, amount });
      const n = state.creates.length;
      return {
        externalRef: `inv_${n}`,
        redirectUrl: `https://pay.test/inv_${n}`,
        status: "pending",
      } satisfies GatewayPayment;
    },
    async findPayment() {
      return null;
    },
    async expirePayment(_c, ref) {
      state.expired.push(ref);
    },
    parseWebhook: (body) => body as WebhookEvent,
    verifyWebhook: (headers, credentials) =>
      headers["x-callback-token"] === credentials.callbackToken,
  };
  const reset = () => Object.assign(state, { creates: [], lose: false, expired: [] });
  return { gateway, state, reset };
}

/** SHOP_A with a billing email, one product, and the Meta add-on active at 750.000. */
export async function seedBuyable(h: () => Harness) {
  await seedShop(h().db, SHOP_A);
  await h().db.update(shops).set({ billingEmail: "pemilik@toko-a.id" }).where(eq(shops.id, SHOP_A));
  await h()
    .db.update(addons)
    .set({ active: true, price: 750_000 })
    .where(eq(addons.code, "ads-setup-meta"));
  const { product } = await seedProduct(h().db, SHOP_A);
  return { productId: product.id };
}

export const answers = (productId: string, extra: object = {}) => ({
  contact_whatsapp: "0812 3456 7890",
  daily_budget: 100_000,
  product_ids: [productId],
  ...extra,
});
