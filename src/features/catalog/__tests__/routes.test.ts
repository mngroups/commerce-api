import { eq } from "drizzle-orm";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { outbox, productMedia, stockMovements } from "../../../db/schema/index.js";

const h = setupApp();
const MANAGE = ["shop.product:manage"];
beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

const variant = (sku: string, extra: object = {}) => ({
  sku,
  options: { Ukuran: "M" },
  price: 75000,
  weight_grams: 200,
  ...extra,
});
async function create(payload: object, perms = MANAGE) {
  return h().app.inject({
    method: "POST",
    url: "/v1/catalog/products",
    headers: await h().as(perms),
    payload,
  });
}
async function call(
  method: "GET" | "PATCH" | "PUT" | "DELETE" | "POST",
  url: string,
  payload?: object,
  perms = MANAGE
) {
  return h().app.inject({ method, url, headers: await h().as(perms), payload });
}

describe("catalog products", () => {
  it("creates a product with variants; initial stock is a receive movement", async () => {
    const res = await create({
      name: "Kaos Polos",
      status: "active",
      variants: [variant("K-M", { initial_stock: 5 })],
    });
    expect(res.statusCode).toBe(201);
    const p = res.json().data;
    expect(p).toMatchObject({ slug: "kaos-polos", status: "active" });
    expect(p.variants[0]).toMatchObject({ sku: "K-M", on_hand: 5, price: 75000 });
    const moves = await h().db.select().from(stockMovements);
    expect(moves).toMatchObject([{ type: "receive", qty: 5, refType: "manual" }]);
    const events = await h().db.select().from(outbox).where(eq(outbox.topic, "product.changed"));
    expect(events).toHaveLength(1);
  });

  it("gives two products of the same name distinct slugs", async () => {
    await create({ name: "Kaos", variants: [variant("A")] });
    const second = await create({ name: "Kaos", variants: [variant("B")] });
    expect(second.json().data.slug).toBe("kaos-2");
  });

  it("refuses a duplicate SKU within the shop, but not across shops", async () => {
    await create({ name: "Kaos", variants: [variant("SKU-1")] });
    const dup = await create({ name: "Kemeja", variants: [variant("SKU-1")] });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().message).toBe("SKU sudah dipakai");
    await seedProduct(h().db, SHOP_B, { sku: "SKU-2", slug: "x" });
    expect((await create({ name: "Kemeja", variants: [variant("SKU-2")] })).statusCode).toBe(201);
  });

  it("lists, filters and archives", async () => {
    const id = (await create({ name: "Kaos", status: "active", variants: [variant("A")] })).json()
      .data.id;
    await create({ name: "Topi", variants: [variant("B")] });
    const active = await call("GET", "/v1/catalog/products?status=active");
    expect(active.json().data.items.map((p: { name: string }) => p.name)).toEqual(["Kaos"]);
    expect(active.json().data.items[0]).toMatchObject({
      price_min: 75000,
      price_max: 75000,
      variant_count: 1,
    });
    const search = await call("GET", "/v1/catalog/products?search=top", undefined, [
      "shop.order:view",
    ]);
    expect(search.json().data.total).toBe(1);
    expect((await call("DELETE", `/v1/catalog/products/${id}`)).statusCode).toBe(200);
    expect((await call("GET", "/v1/catalog/products?status=active")).json().data.total).toBe(0);
  });

  it("lists each product's first photo as its cover, or null", async () => {
    const id = (await create({ name: "Kaos", variants: [variant("A")] })).json().data.id;
    await create({ name: "Topi", variants: [variant("B")] });
    await h()
      .db.insert(productMedia)
      .values([
        { shopId: SHOP_A, productId: id, s3Key: "shops/a/second.jpg", position: 2 },
        { shopId: SHOP_A, productId: id, s3Key: "shops/a/first.jpg", position: 1 },
      ]);
    const items = (await call("GET", "/v1/catalog/products")).json().data.items as {
      name: string;
      cover_s3_key: string | null;
    }[];
    expect(Object.fromEntries(items.map((p) => [p.name, p.cover_s3_key]))).toEqual({
      Kaos: "shops/a/first.jpg",
      Topi: null,
    });
  });

  it("updates fields and replaces variants, keeping removed ones as removed", async () => {
    const p = (await create({ name: "Kaos", variants: [variant("A"), variant("B")] })).json().data;
    const patched = await call("PATCH", `/v1/catalog/products/${p.id}`, {
      name: "Kaos Baru",
      status: "active",
    });
    expect(patched.json().data).toMatchObject({ name: "Kaos Baru", slug: "kaos" });
    const a = p.variants.find((v: { sku: string }) => v.sku === "A");
    const put = await call("PUT", `/v1/catalog/products/${p.id}/variants`, {
      variants: [{ ...variant("A"), id: a.id, price: 80000 }, variant("C", { initial_stock: 2 })],
    });
    expect(put.statusCode).toBe(200);
    const skus = put
      .json()
      .data.variants.map((v: { sku: string; price: number }) => `${v.sku}:${v.price}`);
    expect(skus.sort()).toEqual(["A:80000", "C:75000"]);
  });

  it("attaches media only from upload keys", async () => {
    const p = (await create({ name: "Kaos", variants: [variant("A")] })).json().data;
    const bad = await call("POST", `/v1/catalog/products/${p.id}/media`, {
      s3_key: "shops/x/evil.jpg",
      alt: "",
    });
    expect(bad.statusCode).toBe(422);
    const key = "uploads/0b6c1c2e-1f53-4c1e-9b2a-3c4d5e6f7a8b/kaos.jpg";
    const ok = await call("POST", `/v1/catalog/products/${p.id}/media`, {
      s3_key: key,
      alt: "Depan",
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().data.media).toMatchObject([{ s3_key: key, alt: "Depan", position: 0 }]);
    const mediaId = ok.json().data.media[0].id;
    expect(
      (await call("DELETE", `/v1/catalog/products/${p.id}/media/${mediaId}`)).json().data.media
    ).toEqual([]);
  });

  it("answers 404 for another shop's product and nested variant ids", async () => {
    const other = await seedProduct(h().db, SHOP_B, { sku: "B1", slug: "b" });
    expect((await call("GET", `/v1/catalog/products/${other.product.id}`)).statusCode).toBe(404);
    const mine = (await create({ name: "Kaos", variants: [variant("A")] })).json().data;
    const put = await call("PUT", `/v1/catalog/products/${mine.id}/variants`, {
      variants: [{ ...variant("B1"), id: other.variant.id }],
    });
    expect(put.statusCode).toBe(404);
  });

  it("needs the product permission to write", async () => {
    expect(
      (await create({ name: "Kaos", variants: [variant("A")] }, ["shop.order:view"])).statusCode
    ).toBe(403);
  });
});

