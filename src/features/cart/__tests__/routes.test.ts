import { eq } from "drizzle-orm";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { outbox, products } from "../../../db/schema/index.js";

const h = setupApp();
let a: string;
let b: string;
beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  a = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
  b = (await seedProduct(h().db, SHOP_B, { onHand: 5, price: 20000, sku: "b" })).variant.id;
});

async function newCart() {
  const res = await h().app.inject({ method: "POST", url: "/store/v1/cart" });
  expect(res.statusCode).toBe(201);
  return { "x-cart-token": res.json().data.token as string };
}
const add = (headers: Record<string, string>, variant_id: string, qty: number) =>
  h().app.inject({
    method: "POST",
    url: "/store/v1/cart/items",
    headers,
    payload: { variant_id, qty },
  });

async function login(email: string) {
  await h().app.inject({ method: "POST", url: "/store/v1/auth/otp", payload: { email } });
  const rows = await h().db.select().from(outbox);
  const code = String(rows.at(-1)?.payload.text).match(/\d{6}/)?.[0];
  const res = await h().app.inject({
    method: "POST",
    url: "/store/v1/auth/verify",
    payload: { email, code },
  });
  return { authorization: `Buyer ${res.json().data.token}` };
}

describe("cart", () => {
  it("groups lines by shop with subtotals; adding again increments", async () => {
    const t = await newCart();
    await add(t, a, 1);
    await add(t, a, 1);
    const res = await add(t, b, 3);
    expect(res.statusCode).toBe(200);
    const cart = res.json().data;
    expect(cart.token).toBeNull();
    expect(cart.lines).toHaveLength(2);
    expect(cart.shops).toEqual([
      { shop_id: SHOP_A, shop_name: "Toko toko-a", subtotal: 100000 },
      { shop_id: SHOP_B, shop_name: "Toko toko-b", subtotal: 60000 },
    ]);
    expect(cart.subtotal).toBe(160000);
    expect(cart.lines[0]).toMatchObject({ variant_label: "M", unit_price: 50000, available: 5 });
  });

  it("refuses more than is available", async () => {
    const t = await newCart();
    await add(t, a, 4);
    const res = await add(t, a, 2);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe("Stok tidak cukup");
    const line = (await h().app.inject({ url: "/store/v1/cart", headers: t })).json().data.lines[0];
    const patch = await h().app.inject({
      method: "PATCH",
      url: `/store/v1/cart/items/${line.id}`,
      headers: t,
      payload: { qty: 6 },
    });
    expect(patch.statusCode).toBe(409);
  });

  it("refuses a product that is not on sale", async () => {
    const t = await newCart();
    await h().db.update(products).set({ status: "draft" }).where(eq(products.shopId, SHOP_A));
    expect((await add(t, a, 1)).statusCode).toBe(404);
  });

  it("updates qty, removes at 0, and deletes lines", async () => {
    const t = await newCart();
    await add(t, a, 1);
    await add(t, b, 1);
    const lines = (await h().app.inject({ url: "/store/v1/cart", headers: t })).json().data.lines;
    const upd = await h().app.inject({
      method: "PATCH",
      url: `/store/v1/cart/items/${lines[0].id}`,
      headers: t,
      payload: { qty: 3 },
    });
    expect(upd.json().data.lines[0].qty).toBe(3);
    const zero = await h().app.inject({
      method: "PATCH",
      url: `/store/v1/cart/items/${lines[0].id}`,
      headers: t,
      payload: { qty: 0 },
    });
    expect(zero.json().data.lines).toHaveLength(1);
    const del = await h().app.inject({
      method: "DELETE",
      url: `/store/v1/cart/items/${lines[1].id}`,
      headers: t,
    });
    expect(del.json().data.lines).toHaveLength(0);
    const again = await h().app.inject({
      method: "DELETE",
      url: `/store/v1/cart/items/${lines[1].id}`,
      headers: t,
    });
    expect(again.statusCode).toBe(404);
  });

  it("404s an unknown or missing cart token", async () => {
    for (const headers of [{ "x-cart-token": "nope" }, {}]) {
      const res = await h().app.inject({ url: "/store/v1/cart", headers });
      expect(res.statusCode).toBe(404);
      expect(res.json().message).toBe("Keranjang tidak ditemukan");
    }
  });

  it("merges into the buyer's cart, summing quantities up to availability", async () => {
    const buyer = await login("a@x.com");
    const first = await newCart();
    await add(first, a, 3);
    await add(first, b, 1);
    const firstMerge = await h().app.inject({
      method: "POST",
      url: "/store/v1/cart/merge",
      headers: { ...first, ...buyer },
    });
    expect(firstMerge.statusCode).toBe(200);

    const second = await newCart();
    await add(second, a, 4);
    const res = await h().app.inject({
      method: "POST",
      url: "/store/v1/cart/merge",
      headers: { ...second, ...buyer },
    });
    const lines = res.json().data.lines;
    expect(lines.find((l: { variant_id: string }) => l.variant_id === a).qty).toBe(5);
    expect(lines.find((l: { variant_id: string }) => l.variant_id === b).qty).toBe(1);
    // The first cart was folded into the second; its token no longer works.
    expect((await h().app.inject({ url: "/store/v1/cart", headers: first })).statusCode).toBe(404);
    expect(
      (await h().app.inject({ method: "POST", url: "/store/v1/cart/merge", headers: second }))
        .statusCode
    ).toBe(401);
  });
});
