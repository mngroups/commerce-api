import { and, eq } from "drizzle-orm";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { ledgerEntries, orders, stockMovements, variants } from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { confirmPaid } from "../../orders/confirm.js";

const h = setupApp();
const store = storeClient(h);
const MANAGE = ["shop.order:view", "shop.order:manage"];
let variantId: string;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await seedSubscription(h().db, SHOP_A);
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
});

const post = async (url: string, perms = MANAGE, orgId = SHOP_A) =>
  h().app.inject({ method: "POST", url, headers: await h().as(perms, { orgId }) });
const ledger = async () =>
  (await h().db.select().from(ledgerEntries)).map((e) => [e.type, e.amount]);
const returned = () =>
  h().db.select().from(stockMovements).where(eq(stockMovements.type, "return"));
const onHand = async () =>
  (await h().db.select().from(variants).where(eq(variants.id, variantId)))[0]!.onHand;

/** A paid order on the mall channel (1% fee) whose parcel the courier is bringing back. */
async function returningOrder(status: "returning" | "paid" = "returning") {
  const cart = await store.newCart();
  await store.add(cart, variantId, 2);
  const res = await store.checkout(cart, { expected_total: 100000, shops: [SHOP_A] });
  const { id } = res.json().data.orders[0] as { id: string };
  const mall = await h().db.query.salesChannels.findFirst({
    where: (c, { and: both, eq: is }) => both(is(c.shopId, SHOP_A), is(c.type, "mall")),
  });
  await h()
    .db.update(orders)
    .set({ channelId: mall!.id, platformFeeBps: 100 })
    .where(eq(orders.id, id));
  expect((await post(`/v1/orders/${id}/confirm-payment`)).statusCode).toBe(200);
  await h().db.update(orders).set({ status }).where(eq(orders.id, id));
  return id;
}

describe("a parcel that came back", () => {
  it("puts stock back once when the goods are received", async () => {
    const id = await returningOrder();
    expect(await onHand()).toBe(3);
    const res = await post(`/v1/orders/${id}/received`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("returned");
    expect(await onHand()).toBe(5);
    expect((await post(`/v1/orders/${id}/received`)).statusCode).toBe(422);
    expect(await returned()).toHaveLength(1);
    expect(await onHand()).toBe(5);
  });

  it("keeps a returned prepaid order's income until refunded", async () => {
    const id = await returningOrder();
    const before = await ledger();
    await post(`/v1/orders/${id}/received`);
    expect(await ledger()).toEqual(before);
    const res = await post(`/v1/orders/${id}/refund`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("refunded");
    expect((await ledger()).slice(before.length)).toEqual([
      ["refund", -100000],
      ["platform_fee", 1000],
    ]);
    expect((await post(`/v1/orders/${id}/refund`)).statusCode).toBe(422);
    expect(await ledger()).toHaveLength(before.length + 2);
  });

  it("refuses a refund before the goods are back, which would lose the stock", async () => {
    for (const status of ["paid", "returning"] as const) {
      const id = await returningOrder(status);
      const before = await ledger();
      expect((await post(`/v1/orders/${id}/refund`)).statusCode).toBe(422);
      expect(await ledger()).toEqual(before);
    }
  });

  it("ignores a late payment event on a returning or returned order", async () => {
    const id = await returningOrder();
    const before = await ledger();
    for (const status of ["returning", "returned"] as const) {
      await h().db.update(orders).set({ status }).where(eq(orders.id, id));
      const row = await withShop(h().db, SHOP_A, (tx) =>
        confirmPaid(tx, id, { source: "system", actor: "xendit", now: new Date() })
      );
      expect(row.status).toBe(status);
    }
    expect(await ledger()).toEqual(before);
  });

  it("needs the manage permission and the shop's own order", async () => {
    const id = await returningOrder();
    for (const step of ["received", "refund"]) {
      expect((await post(`/v1/orders/${id}/${step}`, ["shop.order:view"])).statusCode).toBe(403);
      expect((await post(`/v1/orders/${id}/${step}`, MANAGE, SHOP_B)).statusCode).toBe(404);
    }
    const [row] = await h()
      .db.select()
      .from(orders)
      .where(and(eq(orders.id, id), eq(orders.status, "returning")));
    expect(row).toBeDefined();
  });
});
