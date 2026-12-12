import { seedProducts, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";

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

  it("answers nulls without a subscription", async () => {
    const res = await getPlan();
    expect(res.json().data).toMatchObject({
      plan: null,
      status: null,
      current_period_end: null,
      mall_fee_bps: null,
      limits: null,
      usage: { products: 0 },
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
