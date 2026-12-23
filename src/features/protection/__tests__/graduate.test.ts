import { eq } from "drizzle-orm";
import { markTrial, seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  orders,
  outbox,
  shipmentOrders,
  shipments,
  shopProtectionEvents,
  shops,
} from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { transitionOrder } from "../../orders/service.js";
import { inTrial } from "../trial.js";

const h = setupApp();
const DAY = 86_400_000;
let n = 0;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await markTrial(h().db, SHOP_A);
});

async function shop() {
  const [row] = await h().db.select().from(shops).where(eq(shops.id, SHOP_A));
  return row!;
}

async function shipment(orderId: string) {
  const [s] = await h()
    .db.insert(shipments)
    .values({
      operatorShopId: SHOP_A,
      providerKind: "aggregator",
      provider: "jne",
      service: "reg",
      status: "delivered",
    })
    .returning();
  await h().db.insert(shipmentOrders).values({ shipmentId: s!.id, orderId, shopId: SHOP_A });
}

/** An order that is shipped; its delivered shipment is written before it completes. */
async function shipped(over: Partial<typeof orders.$inferInsert> = {}) {
  n += 1;
  const base = await seedOrder(h().db, SHOP_A, `OMZ-G${n}`);
  const [row] = await h()
    .db.update(orders)
    .set({ status: "shipped", ...over })
    .where(eq(orders.id, base.id))
    .returning();
  return row!;
}

async function complete(order: typeof orders.$inferSelect) {
  await withShop(h().db, SHOP_A, (tx) =>
    transitionOrder(tx, { order, to: "completed", source: "system", actor: "biteship" })
  );
}

/** Delivers `count` orders: shipment first, then the order completes. */
async function deliver(count: number) {
  for (let i = 0; i < count; i++) {
    const o = await shipped();
    await shipment(o.id);
    await complete(o);
  }
}

async function miss(daysAgo: number) {
  await shipped({
    buyerProtected: true,
    deadlineMiss: "missed",
    deadlineMissedAt: new Date(Date.now() - daysAgo * DAY),
  });
}

describe("automatic graduation", () => {
  it("graduates on the 20th delivered order", async () => {
    await deliver(19);
    expect(inTrial(await shop())).toBe(true);
    await deliver(1);
    const after = await shop();
    expect(inTrial(after)).toBe(false);
    const events = await h().db.select().from(shopProtectionEvents);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "graduate", actor: "system", note: "" });
    const queued = await h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));
    expect(queued).toHaveLength(1);
  });

  it("does not graduate with a missed deadline in the last 30 days", async () => {
    await miss(5);
    await deliver(20);
    expect(inTrial(await shop())).toBe(true);
  });

  it("graduates once the miss is older than 30 days", async () => {
    await miss(31);
    await deliver(20);
    expect(inTrial(await shop())).toBe(false);
  });

  it("does nothing for a frozen shop", async () => {
    await h()
      .db.update(shops)
      .set({ ordersFrozenAt: new Date(), ordersFrozenReason: "operator" })
      .where(eq(shops.id, SHOP_A));
    await deliver(20);
    expect(inTrial(await shop())).toBe(true);
  });

  it("does nothing for a shop already graduated", async () => {
    await markTrial(h().db, SHOP_A, false);
    await deliver(20);
    expect(await h().db.select().from(shopProtectionEvents)).toHaveLength(0);
  });
});
