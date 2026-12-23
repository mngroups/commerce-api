import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { seedOrder, seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { ledgerEntries, orderRefunds, orders } from "../../../db/schema/index.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { PaymentGateway } from "../../../ports/payment.js";
import { insertAccount } from "../../payments/accounts.js";
import { createRefundHandler } from "../../refunds/service.js";

const KEY = randomBytes(32).toString("base64");
const box = createSecretBox(KEY);
const refundCalls: { refundId: string }[] = [];
const gateway = {
  method: "midtrans",
  refund: async (_c: unknown, p: { refundId: string }) => {
    refundCalls.push(p);
    return { status: "succeeded", gatewayRef: p.refundId };
  },
} as unknown as PaymentGateway;
const h = setupApp({ PAYMENT_CREDENTIALS_KEY: KEY }, { gateways: { midtrans: gateway } });
const MANAGE = ["shop.order:view", "shop.order:manage"];

beforeEach(async () => {
  refundCalls.length = 0;
  await seedShop(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_A);
  await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
});

async function paidOrder(over: Partial<typeof orders.$inferInsert>) {
  const account = await insertAccount(h().db, {
    shopId: SHOP_A,
    provider: "midtrans",
    credentialsEnc: box.seal(JSON.stringify({ server_key: "k" })),
  });
  const base = await seedOrder(h().db, SHOP_A, "OMZ-9");
  await h()
    .db.update(orders)
    .set({
      status: "paid",
      total: 50000,
      subtotal: 50000,
      paymentMethod: "midtrans",
      paymentChannel: "gopay",
      paymentAccountId: account.id,
      paymentRef: "OMZ-9",
      ...over,
    })
    .where(eq(orders.id, base.id));
  return base.id;
}
const cancel = async (id: string, refunded: boolean) =>
  h().app.inject({
    method: "POST",
    url: `/v1/orders/${id}/cancel`,
    headers: await h().as(MANAGE),
    payload: { refunded, reason: "stok habis" },
  });
const ledger = async () =>
  (await h().db.select().from(ledgerEntries).where(eq(ledgerEntries.type, "refund"))).map(
    (e) => e.amount
  );

it("the seller cancelling a protected paid order refunds through the gateway, not just the ledger", async () => {
  const id = await paidOrder({ buyerProtected: true });
  expect((await cancel(id, false)).statusCode).toBe(200);
  const [refund] = await h().db.select().from(orderRefunds);
  expect(refund?.status).toBe("requested");
  expect(await ledger()).toEqual([]);
  const handler = createRefundHandler({ gateways: { midtrans: gateway }, box });
  await handler({ refund_id: refund!.id }, { shopId: SHOP_A, tx: h().db });
  expect(refundCalls).toHaveLength(1);
  expect(await ledger()).toEqual([-50000]);
  const [order] = await h().db.select().from(orders).where(eq(orders.id, id));
  expect(order?.deadlineMissedAt).toBeNull();
});

it("refunded: true on a protected order still posts the ledger refund only once", async () => {
  const id = await paidOrder({ buyerProtected: true });
  await cancel(id, true);
  expect(await ledger()).toEqual([]);
  expect(await h().db.select().from(orderRefunds)).toHaveLength(1);
});

it("an unprotected order keeps today's behaviour: one ledger refund, no refund row", async () => {
  const id = await paidOrder({ buyerProtected: false });
  expect((await cancel(id, true)).statusCode).toBe(200);
  expect(await ledger()).toEqual([-50000]);
  expect(await h().db.select().from(orderRefunds)).toHaveLength(0);
});
