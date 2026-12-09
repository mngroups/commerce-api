import { eq } from "drizzle-orm";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { orders, voucherRedemptions, vouchers } from "../../../db/schema/index.js";
import { sweepExpired } from "../../../jobs/sweep.js";

/** Final review #1: only real orders keep a voucher use. */
const h = setupApp();
const store = storeClient(h);
let variantId: string;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 9, price: 50000 })).variant.id;
  await h()
    .db.insert(vouchers)
    .values({
      shopId: SHOP_A,
      code: "HEMAT",
      kind: "fixed",
      value: 10000,
      quota: 1,
      startsAt: new Date(Date.now() - 60_000),
      endsAt: new Date(Date.now() + 30 * 24 * 3_600_000),
    });
});

async function placeWithVoucher(email = "a@x.com") {
  const cart = await store.newCart();
  await store.add(cart, variantId, 1);
  const res = await store.checkout(cart, {
    email,
    expected_total: 40000,
    shops: [SHOP_A],
    vouchers: { [SHOP_A]: "HEMAT" },
  });
  return res;
}
const used = async () => (await h().db.select().from(vouchers))[0]?.usedCount;

describe("voucher use follows the order", () => {
  it("is given back when the order expires, and taken again on a late confirm", async () => {
    const order = (await placeWithVoucher()).json().data.orders[0];
    expect(await used()).toBe(1);
    await sweepExpired(h().db, new Date(Date.now() + 25 * 3_600_000));
    expect(await used()).toBe(0);
    expect(await h().db.select().from(voucherRedemptions)).toHaveLength(0);

    await h()
      .db.update(orders)
      .set({ paymentExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(orders.id, order.id));
    const late = await h().app.inject({
      method: "POST",
      url: `/v1/orders/${order.id}/confirm-payment`,
      headers: await h().as(["shop.order:manage", "shop.order:view"]),
    });
    expect(late.json().data.status).toBe("paid");
    expect(await used()).toBe(1);
  });

  it("is given back when the seller cancels an unpaid order", async () => {
    const order = (await placeWithVoucher()).json().data.orders[0];
    await h().app.inject({
      method: "POST",
      url: `/v1/orders/${order.id}/cancel`,
      headers: await h().as(["shop.order:manage", "shop.order:view"]),
      payload: { reason: "batal" },
    });
    expect(await used()).toBe(0);
    expect((await placeWithVoucher("b@x.com")).statusCode).toBe(201);
  });
});
