import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { courierClient, courierEnv } from "../../../__tests__/couriers.js";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { ADDRESS, storeClient } from "../../../__tests__/store.js";
import {
  ledgerEntries,
  orderStatusHistory,
  shipments,
  shopShippingAccounts,
} from "../../../db/schema/index.js";
import { WEBHOOK_HEADER } from "../seller-service.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());
const h = setupApp(courierEnv(fake));
const store = storeClient(h);
const couriers = courierClient(h);
const variants: Record<string, string> = {};
type Hook = { url: string; secret: string };
const hooks: Record<string, Hook> = {};

beforeEach(async () => {
  fake.reset();
  for (const shop of [SHOP_A, SHOP_B]) {
    await seedShop(h().db, shop);
    await seedSubscription(h().db, shop);
    variants[shop] = (await seedProduct(h().db, shop, { onHand: 5, price: 50000 })).variant.id;
    const { webhook } = (await couriers.connect({}, shop)).json().data.account;
    hooks[shop] = { url: new URL(webhook.url).pathname, secret: webhook.secret };
  }
});

const call = async (method: "GET" | "POST", path: string, payload?: object, orgId = SHOP_A) =>
  h().app.inject({
    method,
    url: `/v1/orders/${path}`,
    headers: await h().as(["shop.order:view", "shop.order:manage"], { orgId }),
    payload,
  });
/** A paid order whose courier is booked; answers the order and Biteship's id for it. */
async function booked(shop = SHOP_A) {
  const cart = await store.newCart();
  await store.add(cart, variants[shop]!, 1);
  const quotes = (
    await h().app.inject({
      method: "POST",
      url: "/store/v1/shipping/quote",
      payload: {
        shop_id: shop,
        cart_token: cart["x-cart-token"],
        address: ADDRESS,
      },
    })
  ).json().data as { option_id: string; cost: number; courier: string }[];
  const jne = quotes.find((q) => q.courier === "JNE")!;
  const res = await store.checkout(cart, {
    expected_total: 50000 + jne.cost,
    shops: [shop],
    extra: { shipping: { [shop]: { option_id: jne.option_id } } },
  });
  const id = res.json().data.orders[0].id as string;
  await call("POST", `${id}/confirm-payment`, undefined, shop);
  await call("POST", `${id}/courier`, { courier_code: "jne", service_code: "reg" }, shop);
  return { id, biteship: [...fake.parcels.keys()].at(-1)! };
}
const hook = (
  payload?: object | string,
  over: { secret?: string | null; url?: string; shop?: string } = {}
) => {
  const target = hooks[over.shop ?? SHOP_A]!;
  const secret = over.secret === undefined ? target.secret : over.secret;
  return h().app.inject({
    method: "POST",
    url: over.url ?? target.url,
    headers: {
      "content-type": "application/json",
      ...(secret === null ? {} : { [WEBHOOK_HEADER]: secret }),
    },
    payload,
  });
};
const status = async (id: string, shop = SHOP_A) =>
  (await call("GET", id, undefined, shop)).json().data.status;
const lastWebhook = async (shop = SHOP_A) =>
  (await h().db.select().from(shopShippingAccounts).where(eq(shopShippingAccounts.shopId, shop)))[0]
    ?.lastWebhookAt;

describe("Biteship's webhook", () => {
  it("answers 200 to Biteship's empty check and shows it arrived", async () => {
    const res = await hook();
    expect(res.statusCode).toBe(200);
    expect(await lastWebhook()).not.toBeNull();
    expect((await hook("not json")).statusCode).toBe(200);
    expect((await hook({})).statusCode).toBe(200);
    expect((await hook({ order_id: 5 })).statusCode).toBe(200);
  });

  it("answers 401 to a wrong or missing secret, empty body or not", async () => {
    const { id, biteship } = await booked();
    fake.setStatus(biteship, "delivered");
    const asked = fake.requests.length;
    for (const body of [undefined, { order_id: biteship }]) {
      for (const secret of [null, "", "wrong", hooks[SHOP_B]!.secret])
        expect((await hook(body, { secret })).statusCode).toBe(401);
      for (const tail of [randomUUID(), "x"])
        expect(
          (await hook(body, { url: `/store/v1/shipping/webhook/biteship/${tail}` })).statusCode
        ).toBe(401);
    }
    expect(await lastWebhook()).toBeNull();
    expect(await status(id)).toBe("processing");
    expect(fake.requests).toHaveLength(asked);
  });

  it("believes Biteship, not the body", async () => {
    const { id, biteship } = await booked();
    fake.setStatus(biteship, "in_transit");
    expect((await hook({ order_id: biteship, status: "delivered" })).statusCode).toBe(200);
    expect(await status(id)).toBe("shipped");
  });

  it("does nothing for another shop's order or one Biteship does not know", async () => {
    const a = await booked(SHOP_A);
    const b = await booked(SHOP_B);
    fake.setStatus(b.biteship, "delivered");
    expect((await hook({ order_id: b.biteship })).statusCode).toBe(200);
    expect((await hook({ order_id: "nope" })).statusCode).toBe(200);
    expect(await status(a.id)).toBe("processing");
    expect(await status(b.id, SHOP_B)).toBe("processing");
  });

  it("handles a repeated webhook once", async () => {
    const { id, biteship } = await booked();
    fake.setStatus(biteship, "delivered");
    await hook({ order_id: biteship });
    await hook({ order_id: biteship });
    expect(await status(id)).toBe("completed");
    const costs = (await h().db.select().from(ledgerEntries)).filter(
      (e) => e.type === "courier_cost"
    );
    expect(costs.map((c) => c.amount)).toEqual([-18500]);
    const done = (await h().db.select().from(orderStatusHistory)).filter(
      (e) => e.toStatus === "completed"
    );
    expect(done).toHaveLength(1);
  });

  it("settles a booking the API never got an answer for", async () => {
    const first = await booked();
    await h()
      .db.update(shipments)
      .set({ status: "booking", externalId: null, syncedAt: null, trackingNumber: null });
    expect((await hook({ order_id: first.biteship })).statusCode).toBe(200);
    const [row] = await h().db.select().from(shipments);
    expect(row).toMatchObject({ status: "pending", externalId: first.biteship });
    expect(row?.trackingNumber).toMatch(/^WYB-/);
  });

  it("still follows parcels of a disconnected account", async () => {
    const { id, biteship } = await booked();
    await couriers.call("DELETE", "");
    fake.setStatus(biteship, "picked");
    expect((await hook({ order_id: biteship })).statusCode).toBe(200);
    expect(await status(id)).toBe("shipped");
  });

  it("answers 502 when Biteship cannot be reached, so it retries", async () => {
    const { id, biteship } = await booked();
    fake.setStatus(biteship, "picked");
    fake.failNext("server");
    expect((await hook({ order_id: biteship })).statusCode).toBe(502);
    expect(await status(id)).toBe("processing");
    expect((await hook({ order_id: biteship })).statusCode).toBe(200);
    expect(await status(id)).toBe("shipped");
  });
});
