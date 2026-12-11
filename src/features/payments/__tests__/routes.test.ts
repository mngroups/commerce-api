import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import {
  ledgerEntries,
  orders,
  paymentEvents,
  shopPaymentAccounts,
} from "../../../db/schema/index.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { PaymentGateway, WebhookEvent } from "../../../ports/payment.js";
import { disconnectActive, insertAccount, sealCredentials } from "../accounts.js";

const KEY = randomBytes(32).toString("base64");
const box = createSecretBox(KEY);

/** Verifies the token like Xendit; the body is already the parsed event (or null). */
const fake: PaymentGateway = {
  method: "xendit",
  async createPayment(input) {
    return {
      externalRef: `inv_${input.payable.id}`,
      redirectUrl: `https://pay.test/${input.payable.id}`,
      status: "pending",
    };
  },
  async findPayment() {
    return null;
  },
  verifyWebhook(headers, credentials) {
    return headers["x-callback-token"] === credentials.callbackToken;
  },
  parseWebhook(body) {
    const b = body as Partial<WebhookEvent>;
    return typeof b.payableId === "string" ? (b as WebhookEvent) : null;
  },
};

const h = setupApp({ PAYMENT_CREDENTIALS_KEY: KEY }, { gateways: { xendit: fake } });
const store = storeClient(h);

const connect = (shopId: string, token: string) =>
  insertAccount(h().db, {
    shopId,
    provider: "xendit",
    credentialsEnc: sealCredentials(box, { secretKey: "xnd", callbackToken: token }),
  });

let account: string;
beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  account = (await connect(SHOP_A, "tok-a")).id;
});

async function placeOrder(shop = SHOP_A) {
  const { variant } = await seedProduct(h().db, shop, { onHand: 5, price: 50000, sku: shop });
  const cart = await store.newCart();
  await store.add(cart, variant.id, 1);
  const res = await store.checkout(cart, { expected_total: 50000, shops: [shop] });
  return res.json().data.orders[0] as { id: string };
}
const paid = (orderId: string, over: Partial<WebhookEvent> = {}) => ({
  payableId: orderId,
  externalRef: `inv_${orderId}`,
  status: "paid",
  amount: 50000,
  fee: 2000,
  ...over,
});
const hook = (payload: object, token = "tok-a", id = account, provider = "xendit") =>
  h().app.inject({
    method: "POST",
    url: `/store/v1/payments/webhook/${provider}/${id}`,
    headers: { "x-callback-token": token },
    payload,
  });
const statusOf = async (id: string) =>
  (await h().db.select().from(orders).where(eq(orders.id, id)))[0]?.status;

