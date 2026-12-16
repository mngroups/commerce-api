import { asc, eq, sql } from "drizzle-orm";
import { LIVE_KEY, PICKUP } from "../../../__tests__/couriers.js";
import { createTestDb } from "../../../__tests__/db.js";
import { seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  ledgerEntries,
  orderStatusHistory,
  orders,
  outbox,
  shipments,
} from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import type { CourierOrder } from "../../../ports/courier.js";
import { shipmentsRepository as repo } from "../../shipments/repository.js";
import { activeShippingAccount, insertShippingAccount } from "../accounts.js";
import { applyCourierOrder } from "../apply.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let orderId: string;
let shipmentId: string;
let clock: number;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  clock = Date.now();
  orderId = (await seedOrder(t.db, SHOP_A)).id;
  await t.db
    .update(orders)
    .set({
      status: "paid",
      courier: "JNE",
      service: "Reguler",
      courierCode: "jne",
      serviceCode: "reg",
    })
    .where(eq(orders.id, orderId));
  shipmentId = await book();
});
afterEach(() => t.close());

const inShop = <T>(fn: Parameters<typeof withShop<T>>[2]) => withShop(t.db, SHOP_A, fn);

/** A booking of the order on a live account, not answered yet. */
const book = (courierCode = "jne", serviceCode = "reg") =>
  inShop(async (tx) => {
    const account =
      (await activeShippingAccount(tx, SHOP_A)) ??
      (await insertShippingAccount(tx, {
        shopId: SHOP_A,
        credentialsEnc: LIVE_KEY,
        webhookSecretEnc: "s",
        mode: "live",
        couriers: ["jne"],
        pickup: PICKUP,
      }));
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId));
    const row = await repo.insertBooking(tx, {
      order: order!,
      accountId: account.id,
      courierCode,
      serviceCode,
      cost: 0,
      codAmount: 0,
    });
    return row.id;
  });

/** Biteship's answer, one second later than the one before. */
const apply = (
  over: Partial<CourierOrder> & { at?: number; source?: "seller"; id?: string } = {}
) => {
  const { at, source, ...answer } = over;
  clock += 1000;
  return inShop((tx) =>
    applyCourierOrder(tx, {
      shipmentId,
      fetchedAt: new Date(at ?? clock),
      source,
      actor: source && "Admin",
      answer: {
        id: "bts-1",
        referenceId: shipmentId,
        status: "confirmed",
        trackingNumber: "WYB-1",
        trackingUrl: "https://track.biteship.test/1",
        price: 18500,
        codFee: 0,
        ...answer,
      },
    })
  );
};
const order = async () => (await t.db.select().from(orders).where(eq(orders.id, orderId)))[0]!;
const shipment = async (id = shipmentId) =>
  (await t.db.select().from(shipments).where(eq(shipments.id, id)))[0]!;
const steps = async () =>
  (
    await t.db
      .select()
      .from(orderStatusHistory)
      .where(eq(orderStatusHistory.orderId, orderId))
      .orderBy(asc(sql`ctid`))
  ).map((e) => `${e.fromStatus} → ${e.toStatus} (${e.source})`);
const costs = async () =>
  (await t.db.select().from(ledgerEntries)).map((e) => [e.type, e.amount, e.externalRef]);
const mails = async () =>
  (await t.db.select().from(outbox).where(eq(outbox.topic, "notification.send"))).map(
    (m) => m.payload
  );

