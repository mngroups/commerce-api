import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { enableCod, placeCod } from "../../../__tests__/cod.js";
import { courierEnv } from "../../../__tests__/couriers.js";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  ledgerEntries,
  orders,
  outbox,
  salesChannels,
  shopCustomers,
  shops,
  stockMovements,
  variants,
} from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import type { CourierOrder } from "../../../ports/courier.js";
import { shipmentsRepository } from "../../shipments/repository.js";
import { activeShippingAccount } from "../accounts.js";
import { applyCourierOrder } from "../apply.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());

const h = setupApp(courierEnv(fake));
const MANAGE = ["shop.order:view", "shop.order:manage"];
let variantId: string;
let orderId: string;
let shipmentId: string;
let clock: number;

const post = async (url: string) =>
  h().app.inject({ method: "POST", url, headers: await h().as(MANAGE, { orgId: SHOP_A }) });

/** A COD order of 3 × 50.000 by JNE (18.500), accepted and booked, not answered yet. */
beforeEach(async () => {
  fake.reset();
  clock = Date.now();
  await seedShop(h().db, SHOP_A);
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
  await enableCod(h);
  orderId = (await placeCod(h, { variantId, price: 50000, qty: 3 })).id;
  expect((await post(`/v1/orders/${orderId}/accept`)).statusCode).toBe(200);
  shipmentId = await withShop(h().db, SHOP_A, async (tx) => {
    const account = await activeShippingAccount(tx, SHOP_A);
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId));
    const row = await shipmentsRepository.insertBooking(tx, {
      order: order!,
      accountId: account!.id,
      courierCode: "jne",
      serviceCode: "reg",
      cost: 0,
      codAmount: 168500,
    });
    return row.id;
  });
});

const apply = (status: string, over: Partial<CourierOrder> = {}) => {
  clock += 1000;
  return withShop(h().db, SHOP_A, (tx) =>
    applyCourierOrder(tx, {
      shipmentId,
      fetchedAt: new Date(clock),
      answer: {
        id: "bts-1",
        referenceId: shipmentId,
        status,
        trackingNumber: "WYB-1",
        trackingUrl: "https://track.biteship.test/1",
        // As Biteship answers a COD order: the fee in every answer, and in the price.
        price: 18500 + 6740,
        codFee: 6740,
        ...over,
      },
    })
  );
};
const ledger = () => h().db.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, orderId));
const types = async () => (await ledger()).map((e) => e.type);
const byType = async () => Object.fromEntries((await ledger()).map((e) => [e.type, e.amount]));
const order = async () => (await h().db.select().from(orders).where(eq(orders.id, orderId)))[0]!;
const customer = async () => (await h().db.select().from(shopCustomers))[0];

describe("COD income", () => {
  it("posts the courier cost without the COD fee, which Biteship counts in its price", async () => {
    await apply("picked");
    expect(await byType()).toEqual({ courier_cost: -18500 });
    await apply("delivered");
    expect(await byType()).toMatchObject({ courier_cost: -18500, cod_fee: -6740 });
  });

  it("posts income once, at delivery", async () => {
    await apply("picked");
    expect(await types()).toEqual(["courier_cost"]);
    expect((await order()).paidAt).toBeNull();
    await apply("delivered");
    await apply("delivered");
    expect(await byType()).toEqual({
      courier_cost: -18500,
      sale: 150000,
      shipping_fee: 18500,
      cod_fee: -6740,
    });
    expect(await types()).toHaveLength(4);
    expect(await order()).toMatchObject({ status: "completed", paidAt: expect.any(Date) });
    expect(await customer()).toMatchObject({ orderCount: 1, totalSpent: 168500 });
  });

  it("posts everything when Biteship jumps from pending to delivered", async () => {
    await apply("confirmed");
    await apply("delivered");
    expect(await byType()).toEqual({
      courier_cost: -18500,
      sale: 150000,
      shipping_fee: 18500,
      cod_fee: -6740,
    });
    expect((await order()).status).toBe("completed");
  });

  it("has no income for a refused parcel, and the stock comes back once", async () => {
    await apply("picked");
    await apply("return_in_transit");
    await apply("returned");
    expect((await order()).status).toBe("returning");
    expect((await post(`/v1/orders/${orderId}/received`)).statusCode).toBe(200);
    expect((await post(`/v1/orders/${orderId}/received`)).statusCode).toBe(422);
    expect(await types()).toEqual(["courier_cost"]);
    const back = await h()
      .db.select()
      .from(stockMovements)
      .where(eq(stockMovements.type, "return"));
    expect(back).toHaveLength(1);
    const [v] = await h().db.select().from(variants).where(eq(variants.id, variantId));
    expect(v?.onHand).toBe(5);
    expect(await customer()).toBeUndefined();
  });

  it("charges the mall fee on a delivered mall order", async () => {
    const [mall] = await h().db.select().from(salesChannels).where(eq(salesChannels.type, "mall"));
    await h()
      .db.update(orders)
      .set({ channelId: mall!.id, platformFeeBps: 100 })
      .where(eq(orders.id, orderId));
    await apply("delivered");
    expect((await byType()).platform_fee).toBe(-1685);
  });

  it("does not let the seller complete a COD order by hand", async () => {
    await apply("picked");
    expect((await order()).status).toBe("shipped");
    const res = await post(`/v1/orders/${orderId}/complete`);
    expect(res.statusCode).toBe(422);
    expect(await types()).toEqual(["courier_cost"]);
  });

  it("does not offer a refund on a returned COD order", async () => {
    await apply("picked");
    await apply("return_in_transit");
    await post(`/v1/orders/${orderId}/received`);
    expect((await order()).status).toBe("returned");
    expect((await post(`/v1/orders/${orderId}/refund`)).statusCode).toBe(422);
    expect(await types()).toEqual(["courier_cost"]);
  });
});

describe("COD server events", () => {
  const jobs = async () =>
    (await h().db.select().from(outbox).where(eq(outbox.topic, "server_event.send"))).map(
      (r) => r.payload
    );
  const configure = () =>
    h()
      .db.update(shops)
      .set({
        marketing: {
          meta_pixel_id: "1234567890",
          tiktok_pixel_id: "C1A2B3C4D5E6F7G8H9I0",
          meta_test_event_code: null,
        },
        marketingSecrets: { meta_capi_token: "sealed-meta", tiktok_events_token: "sealed-tiktok" },
      })
      .where(eq(shops.id, SHOP_A));

  it("queues one job per provider when the cash is collected, and never again", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await configure();
    await apply("picked");
    expect(await jobs()).toEqual([]);
    await apply("delivered");
    await apply("delivered");
    expect(await jobs()).toEqual([
      { provider: "meta", order_id: orderId },
      { provider: "tiktok", order_id: orderId },
    ]);
    expect(await order()).toMatchObject({
      paidAt: expect.any(Date),
      serverEventsQueuedAt: expect.any(Date),
    });
  });

  it("queues nothing on a plan without server events", async () => {
    await configure();
    await apply("delivered");
    expect((await order()).status).toBe("completed");
    expect(await jobs()).toEqual([]);
    expect((await order()).serverEventsQueuedAt).toBeNull();
  });
});
