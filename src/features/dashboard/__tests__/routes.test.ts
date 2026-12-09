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
    expect(res.json().data).toEqual({
      orders_today: 0,
      awaiting_payment: 0,
      ready_to_ship: 0,
      revenue_month: 0,
      revenue_by_channel: [],
    });
    expect(
      (await h().app.inject({ url: "/v1/dashboard", headers: await h().as([]) })).statusCode
    ).toBe(403);
  });
});
