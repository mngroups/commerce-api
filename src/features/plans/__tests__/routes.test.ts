import { eq } from "drizzle-orm";
import { seedProducts, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { outbox } from "../../../db/schema/index.js";

const h = setupApp();
const VIEW = ["shop.order:view"];

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
});

const getPlan = async () =>
  h().app.inject({ method: "GET", url: "/v1/shop/plan", headers: await h().as(VIEW) });

describe("GET /v1/shop/plan", () => {
  it("shows plan, effective fee, limits and product usage", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    await seedProducts(h().db, SHOP_A, 3);
    const res = await getPlan();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      plan: { code: "mulai", name: "Omza Mulai", monthly_price: 199000 },
      status: "trial",
      mall_fee_bps: 300,
      limits: { max_products: 100, max_staff: 1, custom_domain: false },
      usage: { products: 3 },
      single_shop: false,
    });
    expect(typeof res.json().data.current_period_end).toBe("string");
  });

  it("names the plan that unlocks each limited feature", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    expect((await getPlan()).json().data.unlocks).toEqual({
      more_products: "Omza Tumbuh",
      custom_domain: "Omza Tumbuh",
      more_staff: "Omza Tumbuh",
      vouchers: "Omza Tumbuh",
      customer_export: "Omza Tumbuh",
    });
  });

  it("has nothing to unlock on the top plan", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "multichannel" });
    expect((await getPlan()).json().data.unlocks).toEqual({
      more_products: null,
      custom_domain: null,
      more_staff: null,
      vouchers: null,
      customer_export: null,
    });
  });

  it("shows the cheapest plan's limits without a subscription", async () => {
    const res = await getPlan();
    expect(res.json().data).toMatchObject({
      plan: null,
      status: null,
      current_period_end: null,
      mall_fee_bps: null,
      limits: { max_products: 100, vouchers: false },
      limits_plan_name: "Omza Mulai",
      usage: { products: 0 },
      unlocks: { more_products: "Omza Tumbuh", vouchers: "Omza Tumbuh" },
    });
  });

  it("needs a shop permission", async () => {
    const res = await h().app.inject({
      method: "GET",
      url: "/v1/shop/plan",
      headers: await h().as([]),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("with staff limits on", () => {
  const on = setupApp({ AUTH_STAFF_LIMITS: "on" });
  const single = setupApp({ AUTH_STAFF_LIMITS: "on", SINGLE_SHOP_ID: SHOP_A });

  const start = async (app: typeof on) => {
    await seedShop(app().db, SHOP_A);
    const res = await app().app.inject({
      method: "POST",
      url: `/v1/platform/shops/${SHOP_A}/subscription`,
      headers: await app().as(["platform.shop:manage"]),
      payload: { plan_code: "tumbuh", status: "active", mall_fee_bps_override: null },
    });
    expect(res.statusCode).toBe(201);
    return app().db.select().from(outbox).where(eq(outbox.topic, "staff_limit.changed"));
  };

  it("queues the limit for monexa-auth when an operator changes the plan", async () => {
    expect(await start(on)).toMatchObject([{ shopId: SHOP_A }]);
  });

  it("does nothing on a single-shop deployment", async () => {
    expect(await start(single)).toEqual([]);
  });
});
