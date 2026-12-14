import { and, eq } from "drizzle-orm";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { orderLines, stockMovements, variants } from "../../../db/schema/index.js";
import { releaseReservation } from "../service.js";

const h = setupApp();
const store = storeClient(h);
const MANAGE = ["shop.order:view", "shop.order:manage"];
let variantId: string;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_A);
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 100, price: 50000 })).variant.id;
});

const post = async (url: string, payload?: object) =>
  h().app.inject({ method: "POST", url, headers: await h().as(MANAGE), payload });
const onHand = async () =>
  (await h().db.select().from(variants).where(eq(variants.id, variantId)))[0]!.onHand;
const movement = async (orderId: string, type: "sale" | "return") =>
  (
    await h()
      .db.select()
      .from(stockMovements)
      .where(and(eq(stockMovements.refId, orderId), eq(stockMovements.type, type)))
  ).map((m) => m.qty);

/** Two cartons of 40: the reservation is let go, so confirming has to reserve again. */
async function cartonOrder() {
  const cart = await store.newCart();
  await store.add(cart, variantId, 2);
  const res = await store.checkout(cart, { expected_total: 100000, shops: [SHOP_A] });
  const order = res.json().data.orders[0] as { id: string };
  await releaseReservation(h().db, order.id, "test");
  await h()
    .db.update(orderLines)
    .set({ unit: "dus", unitFactor: 40 })
    .where(eq(orderLines.orderId, order.id));
  return order;
}

describe("order-line stock in base units", () => {
  it("confirming payment re-reserves and sells 80 base units", async () => {
    const order = await cartonOrder();
    expect((await post(`/v1/orders/${order.id}/confirm-payment`)).statusCode).toBe(200);
    expect(await onHand()).toBe(20);
    expect(await movement(order.id, "sale")).toEqual([-80]);
  });

  it("cancelling a paid order returns 80 base units", async () => {
    const order = await cartonOrder();
    await post(`/v1/orders/${order.id}/confirm-payment`);
    await post(`/v1/orders/${order.id}/cancel`, { reason: "Batal" });
    expect(await onHand()).toBe(100);
    expect(await movement(order.id, "return")).toEqual([80]);
  });
});
