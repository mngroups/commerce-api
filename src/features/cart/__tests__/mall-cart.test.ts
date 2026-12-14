import { eq } from "drizzle-orm";
import {
  seedPlatformCategory,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { cartItems, products } from "../../../db/schema/index.js";

const SECRET = "m".repeat(40);
const MALL = { "x-mall-client": SECRET };
const h = setupApp({ MALL_CLIENT_SECRETS: SECRET });
let listed: string;
let offMall: string;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await seedSubscription(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_B, { status: "past_due" });
  const a = await seedProduct(h().db, SHOP_A, { onHand: 5 });
  await h()
    .db.update(products)
    .set({ platformCategoryId: await seedPlatformCategory(h().db) })
    .where(eq(products.id, a.product.id));
  listed = a.variant.id;
  offMall = (await seedProduct(h().db, SHOP_B, { onHand: 5, sku: "b" })).variant.id;
});

async function newCart(url = "/store/v1/mall/cart", headers: Record<string, string> = MALL) {
  const res = await h().app.inject({ method: "POST", url, headers });
  return { "x-cart-token": res.json().data.token as string };
}
const add = (
  cart: Record<string, string>,
  variant_id: string,
  url = "/store/v1/mall/cart/items",
  headers: Record<string, string> = MALL
) =>
  h().app.inject({
    method: "POST",
    url,
    headers: { ...headers, ...cart },
    payload: { variant_id, qty: 1 },
  });

describe("mall cart", () => {
  it("adds an eligible shop's item on the mall", async () => {
    const cart = await newCart();
    expect((await add(cart, listed)).statusCode).toBe(200);
    const view = await h().app.inject({
      url: "/store/v1/mall/cart",
      headers: { ...MALL, ...cart },
    });
    expect(view.json().data.lines).toHaveLength(1);
  });

  it("refuses a non-eligible shop's item on the mall", async () => {
    const cart = await newCart();
    const res = await add(cart, offMall);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Toko tidak tersedia di mall");
    expect(await h().db.select().from(cartItems)).toHaveLength(0);
  });

  it("refuses a product the seller kept off the mall, even from an eligible shop", async () => {
    const kept = (await seedProduct(h().db, SHOP_A, { slug: "polos", onHand: 5 })).variant.id;
    const cart = await newCart();
    const res = await add(cart, kept);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Produk Kaos tidak dijual di mall");
    expect(await h().db.select().from(cartItems)).toHaveLength(0);
  });

  it("the storefront cart still takes any shop's item", async () => {
    const cart = await newCart("/store/v1/cart", {});
    expect((await add(cart, offMall, "/store/v1/cart/items", {})).statusCode).toBe(200);
  });

  it("needs the mall credential", async () => {
    const cart = await newCart();
    expect((await add(cart, listed, "/store/v1/mall/cart/items", {})).statusCode).toBe(401);
    const res = await h().app.inject({ method: "POST", url: "/store/v1/mall/cart" });
    expect(res.statusCode).toBe(401);
  });
});
