import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";

const h = setupApp();

describe("GET /v1/dashboard", () => {
  it("answers zeros for a new shop and needs order:view", async () => {
    await seedShop(h().db, SHOP_A);
    const res = await h().app.inject({
      url: "/v1/dashboard",
      headers: await h().as(["shop.order:view"]),
    });
    const data = res.json().data;
    expect(data).toEqual({
      orders_today: 0,
      awaiting_payment: 0,
      awaiting_confirmation: 0,
      ready_to_ship: 0,
      revenue_month: 0,
      revenue_prev_month: 0,
      orders_month: 0,
      orders_prev_month: 0,
      revenue_daily: expect.any(Array),
      revenue_by_channel: [],
      low_stock: [],
      recent_orders: [],
    });
    expect(data.revenue_daily).toHaveLength(30);
    expect(data.revenue_daily.every((d: { amount: number }) => d.amount === 0)).toBe(true);
    expect(
      (await h().app.inject({ url: "/v1/dashboard", headers: await h().as([]) })).statusCode
    ).toBe(403);
  });
});
