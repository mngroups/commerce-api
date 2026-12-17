import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../scripts/fake-biteship-lib.js";
import { enableCod, placeCod } from "../../__tests__/cod.js";
import { courierEnv } from "../../__tests__/couriers.js";
import { createTestDb } from "../../__tests__/db.js";
import { seedProduct, seedShop } from "../../__tests__/fixtures.js";
import { setupApp } from "../../__tests__/harness.js";
import { SHOP_A } from "../../__tests__/helpers.js";
import { storeClient } from "../../__tests__/store.js";
import { orders, outbox, shops, stockReservations, variants } from "../../db/schema/index.js";
import { remindCod, sweepExpired } from "../sweep.js";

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

const fake = await startFakeBiteship();
afterAll(() => fake.close());

describe("COD orders waiting for the shop", () => {
  const h = setupApp(courierEnv(fake));
  const HOUR = 3_600_000;
  let variantId: string;

  beforeEach(async () => {
    fake.reset();
    await seedShop(h().db, SHOP_A);
    variantId = (await seedProduct(h().db, SHOP_A, { onHand: 3, price: 1000 })).variant.id;
    await enableCod(h);
  });

  const mails = async () =>
    (await h().db.select().from(outbox))
      .filter((r) => r.topic === "notification.send")
      .map((r) => r.payload as { to: string; subject: string; text: string });

  it("cancels an unconfirmed order after 24 hours, not expires it", async () => {
    const { id } = await placeCod(h, { variantId, price: 1000 });
    expect((await sweepExpired(h().db, new Date(Date.now() + 23 * HOUR))).expiredOrders).toBe(0);
    await sweepExpired(h().db, new Date(Date.now() + 25 * HOUR));
    const [order] = await h().db.select().from(orders).where(eq(orders.id, id));
    expect(order?.status).toBe("cancelled");
    const [v] = await h().db.select().from(variants).where(eq(variants.id, variantId));
    expect(v?.reserved).toBe(0);
    const last = (await mails()).filter((m) => m.to === "a@x.com").at(-1);
    expect(last?.text).toContain("tidak mengonfirmasi");
    expect(last?.text).not.toContain("pembayaran");
  });

  it("still expires an unpaid prepaid order", async () => {
    // Couriers are connected, so the flat option is gone: turn a placed order into a prepaid one.
    const { id } = await placeCod(h, { variantId, price: 1000 });
    await h()
      .db.update(orders)
      .set({ status: "pending_payment", paymentMethod: "manual_transfer" })
      .where(eq(orders.id, id));
    await sweepExpired(h().db, new Date(Date.now() + 25 * HOUR));
    const [order] = await h().db.select().from(orders).where(eq(orders.id, id));
    expect(order?.status).toBe("expired");
  });

  it("reminds the seller once, 6 hours before the end", async () => {
    await h().db.update(shops).set({ billingEmail: "owner@toko.test" }).where(eq(shops.id, SHOP_A));
    await placeCod(h, { variantId, price: 1000 });
    const reminders = async () =>
      (await mails()).filter((m) => m.to === "owner@toko.test" && m.subject.includes("Pengingat"));
    expect(await remindCod(h().db, new Date(Date.now() + 17 * HOUR))).toBe(0);
    expect(await remindCod(h().db, new Date(Date.now() + 19 * HOUR))).toBe(1);
    expect(await remindCod(h().db, new Date(Date.now() + 20 * HOUR))).toBe(0);
    expect(await reminders()).toHaveLength(1);
    expect((await reminders())[0]?.text).toContain("6 jam");
  });

  it("sends no reminder without a billing email", async () => {
    await h().db.update(shops).set({ billingEmail: null }).where(eq(shops.id, SHOP_A));
    await placeCod(h, { variantId, price: 1000 });
    expect(await remindCod(h().db, new Date(Date.now() + 19 * HOUR))).toBe(0);
  });
});
