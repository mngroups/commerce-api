import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";

const h = setupApp();
let variantId: string;
let otherVariant: string;
beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  variantId = (await seedProduct(h().db, SHOP_A)).variant.id;
  otherVariant = (await seedProduct(h().db, SHOP_B, { slug: "b", sku: "b" })).variant.id;
});

const adjust = async (payload: object, perms = ["shop.product:manage"]) =>
  h().app.inject({
    method: "POST",
    url: "/v1/stock/adjust",
    headers: await h().as(perms),
    payload,
  });

describe("stock routes", () => {
  it("adjusts stock and lists the movement history", async () => {
    const res = await adjust({ variant_id: variantId, type: "receive", qty: 4, note: "Restock" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({
      variant_id: variantId,
      on_hand: 4,
      reserved: 0,
      available: 4,
    });
    const list = await h().app.inject({
      url: `/v1/stock/movements?variant_id=${variantId}`,
      headers: await h().as(["shop.product:manage"]),
    });
    expect(list.json().data.total).toBe(1);
    expect(list.json().data.items[0]).toMatchObject({ type: "receive", qty: 4, note: "Restock" });
  });

  it("answers 404 for another shop's variant", async () => {
    expect((await adjust({ variant_id: otherVariant, type: "receive", qty: 1 })).statusCode).toBe(
      404
    );
  });

  it("rejects zero, and negative receives", async () => {
    expect((await adjust({ variant_id: variantId, type: "adjust", qty: 0 })).statusCode).toBe(422);
    expect((await adjust({ variant_id: variantId, type: "receive", qty: -1 })).statusCode).toBe(
      422
    );
  });

  it("needs product permission", async () => {
    expect(
      (await adjust({ variant_id: variantId, type: "receive", qty: 1 }, ["shop.order:view"]))
        .statusCode
    ).toBe(403);
  });
});
