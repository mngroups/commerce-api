import { eq } from "drizzle-orm";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { ledgerEntries, orders, paymentEvents } from "../../../db/schema/index.js";
import type { PaymentGateway, WebhookEvent } from "../../../ports/payment.js";

/** A gateway whose webhook body is already the parsed result. */
const fake: PaymentGateway = {
  method: "xendit",
  async createPayment(input) {
    return { externalRef: input.payable.id, status: "pending" };
  },
  parseWebhook(body) {
    const b = body as Omit<WebhookEvent, "payableId">;
    return { ...b, payableId: b.externalRef };
  },
};

const h = setupApp({}, { gateways: { xendit: fake } });
const store = storeClient(h);

async function placeOrder() {
  await seedShop(h().db, SHOP_A);
  const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
  const cart = await store.newCart();
  await store.add(cart, variant.id, 1);
  const res = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A] });
  return res.json().data.orders[0] as { id: string };
}
const hook = (provider: string, payload: object) =>
  h().app.inject({ method: "POST", url: `/store/v1/payments/webhook/${provider}`, payload });

describe("payment webhook", () => {
  it("confirms a paid order once and ignores duplicate deliveries", async () => {
    const order = await placeOrder();
    const body = { externalRef: order.id, status: "paid", amount: 50000, fee: 2000 };
    const first = await hook("xendit", body);
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toEqual({ duplicate: false });
    const second = await hook("xendit", body);
    expect(second.json().data).toEqual({ duplicate: true });
    expect((await h().db.select().from(orders))[0]?.status).toBe("paid");
    const ledger = await h().db.select().from(ledgerEntries);
    expect(ledger.map((e) => e.type).sort()).toEqual(["gateway_fee", "sale"]);
    expect(await h().db.select().from(paymentEvents)).toHaveLength(1);
  });

  it("records a failed payment without touching the order", async () => {
    const order = await placeOrder();
    await hook("xendit", { externalRef: order.id, status: "failed", amount: 50000 });
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.status).toBe("pending_payment");
  });

  it("refuses a wrong amount and an unknown order", async () => {
    const order = await placeOrder();
    expect(
      (await hook("xendit", { externalRef: order.id, status: "paid", amount: 1 })).statusCode
    ).toBe(422);
    const unknown = {
      externalRef: "00000000-0000-4000-8000-000000000999",
      status: "paid",
      amount: 1,
    };
    expect((await hook("xendit", unknown)).statusCode).toBe(404);
  });

  it("404s an unknown provider and manual transfer (no webhooks)", async () => {
    expect((await hook("nope", {})).statusCode).toBe(404);
    expect((await hook("manual_transfer", {})).statusCode).toBe(404);
  });
});