describe("payment webhook", () => {
  it("confirms a paid order once and ignores a redelivery", async () => {
    const order = await placeOrder();
    const first = await hook(paid(order.id));
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toEqual({ duplicate: false, ignored: false, refused: false });
    expect((await hook(paid(order.id))).json().data).toEqual({
      duplicate: true,
      ignored: false,
      refused: false,
    });
    expect(await statusOf(order.id)).toBe("paid");
    const ledger = await h().db.select().from(ledgerEntries);
    expect(ledger.map((e) => e.type).sort()).toEqual(["gateway_fee", "sale"]);
    expect(await h().db.select().from(paymentEvents)).toHaveLength(1);
  });

  it("answers 401 and records nothing for a wrong token (Review Focus 1)", async () => {
    const order = await placeOrder();
    const res = await hook(paid(order.id), "tok-wrong");
    expect(res.statusCode).toBe(401);
    expect(res.json().message).toBe("Webhook tidak sah");
    expect(await h().db.select().from(paymentEvents)).toHaveLength(0);
    expect(await statusOf(order.id)).toBe("pending_payment");
  });

  it("answers 401 for an unknown account, a bad id or a provider mismatch", async () => {
    const order = await placeOrder();
    expect(
      (await hook(paid(order.id), "tok-a", "00000000-0000-4000-8000-000000000999")).statusCode
    ).toBe(401);
    expect((await hook(paid(order.id), "tok-a", "not-a-uuid")).statusCode).toBe(401);
    expect((await hook(paid(order.id), "tok-a", account, "manual_transfer")).statusCode).toBe(401);
  });

  it("answers 401 when the account's keys cannot be opened or were purged", async () => {
    const order = await placeOrder();
    await h()
      .db.update(shopPaymentAccounts)
      .set({ credentialsEnc: "v1:AAAA:AAAA:AAAA" })
      .where(eq(shopPaymentAccounts.id, account));
    expect((await hook(paid(order.id))).statusCode).toBe(401);
    await h()
      .db.update(shopPaymentAccounts)
      .set({ credentialsEnc: "" })
      .where(eq(shopPaymentAccounts.id, account));
    expect((await hook(paid(order.id))).statusCode).toBe(401);
  });

  it("a forged event does not block the genuine one", async () => {
    const order = await placeOrder();
    expect((await hook(paid(order.id), "forged")).statusCode).toBe(401);
    expect((await hook(paid(order.id))).json().data.duplicate).toBe(false);
    expect(await statusOf(order.id)).toBe("paid");
  });

  it("ignores a test callback whose external_id is not an order, and records the webhook", async () => {
    const res = await hook({ id: "invoice_123124123", external_id: "invoice_123124123" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ duplicate: false, ignored: true, refused: false });
    const unknown = await hook(paid("00000000-0000-4000-8000-000000000999"));
    expect(unknown.json().data.ignored).toBe(true);
    const [row] = await h()
      .db.select()
      .from(shopPaymentAccounts)
      .where(eq(shopPaymentAccounts.id, account));
    expect(row?.lastWebhookAt).toBeInstanceOf(Date);
    expect(await h().db.select().from(paymentEvents)).toHaveLength(0);
  });

  it("ignores an event for another shop's order", async () => {
    await connect(SHOP_B, "tok-b");
    const orderB = await placeOrder(SHOP_B);
    const res = await hook(paid(orderB.id));
    expect(res.json().data.ignored).toBe(true);
    expect(await statusOf(orderB.id)).toBe("pending_payment");
  });

  it("verifies with the order's disconnected account after the keys were replaced (Review Focus 4)", async () => {
    const order = await placeOrder();
    await disconnectActive(h().db, SHOP_A);
    const next = await connect(SHOP_A, "tok-new");
    // The new account's token does not vouch for an order of the old account.
    expect((await hook(paid(order.id), "tok-new", next.id)).json().data.ignored).toBe(true);
    expect((await hook(paid(order.id), "tok-a", account)).json().data.ignored).toBe(false);
    expect(await statusOf(order.id)).toBe("paid");
  });

  it("keeps a refused payment on record: wrong amount (spec §7)", async () => {
    const order = await placeOrder();
    const res = await hook(paid(order.id, { amount: 1 }));
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ duplicate: false, ignored: false, refused: true });
    expect(await statusOf(order.id)).toBe("pending_payment");
    expect(await h().db.select().from(paymentEvents)).toHaveLength(1);
    expect(await h().db.select().from(ledgerEntries)).toHaveLength(0);
  });

  it("keeps a refused payment on record: paid after the order was cancelled", async () => {
    const order = await placeOrder();
    await h().db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, order.id));
    const res = await hook(paid(order.id));
    expect(res.statusCode).toBe(200);
    expect(res.json().data.refused).toBe(true);
    expect(await statusOf(order.id)).toBe("cancelled");
    const [event] = await h().db.select().from(paymentEvents);
    expect(event).toMatchObject({ event: "paid", externalRef: `inv_${order.id}` });
    expect((await hook(paid(order.id))).json().data.duplicate).toBe(true);
  });

  it("records an expired event without touching the order", async () => {
    const order = await placeOrder();
    const res = await hook(paid(order.id, { status: "expired" }));
    expect(res.json().data).toEqual({ duplicate: false, ignored: false, refused: false });
    expect(await h().db.select().from(paymentEvents)).toHaveLength(1);
    expect(await statusOf(order.id)).toBe("pending_payment");
  });
});
