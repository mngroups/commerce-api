import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  seedPlatformCategory,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { orders, products } from "../../../db/schema/index.js";
import { withSystem } from "../../../db/with-shop.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { PaymentGateway, WebhookEvent } from "../../../ports/payment.js";
import { insertAccount, sealCredentials } from "../../payments/accounts.js";
import { freezeShop } from "../freeze.js";
import { MESSAGES_PROTECTION } from "../rules.js";

const KEY = randomBytes(32).toString("base64");
const box = createSecretBox(KEY);
const SECRET = "m".repeat(40);
const MALL = { "x-mall-client": SECRET };
let down = false;
const gateway: PaymentGateway = {
  method: "xendit",
  async createPayment({ payable }) {
    if (down) throw new Error("gateway down");
    return {
      externalRef: `inv_${payable.id}`,
      redirectUrl: `https://pay.test/${payable.id}`,
      status: "pending",
    };
  },
  async findPayment() {
    return null;
  },
  verifyWebhook: () => true,
  parseWebhook: (body) => body as WebhookEvent,
};
const h = setupApp(
  {
    PAYMENT_CREDENTIALS_KEY: KEY,
    MALL_CLIENT_SECRETS: SECRET,
    PLATFORM_HOST_SUFFIX: ".omza.mngroup.id",
  },
  { gateways: { xendit: gateway } }
);
const store = storeClient(h);
let account: string;

beforeEach(async () => {
  down = false;
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
  account = (
    await insertAccount(h().db, {
      shopId: SHOP_A,
      provider: "xendit",
      credentialsEnc: sealCredentials(box, { secretKey: "xnd_test", callbackToken: "cb" }),
    })
  ).id;
});

const freeze = () =>
  withSystem(h().db, (tx) =>
    freezeShop(tx, { shopId: SHOP_A, reason: "operator", actor: "op-1", now: new Date() })
  );

async function listed(slug: string) {
  const { product, variant } = await seedProduct(h().db, SHOP_A, {
    slug,
    onHand: 9,
    price: 50000,
    sku: slug,
  });
  await h()
    .db.update(products)
    .set({ platformCategoryId: await seedPlatformCategory(h().db) })
    .where(eq(products.id, product.id));
  return variant.id;
}

async function checkout(variant: string, url?: string) {
  const cart = await store.newCart();
  await store.add(cart, variant, 1);
  return store.checkout(cart, {
    expected_total: 50000,
    shops: [SHOP_A],
    url,
    headers: url ? MALL : undefined,
  });
}

const placed = async (variant: string) =>
  (await checkout(variant)).json().data.orders[0] as { id: string; status_token: string };

describe("a frozen shop", () => {
  it("refuses checkout but keeps its storefront and order pages", async () => {
    const variant = await listed("kaos");
    const order = await placed(variant);
    await freeze();
    const res = await checkout(variant);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_PROTECTION.frozen);
    const mall = await checkout(variant, "/store/v1/mall/checkout");
    expect(mall.statusCode).toBe(409);
    const view = await h().app.inject({
      url: "/store/v1/storefront",
      headers: { "x-shop-host": "toko-a.omza.mngroup.id" },
    });
    expect(view.json().data.shop.orders_frozen).toBe(true);
    const page = await h().app.inject({ url: `/store/v1/orders/${order.status_token}` });
    expect(page.statusCode).toBe(200);
  });

  it("gives no new payment link, but a paid webhook still confirms an order with one", async () => {
    const variant = await listed("kaos");
    down = true;
    const unlinked = await placed(variant);
    down = false;
    const linked = await placed(await listed("topi"));
    await freeze();
    const res = await h().app.inject({
      method: "POST",
      url: `/store/v1/orders/${unlinked.status_token}/pay`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_PROTECTION.frozen);
    const again = await h().app.inject({
      method: "POST",
      url: `/store/v1/orders/${linked.status_token}/pay`,
    });
    expect(again.statusCode).toBe(200);
    const hook = await h().app.inject({
      method: "POST",
      url: `/store/v1/payments/webhook/xendit/${account}`,
      headers: { "x-callback-token": "cb" },
      payload: {
        payableId: linked.id,
        externalRef: `inv_${linked.id}`,
        status: "paid",
        amount: 50000,
        fee: 0,
      },
    });
    expect(hook.statusCode).toBe(200);
    const [row] = await h().db.select().from(orders).where(eq(orders.id, linked.id));
    expect(row?.status).toBe("paid");
  });

  it("is hidden from the mall", async () => {
    await listed("kaos");
    const names = async () =>
      (
        (await h().app.inject({ url: "/store/v1/mall/products", headers: MALL })).json().data
          .items as { slug: string }[]
      ).map((p) => p.slug);
    expect(await names()).toEqual(["kaos"]);
    await freeze();
    expect(await names()).toEqual([]);
  });
});
