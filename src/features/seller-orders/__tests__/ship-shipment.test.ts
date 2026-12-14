import { eq } from "drizzle-orm";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { orders, salesChannels, shipmentOrders, shipments } from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { createOrderFromChannel } from "../../orders/service.js";

const h = setupApp();
const store = storeClient(h);
const MANAGE = ["shop.order:view", "shop.order:manage"];
let variantId: string;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_A);
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
});

const post = async (url: string, payload?: object) =>
  h().app.inject({ method: "POST", url, headers: await h().as(MANAGE), payload });

async function paidOrder() {
  const cart = await store.newCart();
  await store.add(cart, variantId, 1);
  const res = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A] });
  const order = res.json().data.orders[0] as { id: string };
  await post(`/v1/orders/${order.id}/confirm-payment`);
  return order;
}
const ship = (id: string) =>
  post(`/v1/orders/${id}/ship`, { courier: "JNE", tracking_number: "JNE123" });

describe("shipping writes a shipment", () => {
  it("shipping an order writes one seller_own shipment", async () => {
    const order = await paidOrder();
    expect((await ship(order.id)).statusCode).toBe(200);
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    const links = await h()
      .db.select()
      .from(shipmentOrders)
      .where(eq(shipmentOrders.orderId, order.id));
    expect(links).toHaveLength(1);
    expect(links[0]?.shopId).toBe(SHOP_A);
    const [s] = await h().db.select().from(shipments);
    expect(s).toMatchObject({
      id: links[0]?.shipmentId,
      operatorShopId: SHOP_A,
      providerKind: "seller_own",
      provider: "JNE",
      service: row?.service,
      trackingNumber: "JNE123",
      status: "picked_up",
      cost: row?.shippingCost,
    });
    expect(row?.trackingNumber).toBe("JNE123");
  });

  it("shipping twice writes no second shipment", async () => {
    const order = await paidOrder();
    await ship(order.id);
    expect((await ship(order.id)).statusCode).toBe(422);
    expect(await h().db.select().from(shipments)).toHaveLength(1);
  });

  it("a marketplace order shipped by the seller writes no shipment", async () => {
    const [shopee] = await h()
      .db.insert(salesChannels)
      .values({ shopId: SHOP_A, type: "shopee", name: "Shopee" })
      .returning();
    const order = await withShop(h().db, SHOP_A, (tx) =>
      createOrderFromChannel(tx, {
        shopId: SHOP_A,
        channelId: shopee!.id,
        externalOrderId: "SHP-1",
        buyerSnapshot: { name: "Pembeli" },
        lines: [{ variantId, qty: 1, unitPrice: 50000 }],
        status: "paid",
        marketplaceFee: 0,
        occurredAt: new Date(),
      })
    );
    const res = await post(`/v1/orders/${order.id}/ship`, { tracking_number: "SPX123" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("shipped");
    expect(await h().db.select().from(shipments)).toHaveLength(0);
  });
});
