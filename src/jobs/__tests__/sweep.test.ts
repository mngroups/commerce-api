import { eq } from "drizzle-orm";
import { createTestDb } from "../../__tests__/db.js";
import { seedProduct, seedShop } from "../../__tests__/fixtures.js";
import { setupApp } from "../../__tests__/harness.js";
import { SHOP_A } from "../../__tests__/helpers.js";
import { storeClient } from "../../__tests__/store.js";
import { orders, stockReservations, variants } from "../../db/schema/index.js";
import { sweepExpired } from "../sweep.js";

describe("sweepExpired", () => {
  it("does nothing when no order is pending", async () => {
    const t = await createTestDb();
    expect(await sweepExpired(t.db, new Date())).toEqual({
      expiredOrders: 0,
      releasedReservations: 0,
    });
    await t.close();
  });

  describe("with an order", () => {
    const h = setupApp();
    const store = storeClient(h);

    it("expires an unpaid order and gives its stock back", async () => {
      await seedShop(h().db, SHOP_A);
      const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 3, price: 1000 });
      const cart = await store.newCart();
      await store.add(cart, variant.id, 2);
      expect(
        (await store.checkout(cart, { expected_total: 2000, shops: [SHOP_A] })).statusCode
      ).toBe(201);

      expect(await sweepExpired(h().db, new Date())).toEqual({
        expiredOrders: 0,
        releasedReservations: 0,
      });
      const later = new Date(Date.now() + 25 * 3_600_000);
      expect(await sweepExpired(h().db, later)).toEqual({
        expiredOrders: 1,
        releasedReservations: 1,
      });
      const [order] = await h().db.select().from(orders);
      expect(order?.status).toBe("expired");
      const [r] = await h().db.select().from(stockReservations);
      expect(r?.status).toBe("released");
      const [v] = await h().db.select().from(variants).where(eq(variants.id, variant.id));
      expect(v?.reserved).toBe(0);
      const page = await h().app.inject({ url: `/store/v1/products/kaos?shop=toko-a` });
      expect(page.json().data.variants[0].available).toBe(3);
    });
  });
});
