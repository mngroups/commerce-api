import { markTrial, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { shipments } from "../../../db/schema/index.js";
import { deliveredCount, inTrial } from "../trial.js";

const h = setupApp();
const OPERATOR = ["platform:all"];

async function createShop(slug: string) {
  return h().app.inject({
    method: "POST",
    url: "/v1/platform/shops",
    headers: await h().as(OPERATOR),
    payload: { org_id: SHOP_A, slug, name: `Toko ${slug}` },
  });
}

async function settings() {
  const res = await h().app.inject({
    url: "/v1/shop/settings",
    headers: await h().as(["shop.settings:manage"]),
  });
  return res.json().data;
}

describe("trial flag", () => {
  it("a new shop from POST /v1/platform/shops starts in trial", async () => {
    const res = await createShop("baru");
    expect(res.json().data.in_trial).toBe(true);
  });

  it("seedShop shops are graduated (known clients)", async () => {
    await seedShop(h().db, SHOP_A);
    expect((await settings()).in_trial).toBe(false);
  });

  it("markTrial puts a seeded shop back in trial and out again", async () => {
    await seedShop(h().db, SHOP_A);
    await markTrial(h().db, SHOP_A);
    expect((await settings()).in_trial).toBe(true);
    await markTrial(h().db, SHOP_A, false);
    expect((await settings()).in_trial).toBe(false);
  });

  it("inTrial is true only without trial_graduated_at", () => {
    expect(inTrial({ trialGraduatedAt: null })).toBe(true);
    expect(inTrial({ trialGraduatedAt: new Date() })).toBe(false);
  });

  it("deliveredCount counts only delivered aggregator shipments of the shop", async () => {
    await seedShop(h().db, SHOP_A);
    await seedShop(h().db, SHOP_B);
    const row = (
      operatorShopId: string,
      providerKind: "aggregator" | "seller_own",
      status: "delivered" | "in_transit"
    ) => ({ operatorShopId, providerKind, provider: "jne", service: "reg", status });
    await h()
      .db.insert(shipments)
      .values([
        row(SHOP_A, "aggregator", "delivered"),
        row(SHOP_A, "aggregator", "delivered"),
        row(SHOP_A, "aggregator", "in_transit"),
        row(SHOP_A, "seller_own", "delivered"),
        row(SHOP_B, "aggregator", "delivered"),
      ]);
    expect(await deliveredCount(h().db, SHOP_A)).toBe(2);
  });
});
