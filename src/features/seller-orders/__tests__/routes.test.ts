import { eq } from "drizzle-orm";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import {
  ledgerEntries,
  orderRefunds,
  orders,
  shopCustomers,
  shopSubscriptions,
  stockMovements,
  variants,
} from "../../../db/schema/index.js";

const h = setupApp();
const store = storeClient(h);
const VIEW = ["shop.order:view"];
const MANAGE = ["shop.order:view", "shop.order:manage"];
let variantId: string;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await seedSubscription(h().db, SHOP_A, { plan: "tumbuh", override: 100 });
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
});

async function placeOrder(qty = 1, email = "a@x.com") {
  const cart = await store.newCart();
  await store.add(cart, variantId, qty);
  const res = await store.checkout(cart, { expected_total: 50000 * qty, shops: [SHOP_A], email });
  return res.json().data.orders[0] as { id: string; number: string; status_token: string };
}
const post = async (url: string, payload?: object, perms = MANAGE, orgId = SHOP_A) =>
  h().app.inject({ method: "POST", url, headers: await h().as(perms, { orgId }), payload });
const variant = async () =>
  (await h().db.select().from(variants).where(eq(variants.id, variantId)))[0]!;
const DAY = 24 * 3_600_000;

/** Moves a placed order onto the shop's mall channel with a fee snapshot (Task 6 adds the route). */
async function asMallOrder<T extends { id: string }>(order: T, bps: number): Promise<T> {
  const mall = await h().db.query.salesChannels.findFirst({
    where: (c, { and, eq: is }) => and(is(c.shopId, SHOP_A), is(c.type, "mall")),
  });
  await h()
    .db.update(orders)
    .set({ channelId: mall!.id, platformFeeBps: bps })
    .where(eq(orders.id, order.id));
  return order;
}

