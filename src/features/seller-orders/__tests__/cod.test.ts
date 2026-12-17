import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { enableCod, placeCod } from "../../../__tests__/cod.js";
import { courierEnv } from "../../../__tests__/couriers.js";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  ledgerEntries,
  orders,
  stockMovements,
  variants,
  vouchers,
} from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { releaseReservation } from "../../stock/service.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());

const h = setupApp(courierEnv(fake));
const MANAGE = ["shop.order:view", "shop.order:manage"];
const PRICE = 50000;
let variantId: string;

beforeEach(async () => {
  fake.reset();
  await seedShop(h().db, SHOP_A);
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: PRICE })).variant.id;
  await enableCod(h);
});

const post = async (url: string, payload?: object) =>
  h().app.inject({
    method: "POST",
    url,
    headers: await h().as(MANAGE, { orgId: SHOP_A }),
    payload,
  });
const accept = (id: string) => post(`/v1/orders/${id}/accept`);
const reject = (id: string, body: object = {}) =>
  post(`/v1/orders/${id}/cancel`, { reason: "Stok kosong", ...body });
const buyerCancel = (token: string) =>
  h().app.inject({ method: "POST", url: `/store/v1/orders/${token}/cancel` });
const stock = async () =>
  (await h().db.select().from(variants).where(eq(variants.id, variantId)))[0]!;
const ledger = () => h().db.select().from(ledgerEntries);
const statusOf = async (id: string) =>
  (await h().db.select().from(orders).where(eq(orders.id, id)))[0]!.status;
const place = () => placeCod(h, { variantId, price: PRICE });

describe("the seller's answer to a COD order", () => {
  it("turns the reservation into a sale when accepted, with nothing in the books", async () => {
    const { id } = await place();
    const res = await accept(id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("processing");
    expect(await stock()).toMatchObject({ onHand: 4, reserved: 0 });
    expect(await ledger()).toEqual([]);
  });

  it("says the stock is gone when it was sold after the time limit", async () => {
    const { id } = await place();
    await withShop(h().db, SHOP_A, (tx) => releaseReservation(tx, id, "system"));
    await h().db.update(variants).set({ onHand: 0 }).where(eq(variants.id, variantId));
    const res = await accept(id);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe("Stok habis");
    expect(await statusOf(id)).toBe("awaiting_confirmation");
  });

  it("lets exactly one of accept and cancel win", async () => {
    const { id, token } = await place();
    const [a, c] = await Promise.all([accept(id), buyerCancel(token)]);
    expect([a.statusCode, c.statusCode].sort()).toEqual([200, 422]);
    const after = await stock();
    if (a.statusCode === 200) expect(after).toMatchObject({ onHand: 4, reserved: 0 });
    else expect(after).toMatchObject({ onHand: 5, reserved: 0 });
  });

  it("gives stock and voucher back when rejected", async () => {
    await h()
      .db.insert(vouchers)
      .values({
        shopId: SHOP_A,
        code: "HEMAT",
        kind: "fixed",
        value: 10000,
        startsAt: new Date(Date.now() - 60_000),
        endsAt: new Date(Date.now() + 3_600_000),
      });
    const { id } = await placeCod(h, {
      variantId,
      price: PRICE,
      vouchers: { [SHOP_A]: "HEMAT" },
      discount: 10000,
    });
    const res = await reject(id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("cancelled");
    expect(await stock()).toMatchObject({ onHand: 5, reserved: 0 });
    expect((await h().db.select().from(vouchers))[0]?.usedCount).toBe(0);
    expect(await ledger()).toEqual([]);
  });

  it("returns stock when cancelled after accepting", async () => {
    const { id } = await place();
    await accept(id);
    const res = await reject(id);
    expect(res.statusCode).toBe(200);
    expect(await stock()).toMatchObject({ onHand: 5, reserved: 0 });
    const back = await h()
      .db.select()
      .from(stockMovements)
      .where(eq(stockMovements.type, "return"));
    expect(back).toHaveLength(1);
    expect(await ledger()).toEqual([]);
  });

  it("refuses `refunded: true` on a COD order", async () => {
    const { id } = await place();
    await accept(id);
    const res = await reject(id, { refunded: true });
    expect(res.statusCode).toBe(422);
    expect(await statusOf(id)).toBe("processing");
    expect(await ledger()).toEqual([]);
  });

  it("refuses a manual tracking number for COD", async () => {
    const { id } = await place();
    await accept(id);
    const res = await post(`/v1/orders/${id}/ship`, { tracking_number: "JNE123" });
    expect(res.statusCode).toBe(422);
    expect(await statusOf(id)).toBe("processing");
  });

  it("refuses to confirm payment on a COD order", async () => {
    const { id } = await place();
    expect((await post(`/v1/orders/${id}/confirm-payment`)).statusCode).toBe(422);
    await accept(id);
    // Accepted is not paid: the cash comes with the courier.
    const res = await post(`/v1/orders/${id}/confirm-payment`);
    expect(res.statusCode).toBe(422);
    expect(await statusOf(id)).toBe("processing");
    expect(await ledger()).toEqual([]);
  });

  it("tells how many orders this number completed or refused", async () => {
    const past = async (status: "completed" | "returned", method = "cod") => {
      const { id } = await place();
      await h()
        .db.update(orders)
        .set({ status, paymentMethod: method as "cod" })
        .where(eq(orders.id, id));
    };
    await h().db.update(variants).set({ onHand: 50 }).where(eq(variants.id, variantId));
    await past("completed");
    await past("completed");
    await past("completed", "manual_transfer");
    await past("returned");
    const { id } = await place();
    const res = await h().app.inject({
      url: `/v1/orders/${id}`,
      headers: await h().as(MANAGE, { orgId: SHOP_A }),
    });
    expect(res.json().data).toMatchObject({
      payment_method: "cod",
      buyer_history: { completed: 3, refused: 1 },
    });
    const list = await h().app.inject({
      url: "/v1/orders",
      headers: await h().as(MANAGE, { orgId: SHOP_A }),
    });
    expect(list.json().data.items[0]).toHaveProperty("payment_method");
  });

  it("shows no buyer history on a prepaid order", async () => {
    const { id } = await place();
    await h()
      .db.update(orders)
      .set({ paymentMethod: "manual_transfer", status: "pending_payment" })
      .where(eq(orders.id, id));
    const res = await h().app.inject({
      url: `/v1/orders/${id}`,
      headers: await h().as(MANAGE, { orgId: SHOP_A }),
    });
    expect(res.json().data.buyer_history).toBeNull();
  });
});
