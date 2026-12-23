import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { courierClient, courierEnv } from "../../../__tests__/couriers.js";
import { markTrial, seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { ADDRESS, storeClient } from "../../../__tests__/store.js";
import { orders } from "../../../db/schema/index.js";
import { MESSAGES_PROTECTION } from "../../protection/rules.js";
import { WEBHOOK_HEADER } from "../../shipping/seller-service.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());
const h = setupApp(courierEnv(fake));
const store = storeClient(h);
const couriers = courierClient(h);
const MANAGE = ["shop.order:view", "shop.order:manage"];
let variantId: string;
let hook: { url: string; secret: string };

beforeEach(async () => {
  fake.reset();
  await seedShop(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_A);
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
  const { webhook } = (await couriers.connect({}, SHOP_A)).json().data.account;
  hook = { url: new URL(webhook.url).pathname, secret: webhook.secret };
});

const call = async (method: "GET" | "POST", path: string, payload?: object) =>
  h().app.inject({
    method,
    url: `/v1/orders/${path}`,
    headers: await h().as(MANAGE, { orgId: SHOP_A }),
    payload,
  });
const row = async (id: string) => (await h().db.select().from(orders).where(eq(orders.id, id)))[0]!;

async function paid(book = false) {
  const cart = await store.newCart();
  await store.add(cart, variantId, 1);
  const quotes = (
    await h().app.inject({
      method: "POST",
      url: "/store/v1/shipping/quote",
      payload: { shop_id: SHOP_A, cart_token: cart["x-cart-token"], address: ADDRESS },
    })
  ).json().data as { option_id: string; cost: number; courier: string }[];
  const jne = quotes.find((q) => q.courier === "JNE")!;
  const res = await store.checkout(cart, {
    expected_total: 50000 + jne.cost,
    shops: [SHOP_A],
    extra: { shipping: { [SHOP_A]: { option_id: jne.option_id } } },
  });
  const id = res.json().data.orders[0].id as string;
  await call("POST", `${id}/confirm-payment`);
  if (book) await call("POST", `${id}/courier`, { courier_code: "jne", service_code: "reg" });
  return id;
}
const ship = (id: string) =>
  call("POST", `${id}/ship`, { courier: "JNE", tracking_number: "JNE123" });

describe("shipping in the trial (masa awal)", () => {
  it("a seller cannot mark a protected order shipped by hand", async () => {
    const id = await paid();
    await markTrial(h().db);
    await h().db.update(orders).set({ buyerProtected: true }).where(eq(orders.id, id));
    const res = await ship(id);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe(MESSAGES_PROTECTION.shipByCourier);
    expect((await row(id)).status).toBe("paid");
    expect((await call("GET", id)).json().data.can_ship_manually).toBe(false);
  });

  it("an unprotected order of a shop put back in trial still ships by hand", async () => {
    const id = await paid();
    await markTrial(h().db);
    expect((await call("GET", id)).json().data.can_ship_manually).toBe(true);
    expect((await ship(id)).statusCode).toBe(200);
  });

  it("Biteship picked still ships a trial order", async () => {
    const id = await paid(true);
    await markTrial(h().db);
    const biteship = [...fake.parcels.keys()].at(-1)!;
    fake.setStatus(biteship, "picked");
    const res = await h().app.inject({
      method: "POST",
      url: hook.url,
      headers: { "content-type": "application/json", [WEBHOOK_HEADER]: hook.secret },
      payload: { order_id: biteship },
    });
    expect(res.statusCode).toBe(200);
    expect((await row(id)).status).toBe("shipped");
  });

  it("a graduated shop ships by hand as before", async () => {
    const id = await paid();
    const res = await ship(id);
    expect(res.statusCode).toBe(200);
    expect((await call("GET", id)).json().data.can_ship_manually).toBe(true);
  });

  it("a COD order cannot be shipped by hand, graduated or not", async () => {
    const id = await paid();
    await h().db.update(orders).set({ paymentMethod: "cod" }).where(eq(orders.id, id));
    expect((await call("GET", id)).json().data.can_ship_manually).toBe(false);
  });
});