describe("seller orders", () => {
  it("lists with filters and shows the detail; other shops 404", async () => {
    const order = await placeOrder();
    const headers = await h().as(VIEW);
    const list = await h().app.inject({ url: "/v1/orders", headers });
    expect(list.json().data.total).toBe(1);
    expect(list.json().data.items[0]).toMatchObject({
      number: order.number,
      buyer_name: "Budi Santoso",
      channel: { type: "own_store" },
    });
    const channelId = list.json().data.items[0].channel.id;
    const mall = await h().db.query.salesChannels.findFirst({
      where: (c, { and, eq: is }) => and(is(c.shopId, SHOP_A), is(c.type, "mall")),
    });
    expect(
      (await h().app.inject({ url: `/v1/orders?channel_id=${channelId}`, headers })).json().data
        .total
    ).toBe(1);
    expect(
      (await h().app.inject({ url: `/v1/orders?channel_id=${mall!.id}`, headers })).json().data
        .total
    ).toBe(0);
    expect(
      (await h().app.inject({ url: "/v1/orders?search=budi", headers })).json().data.total
    ).toBe(1);
    expect(
      (await h().app.inject({ url: "/v1/orders?status=paid", headers })).json().data.total
    ).toBe(0);

    const detail = await h().app.inject({ url: `/v1/orders/${order.id}`, headers });
    expect(detail.json().data).toMatchObject({
      address: { recipient: "Budi Santoso", phone: "081234567890" },
      lines: [{ qty: 1, unit_price: 50000 }],
      history: [{ to_status: "pending_payment", source: "buyer" }],
    });
    const other = await h().app.inject({
      url: `/v1/orders/${order.id}`,
      headers: await h().as(VIEW, { orgId: SHOP_B }),
    });
    expect(other.statusCode).toBe(404);
    expect(
      (await post(`/v1/orders/${order.id}/confirm-payment`, undefined, MANAGE, SHOP_B)).statusCode
    ).toBe(404);
  });

  it("confirms payment once: sale, ledger and customer (Review Focus 3)", async () => {
    const order = await placeOrder(2);
    const first = await post(`/v1/orders/${order.id}/confirm-payment`);
    expect(first.statusCode).toBe(200);
    expect(first.json().data.status).toBe("paid");
    const again = await post(`/v1/orders/${order.id}/confirm-payment`);
    expect(again.statusCode).toBe(200);
    const sales = await h().db.select().from(stockMovements).where(eq(stockMovements.type, "sale"));
    expect(sales).toHaveLength(1);
    const ledger = await h().db.select().from(ledgerEntries);
    // An own-store order: no platform fee, whatever the plan's rate.
    expect(ledger.map((e) => [e.type, e.amount])).toEqual([["sale", 100000]]);
    expect(await variant()).toMatchObject({ onHand: 3, reserved: 0 });
    const [customer] = await h().db.select().from(shopCustomers);
    expect(customer).toMatchObject({ orderCount: 1, totalSpent: 100000 });

    expect(first.json().data.payment.channel).toBeNull();
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.paymentChannel).toBeNull();

    const second = await placeOrder(1);
    await post(`/v1/orders/${second.id}/confirm-payment`);
    const [after] = await h().db.select().from(shopCustomers);
    expect(after).toMatchObject({ orderCount: 2, totalSpent: 150000 });
  });

  it("confirms a late transfer within 7 days when stock allows", async () => {
    const order = await placeOrder();
    await h()
      .db.update(orders)
      .set({ paymentExpiresAt: new Date(Date.now() - DAY) })
      .where(eq(orders.id, order.id));
    const { sweepExpired } = await import("../../../jobs/sweep.js");
    await sweepExpired(h().db, new Date());
    const res = await post(`/v1/orders/${order.id}/confirm-payment`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("paid");
    expect(await variant()).toMatchObject({ onHand: 4, reserved: 0 });
  });

  it("refuses a late transfer when the stock is gone, keeping the order expired", async () => {
    const order = await placeOrder();
    await h()
      .db.update(orders)
      .set({ paymentExpiresAt: new Date(Date.now() - DAY) })
      .where(eq(orders.id, order.id));
    const { sweepExpired } = await import("../../../jobs/sweep.js");
    await sweepExpired(h().db, new Date());
    await post("/v1/stock/adjust", { variant_id: variantId, type: "adjust", qty: -5 }, [
      "shop.product:manage",
    ]);
    const res = await post(`/v1/orders/${order.id}/confirm-payment`);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe("Stok habis: kembalikan dana");
    expect((await h().db.select().from(orders))[0]?.status).toBe("expired");
  });

  it("refuses a transfer more than 7 days late", async () => {
    const order = await placeOrder();
    await h()
      .db.update(orders)
      .set({ status: "expired", paymentExpiresAt: new Date(Date.now() - 8 * DAY) })
      .where(eq(orders.id, order.id));
    const res = await post(`/v1/orders/${order.id}/confirm-payment`);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Pesanan sudah kedaluwarsa lebih dari 7 hari");
  });

  it("ships with a tracking number and completes", async () => {
    const order = await placeOrder();
    await post(`/v1/orders/${order.id}/confirm-payment`);
    expect((await post(`/v1/orders/${order.id}/ship`, {})).statusCode).toBe(422);
    const shipped = await post(`/v1/orders/${order.id}/ship`, {
      courier: "JNE",
      tracking_number: "JNE123",
    });
    expect(shipped.json().data).toMatchObject({
      status: "shipped",
      shipment: { courier: "JNE", tracking_number: "JNE123" },
    });
    expect((await post(`/v1/orders/${order.id}/complete`)).json().data.status).toBe("completed");
  });

  it("cancels a pending order by releasing its stock", async () => {
    const order = await placeOrder(2);
    const res = await post(`/v1/orders/${order.id}/cancel`, { reason: "Pembeli minta batal" });
    expect(res.json().data.status).toBe("cancelled");
    expect(await variant()).toMatchObject({ onHand: 5, reserved: 0 });
    expect(await h().db.select().from(ledgerEntries)).toHaveLength(0);
  });

  it("cancels a paid order by returning stock, refunding when asked", async () => {
    const order = await placeOrder(2);
    await post(`/v1/orders/${order.id}/confirm-payment`);
    const res = await post(`/v1/orders/${order.id}/cancel`, {
      reason: "Stok rusak",
      refunded: true,
    });
    expect(res.json().data.status).toBe("cancelled");
    expect(await variant()).toMatchObject({ onHand: 5, reserved: 0 });
    const refund = await h()
      .db.select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.type, "refund"));
    expect(refund.map((e) => e.amount)).toEqual([-100000]);
  });

  it("a mall order pays the rate snapshotted at checkout, not today's plan", async () => {
    const order = await asMallOrder(await placeOrder(2), 100);
    await h()
      .db.update(shopSubscriptions)
      .set({ mallFeeBpsOverride: 300 })
      .where(eq(shopSubscriptions.shopId, SHOP_A));
    await post(`/v1/orders/${order.id}/confirm-payment`);
    const fees = await h()
      .db.select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.type, "platform_fee"));
    expect(fees.map((e) => e.amount)).toEqual([-1000]);
  });

  it("cancelling a paid mall order with a refund reverses its fee", async () => {
    const order = await asMallOrder(await placeOrder(2), 100);
    await post(`/v1/orders/${order.id}/confirm-payment`);
    await post(`/v1/orders/${order.id}/cancel`, { reason: "Stok rusak", refunded: true });
    const rows = await h().db.select().from(ledgerEntries);
    expect(rows.filter((e) => e.type === "refund").map((e) => e.amount)).toEqual([-100000]);
    const fees = rows.filter((e) => e.type === "platform_fee").map((e) => e.amount);
    expect(fees.sort()).toEqual([-1000, 1000]);
  });

  it("cancelling a paid mall order without a refund keeps its fee", async () => {
    const order = await asMallOrder(await placeOrder(1), 100);
    await post(`/v1/orders/${order.id}/confirm-payment`);
    await post(`/v1/orders/${order.id}/cancel`, { reason: "Batal" });
    const fees = await h()
      .db.select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.type, "platform_fee"));
    expect(fees.map((e) => e.amount)).toEqual([-500]);
  });

  it("rotates the buyer's status token", async () => {
    const order = await placeOrder();
    const res = await post(`/v1/orders/${order.id}/status-token/rotate`);
    const token = res.json().data.status_token;
    expect(
      (await h().app.inject({ url: `/store/v1/orders/${order.status_token}` })).statusCode
    ).toBe(404);
    expect((await h().app.inject({ url: `/store/v1/orders/${token}` })).statusCode).toBe(200);
  });

  it("needs the manage permission to change orders", async () => {
    const order = await placeOrder();
    expect((await post(`/v1/orders/${order.id}/confirm-payment`, undefined, VIEW)).statusCode).toBe(
      403
    );
  });

  it("shows the ship deadline, protection and refund on the detail", async () => {
    const order = await placeOrder();
    const detail = async () =>
      (await h().app.inject({ url: `/v1/orders/${order.id}`, headers: await h().as(VIEW) })).json()
        .data;
    expect(await detail()).toMatchObject({
      ship_deadline_at: null,
      buyer_protected: false,
      refund: null,
    });
    const deadline = new Date("2026-12-26T00:00:00Z");
    await h()
      .db.update(orders)
      .set({ buyerProtected: true, shipDeadlineAt: deadline })
      .where(eq(orders.id, order.id));
    await h().db.insert(orderRefunds).values({
      shopId: SHOP_A,
      orderId: order.id,
      amount: 50000,
      provider: "midtrans",
      status: "failed",
      failure: "balance",
    });
    expect(await detail()).toMatchObject({
      ship_deadline_at: deadline.toISOString(),
      buyer_protected: true,
      refund: { status: "failed", amount: 50000, failure: "balance" },
    });
  });
});
