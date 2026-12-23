import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { courierClient, courierEnv } from "../../../__tests__/couriers.js";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { MESSAGES_BITESHIP } from "../../../adapters/shipping/biteship.js";
import { outbox, shopShippingAccounts, shops } from "../../../db/schema/index.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());
const MANAGE = ["shop.order:view", "shop.order:manage"];
const JNE = { courier_code: "jne", service_code: "reg" };

const h = setupApp(courierEnv(fake));
const store = storeClient(h);
const couriers = courierClient(h);
let variantId = "";
beforeEach(async () => {
  fake.reset();
  await seedShop(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_A);
  await h().db.update(shops).set({ billingEmail: "seller@toko-a.id" }).where(eq(shops.id, SHOP_A));
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
});

const placed = async () => {
  const cart = await store.newCart();
  await store.add(cart, variantId, 1);
  const res = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A] });
  const { id } = res.json().data.orders[0] as { id: string };
  await h().app.inject({
    method: "POST",
    url: `/v1/orders/${id}/confirm-payment`,
    headers: await h().as(MANAGE, { orgId: SHOP_A }),
  });
  return id;
};
const book = async (id: string) =>
  h().app.inject({
    method: "POST",
    url: `/v1/orders/${id}/courier`,
    headers: await h().as(MANAGE, { orgId: SHOP_A }),
    payload: JNE,
  });
const account = async () =>
  (
    await h().db.select().from(shopShippingAccounts).where(eq(shopShippingAccounts.shopId, SHOP_A))
  )[0]!;
const queued = (topic: string) => h().db.select().from(outbox).where(eq(outbox.topic, topic));
const mailSubjects = async () =>
  (await queued("notification.send")).map((r) => (r.payload as { subject?: string }).subject);

describe("Biteship order quota", () => {
  it("a booking refused for the quota marks the account and mails the seller once", async () => {
    const [o1, o2] = [await placed(), await placed()];
    await couriers.connect();
    fake.failNext("limit");
    const first = await book(o1);
    expect(first.statusCode).toBe(422);
    expect(first.json().message).toBe(MESSAGES_BITESHIP.limit);
    fake.failNext("limit");
    await book(o2);
    expect((await account()).quotaProblem).toMatchObject({ code: 42200000 });
    expect((await mailSubjects()).filter((s) => s === "Kuota pesanan Biteship habis")).toHaveLength(
      1
    );
    const alerts = await queued("operator.alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.payload).toEqual({ shop_id: SHOP_A, kind: "biteship_quota" });
    expect((await couriers.get()).json().data.account.quota_problem).toMatchObject({
      message: MESSAGES_BITESHIP.limit,
    });
  });

  it("a booking that works clears the mark", async () => {
    const [o1, o2] = [await placed(), await placed()];
    await couriers.connect();
    fake.failNext("limit");
    await book(o1);
    expect((await account()).quotaProblem).not.toBeNull();
    expect((await book(o2)).statusCode).toBe(200);
    expect((await account()).quotaProblem).toBeNull();
  });

  it("a booking refused for another reason leaves the mark unset", async () => {
    const id = await placed();
    await couriers.connect();
    for (const how of ["server", "balance", "unavailable"] as const) {
      fake.failNext(how);
      await book(id);
    }
    expect((await account()).quotaProblem).toBeNull();
    expect(await mailSubjects()).not.toContain("Kuota pesanan Biteship habis");
    expect(await queued("operator.alert")).toHaveLength(0);
  });

  it("Periksa lagi clears the mark", async () => {
    const id = await placed();
    await couriers.connect();
    fake.failNext("limit");
    await book(id);
    const res = await couriers.call("POST", "/quota-check");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.account.quota_problem).toBeNull();
    expect((await account()).quotaProblem).toBeNull();
  });

  it("Periksa lagi needs a connected account and the settings permission", async () => {
    expect((await couriers.call("POST", "/quota-check")).statusCode).toBe(409);
    await couriers.connect();
    expect(
      (await couriers.call("POST", "/quota-check", undefined, SHOP_A, ["shop.order:view"]))
        .statusCode
    ).toBe(403);
  });
});
