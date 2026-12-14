import { eq } from "drizzle-orm";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { categories, products, salesChannels, variants } from "../../../db/schema/index.js";

const h = setupApp({ PLATFORM_HOST_SUFFIX: ".monexa.test" });
const get = (url: string, headers: Record<string, string> = {}) => h().app.inject({ url, headers });

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

describe("store catalog", () => {
  it("returns picked products by id, in the order asked, only the shop's active ones", async () => {
    const a = await seedProduct(h().db, SHOP_A, { slug: "a", sku: "a" });
    const b = await seedProduct(h().db, SHOP_A, { slug: "b", sku: "b" });
    const draft = await seedProduct(h().db, SHOP_A, { slug: "d", sku: "d" });
    await h().db.update(products).set({ status: "draft" }).where(eq(products.id, draft.product.id));
    const other = await seedProduct(h().db, SHOP_B, { slug: "x", sku: "x" });
    const ids = [b.product.id, other.product.id, draft.product.id, a.product.id].join(",");
    const res = await get(`/store/v1/products?shop=toko-a&ids=${ids}&search=zzz`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.items.map((p: { slug: string }) => p.slug)).toEqual(["b", "a"]);
    expect(res.json().data.total).toBe(2);
  });

  it("refuses more than 24 ids or a malformed one", async () => {
    const many = Array.from({ length: 25 }, () => crypto.randomUUID()).join(",");
    expect((await get(`/store/v1/products?shop=toko-a&ids=${many}`)).statusCode).toBe(422);
    expect((await get("/store/v1/products?shop=toko-a&ids=nope")).statusCode).toBe(422);
  });

  it("lists only active products with active variants, per shop", async () => {
    const { product } = await seedProduct(h().db, SHOP_A, { onHand: 10 });
    await h().db.insert(variants).values({
      shopId: SHOP_A,
      productId: product.id,
      sku: "kaos-gone",
      price: 1000,
      status: "removed",
    });
    const draft = await seedProduct(h().db, SHOP_A, { slug: "draft", sku: "d" });
    await h().db.update(products).set({ status: "draft" }).where(eq(products.id, draft.product.id));
    await seedProduct(h().db, SHOP_B, { slug: "lain", sku: "l" });

    const res = await get("/store/v1/products?shop=toko-a");
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.total).toBe(1);
    expect(data.items[0]).toMatchObject({ slug: "kaos", price_min: 75000, price_max: 75000 });
    expect(data.items[0].variants).toHaveLength(1);
  });

  it("subtracts reserved units and the own-store buffer from availability", async () => {
    const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 10 });
    await h().db.update(variants).set({ reserved: 3 }).where(eq(variants.id, variant.id));
    await h()
      .db.update(salesChannels)
      .set({ stockBuffer: 2 })
      .where(eq(salesChannels.type, "own_store"));
    const res = await get("/store/v1/products/kaos", { "x-shop-host": "toko-a.monexa.test" });
    expect(res.json().data.variants[0].available).toBe(5);
  });

  it("filters by category and search, and lists categories", async () => {
    const [cat] = await h()
      .db.insert(categories)
      .values({ shopId: SHOP_A, slug: "atasan", name: "Atasan" })
      .returning();
    const { product } = await seedProduct(h().db, SHOP_A);
    await h().db.update(products).set({ categoryId: cat!.id }).where(eq(products.id, product.id));
    await seedProduct(h().db, SHOP_A, { slug: "topi", sku: "t" });
    expect((await get("/store/v1/products?shop=toko-a&category=atasan")).json().data.total).toBe(1);
    expect((await get("/store/v1/products?shop=toko-a&search=zzz")).json().data.total).toBe(0);
    const cats = await get("/store/v1/categories?shop=toko-a");
    expect(cats.json().data).toEqual([{ id: cat!.id, slug: "atasan", name: "Atasan" }]);
  });

  it("answers 304 to a matching etag and caches publicly", async () => {
    await seedProduct(h().db, SHOP_A);
    const first = await get("/store/v1/products?shop=toko-a");
    expect(first.headers["cache-control"]).toBe("public, max-age=60, stale-while-revalidate=300");
    const etag = String(first.headers.etag);
    const again = await get("/store/v1/products?shop=toko-a", { "if-none-match": etag });
    expect(again.statusCode).toBe(304);
  });

  it("404s an unknown product or shop", async () => {
    expect((await get("/store/v1/products/nope?shop=toko-a")).statusCode).toBe(404);
    await seedProduct(h().db, SHOP_B);
    expect((await get("/store/v1/products/kaos?shop=toko-a")).statusCode).toBe(404);
    expect((await get("/store/v1/products?shop=nope")).statusCode).toBe(404);
  });
});
