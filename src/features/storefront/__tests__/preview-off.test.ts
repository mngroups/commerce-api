import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";

const h = setupApp();

describe("preview without a secret", () => {
  it("answers 503 for a token and never previews", async () => {
    await seedShop(h().db, SHOP_A);
    const res = await h().app.inject({
      method: "POST",
      url: "/v1/storefront/preview-token",
      headers: await h().as(["shop.settings:manage"]),
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe("Pratinjau belum dikonfigurasi");
    const store = await h().app.inject({
      method: "GET",
      url: "/store/v1/storefront",
      headers: { "x-shop-host": "toko-a.id", "x-preview-token": "a.b" },
    });
    expect(store.statusCode).toBe(404);
  });
});