describe("catalog categories", () => {
  it("creates, renames and deletes a category", async () => {
    const created = await call("POST", "/v1/catalog/categories", { name: "Atasan Pria" });
    expect(created.json().data).toMatchObject({ slug: "atasan-pria", name: "Atasan Pria" });
    const id = created.json().data.id;
    expect(
      (await call("PATCH", `/v1/catalog/categories/${id}`, { name: "Atasan" })).json().data.name
    ).toBe("Atasan");
    expect((await call("GET", "/v1/catalog/categories")).json().data.items).toHaveLength(1);
    expect((await call("DELETE", `/v1/catalog/categories/${id}`)).statusCode).toBe(200);
    expect((await call("DELETE", `/v1/catalog/categories/${id}`)).statusCode).toBe(404);
  });

  it("tells the storefront on every category change", async () => {
    const created = await call("POST", "/v1/catalog/categories", { name: "Atasan" });
    const id = created.json().data.id;
    await call("PATCH", `/v1/catalog/categories/${id}`, { name: "Atasan Pria" });
    await call("DELETE", `/v1/catalog/categories/${id}`);
    const events = await h().db.select().from(outbox).where(eq(outbox.topic, "category.changed"));
    expect(events).toHaveLength(3);
    expect(events.every((e) => e.shopId === SHOP_A)).toBe(true);
  });
});