describe("applying the courier's answer", () => {
  it("moves a paid order to processing when the booking is settled", async () => {
    await apply({ source: "seller" });
    expect(await shipment()).toMatchObject({
      status: "pending",
      externalId: "bts-1",
      trackingNumber: "WYB-1",
      trackingUrl: "https://track.biteship.test/1",
      cost: 18500,
    });
    expect(await order()).toMatchObject({
      status: "processing",
      trackingNumber: "WYB-1",
      trackingUrl: "https://track.biteship.test/1",
      courier: "JNE",
      service: "Reguler",
    });
    expect(await steps()).toEqual(["paid → processing (seller)"]);
    expect(await costs()).toEqual([]);
  });

  it("names the courier the seller chose instead", async () => {
    await t.db.delete(shipments);
    shipmentId = await book("sicepat", "best");
    await apply();
    expect(await order()).toMatchObject({
      courier: "SiCepat",
      service: "BEST",
      courierCode: "sicepat",
      serviceCode: "best",
    });
  });

  it("ships on pickup, mails the buyer once and posts the courier cost", async () => {
    await apply();
    await apply({ status: "picked" });
    await apply({ status: "picked" });
    expect((await order()).status).toBe("shipped");
    expect((await shipment()).status).toBe("picked_up");
    expect(await costs()).toEqual([["courier_cost", -18500, shipmentId]]);
    expect(await mails()).toHaveLength(1);
    expect((await mails())[0]?.text).toContain("WYB-1");
  });

  it("passes through shipped when Biteship jumps to delivered", async () => {
    await apply({ status: "delivered" });
    expect(await steps()).toEqual([
      "paid → processing (system)",
      "processing → shipped (system)",
      "shipped → completed (system)",
    ]);
    expect((await shipment()).status).toBe("delivered");
  });

  it("posts only the difference after a reweigh, also once delivered", async () => {
    await apply({ status: "in_transit" });
    await apply({ status: "in_transit", price: 21000 });
    await apply({ status: "delivered", price: 21000 });
    await apply({ status: "delivered", price: 20000 });
    expect((await costs()).map((c) => c[1])).toEqual([-18500, -2500, 1000]);
    expect((await shipment()).cost).toBe(20000);
  });

  it("never reads a missing price as a refund of the cost", async () => {
    await apply({ status: "picked" });
    await apply({ status: "in_transit", price: 0 });
    expect((await costs()).map((c) => c[1])).toEqual([-18500]);
    expect((await shipment()).cost).toBe(18500);
  });

  it("ignores an answer fetched before the last one applied", async () => {
    await apply({ status: "in_transit", price: 21000 });
    await apply({ status: "in_transit", price: 18500, at: clock - 500 });
    expect((await costs()).map((c) => c[1])).toEqual([-21000]);
  });

  it("ignores an older status and one it does not know", async () => {
    await apply({ status: "in_transit" });
    await apply({ status: "picked" });
    await apply({ status: "teleported", trackingNumber: "WYB-2" });
    expect(await shipment()).toMatchObject({ status: "in_transit", trackingNumber: "WYB-2" });
    expect((await order()).trackingNumber).toBe("WYB-2");
  });

  it("marks a return and waits for the seller", async () => {
    await apply({ status: "in_transit" });
    await apply({ status: "return_in_transit" });
    expect((await shipment()).status).toBe("returning");
    expect((await order()).status).toBe("returning");
    await apply({ status: "returned" });
    expect((await shipment()).status).toBe("returned");
    expect((await order()).status).toBe("returning");
  });

  it.each(["cancelled", "rejected", "courier_not_found"])("frees the order after %s", async (s) => {
    await apply();
    await apply({ status: s });
    expect(await shipment()).toMatchObject({ status: "failed", failure: s });
    expect(await order()).toMatchObject({
      status: "processing",
      trackingNumber: null,
      trackingUrl: null,
    });
    expect(await inShop((tx) => repo.liveForOrder(tx, orderId))).toBeNull();
    expect((await inShop((tx) => repo.latestForOrder(tx, orderId)))?.id).toBe(shipmentId);
    expect(await costs()).toEqual([]);
  });

  it("keeps the cost and the tracking number of a parcel the courier destroyed", async () => {
    await apply({ status: "in_transit" });
    await apply({ status: "disposed" });
    expect(await shipment()).toMatchObject({ status: "failed", failure: "disposed" });
    expect(await order()).toMatchObject({ status: "shipped", trackingNumber: "WYB-1" });
    expect((await costs()).map((c) => c[1])).toEqual([-18500]);
  });

  it("leaves an order the seller already completed alone", async () => {
    await apply({ status: "in_transit" });
    await t.db.update(orders).set({ status: "completed" }).where(eq(orders.id, orderId));
    await apply({ status: "return_in_transit" });
    expect((await shipment()).status).toBe("returning");
    expect((await order()).status).toBe("completed");
  });

  it("takes a booking back that looked failed but exists, unless another one replaced it", async () => {
    const fail = () =>
      t.db
        .update(shipments)
        .set({ status: "failed", failure: "key" })
        .where(eq(shipments.id, shipmentId));
    await fail();
    await apply();
    expect(await shipment()).toMatchObject({ status: "pending", failure: null });

    await t.db.delete(shipments);
    shipmentId = await book();
    await fail();
    const second = await book();
    await apply({ id: "bts-2", trackingNumber: "WYB-9" });
    expect((await shipment()).status).toBe("failed");
    expect((await shipment(second)).status).toBe("booking");
    expect((await order()).trackingNumber).not.toBe("WYB-9");
  });

  it("ignores an answer about another courier order", async () => {
    await apply();
    await apply({ id: "bts-other", status: "delivered" });
    expect((await shipment()).status).toBe("pending");
  });
});
