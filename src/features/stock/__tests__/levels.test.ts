import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { productMedia, products, variants } from "../../../db/schema/index.js";

const h = setupApp();

type Seed = {
  sku: string;
  onHand?: number;
  reserved?: number;
  trackStock?: boolean;
  status?: "active" | "removed";
};

async function product(
  shopId: string,
  name: string,
  vs: Seed[],
  status: "draft" | "active" | "archived" = "active"
) {
  const [p] = await h()
    .db.insert(products)
    .values({
      shopId,
      slug: name.toLowerCase().replaceAll(" ", "-"),
      name,
      description: "",
      status,
    })
    .returning();
  for (const v of vs) {
    await h()
      .db.insert(variants)
      .values({
        shopId,
        productId: p!.id,
        sku: v.sku,
        options: { Ukuran: v.sku.slice(-1).toUpperCase() },
        price: 10000,
        weightGrams: 100,
        onHand: v.onHand ?? 0,
        reserved: v.reserved ?? 0,
        trackStock: v.trackStock ?? true,
        status: v.status ?? "active",
      });
  }
  return p!;
}

const levels = async (query = "", perms = ["shop.product:manage"]) =>
  h().app.inject({ url: `/v1/stock/levels${query}`, headers: await h().as(perms) });
const skus = async (query = "") =>
  (await levels(query)).json().data.items.map((i: { sku: string }) => i.sku);

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await seedProduct(h().db, SHOP_B, { slug: "other", sku: "other-m", onHand: 1 });
  const kaos = await product(SHOP_A, "Kaos Polos", [
    { sku: "kaos-l", onHand: 20 },
    { sku: "kaos-m", onHand: 6, reserved: 2 },
    { sku: "kaos-s", onHand: 0 },
    { sku: "kaos-x", onHand: 3, status: "removed" },
  ]);
  await h()
    .db.insert(productMedia)
    .values([
      { shopId: SHOP_A, productId: kaos.id, s3Key: "b.jpg", position: 1 },
      { shopId: SHOP_A, productId: kaos.id, s3Key: "a.jpg", position: 0 },
    ]);
  await product(
    SHOP_A,
    "Topi Rajut",
    [
      { sku: "topi-m", onHand: 5 },
      { sku: "topi-u", onHand: 0, trackStock: false },
    ],
    "draft"
  );
  await product(SHOP_A, "Tas Lama", [{ sku: "tas-m", onHand: 1 }], "archived");
});

describe("GET /v1/stock/levels", () => {
  it("lists the shop's variants, most urgent first, untracked last", async () => {
    const res = await levels();
    expect(res.statusCode).toBe(200);
    expect(res.json().data.total).toBe(5);
    expect(await skus()).toEqual(["kaos-s", "kaos-m", "topi-m", "kaos-l", "topi-u"]);
  });

  it("returns the row fields, with draft products and the first photo", async () => {
    const items = (await levels()).json().data.items;
    expect(items.find((i: { sku: string }) => i.sku === "kaos-m")).toEqual({
      variant_id: expect.any(String),
      product_id: expect.any(String),
      product_name: "Kaos Polos",
      product_status: "active",
      sku: "kaos-m",
      options: { Ukuran: "M" },
      track_stock: true,
      on_hand: 6,
      reserved: 2,
      available: 4,
      cover_s3_key: "a.jpg",
    });
    expect(items.find((i: { sku: string }) => i.sku === "topi-m")).toMatchObject({
      product_status: "draft",
      cover_s3_key: null,
    });
  });

  it("filters low (1..5 available) and out (0 or less), tracked only", async () => {
    expect(await skus("?filter=low")).toEqual(["kaos-m", "topi-m"]);
    expect(await skus("?filter=out")).toEqual(["kaos-s"]);
  });

  it("searches product name and SKU, with LIKE wildcards taken literally", async () => {
    expect(await skus("?search=topi")).toEqual(["topi-m", "topi-u"]);
    expect(await skus("?search=KAOS-L")).toEqual(["kaos-l"]);
    expect(await skus("?search=%25")).toEqual([]);
  });

  it("pages with the full total", async () => {
    const data = (await levels("?page=2&page_size=2")).json().data;
    expect(data.total).toBe(5);
    expect(data.items.map((i: { sku: string }) => i.sku)).toEqual(["topi-m", "kaos-l"]);
  });

  it("needs shop.product:manage", async () => {
    expect((await levels("", ["shop.order:view"])).statusCode).toBe(403);
  });
});
