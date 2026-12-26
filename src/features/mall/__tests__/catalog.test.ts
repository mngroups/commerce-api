import { eq } from "drizzle-orm";
import {
  SUSPENDED,
  seedPlatformCategory,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  platformCategories,
  products,
  salesChannels,
  shopSubscriptions,
  shops,
  variants,
} from "../../../db/schema/index.js";
import { withSystem } from "../../../db/with-shop.js";
import { isMallEligible } from "../../plans/eligibility.js";

const SHOP_C = "00000000-0000-4000-8000-00000000000c";
const SECRET = "m".repeat(40);
const MALL = { "x-mall-client": SECRET };
const h = setupApp({ MALL_CLIENT_SECRETS: SECRET });

async function listed(
  shopId: string,
  slug: string,
  o: { name?: string; description?: string; price?: number; onHand?: number; cat?: string } = {}
) {
  const { product, variant } = await seedProduct(h().db, shopId, {
    slug,
    price: o.price ?? 50000,
    onHand: o.onHand ?? 10,
  });
  await h()
    .db.update(products)
    .set({
      name: o.name ?? slug,
      description: o.description ?? "",
      platformCategoryId: await seedPlatformCategory(h().db, o.cat),
    })
    .where(eq(products.id, product.id));
  return { product, variant };
}

const get = (url: string, headers: Record<string, string> = MALL) =>
  h().app.inject({ url: `/store/v1/mall${url}`, headers });
const slugs = async (url: string) =>
  ((await get(url)).json().data.items as { slug: string }[]).map((p) => p.slug).sort();

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await seedShop(h().db, SHOP_C, "toko-c");
  await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
  await seedSubscription(h().db, SHOP_B, { plan: "tumbuh" });
  await seedSubscription(h().db, SHOP_C, { status: "past_due" });
});

describe("mall catalog", () => {
  it("lists listed products across eligible shops with their shop", async () => {
    await listed(SHOP_A, "kaos-a");
    await listed(SHOP_B, "kaos-b");
    await listed(SHOP_C, "kaos-c");
    const res = await get("/products");
    expect(res.statusCode).toBe(200);
    const { items, total } = res.json().data;
    expect(total).toBe(2);
    const a = items.find((p: { slug: string }) => p.slug === "kaos-a");
    expect(a).toMatchObject({
      shop: { id: SHOP_A, slug: "toko-a", name: "Toko toko-a" },
      platform_category_id: await seedPlatformCategory(h().db),
    });
  });

  it("hides every non-listed case", async () => {
    const cases: [string, (id: string, variantId: string) => Promise<unknown>][] = [
      ["suspended", () => h().db.update(shops).set(SUSPENDED).where(eq(shops.id, SHOP_A))],
      ["demo", () => h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A))],
      ["sandbox", () => h().db.update(shops).set({ isSandbox: true }).where(eq(shops.id, SHOP_A))],
      [
        "in setup",
        () =>
          h()
            .db.update(shopSubscriptions)
            .set({ status: "setup" })
            .where(eq(shopSubscriptions.shopId, SHOP_A)),
      ],
      [
        "cancelled",
        () =>
          h()
            .db.update(shopSubscriptions)
            .set({ status: "cancelled" })
            .where(eq(shopSubscriptions.shopId, SHOP_A)),
      ],
      [
        "no subscription",
        () => h().db.delete(shopSubscriptions).where(eq(shopSubscriptions.shopId, SHOP_A)),
      ],
      [
        "archived",
        (id) => h().db.update(products).set({ status: "archived" }).where(eq(products.id, id)),
      ],
      [
        "draft",
        (id) => h().db.update(products).set({ status: "draft" }).where(eq(products.id, id)),
      ],
      [
        "no platform category",
        (id) =>
          h().db.update(products).set({ platformCategoryId: null }).where(eq(products.id, id)),
      ],
      [
        "inactive platform category",
        () =>
          h()
            .db.update(platformCategories)
            .set({ active: false })
            .where(eq(platformCategories.slug, "pakaian-wanita")),
      ],
      [
        "no active variant",
        (_id, v) => h().db.update(variants).set({ status: "removed" }).where(eq(variants.id, v)),
      ],
    ];
    for (const [name, apply] of cases) {
      const { product, variant } = await listed(SHOP_A, `p-${name.replaceAll(" ", "-")}`);
      await apply(product.id, variant.id);
      const slug = product.slug;
      expect({ name, list: await slugs("/products") }).toEqual({ name, list: [] });
      expect({ name, search: await slugs(`/products?search=${slug}`) }).toEqual({
        name,
        search: [],
      });
      expect({ name, shop: await slugs("/products?shop=toko-a") }).toEqual({ name, shop: [] });
      expect({ name, detail: (await get(`/products/toko-a/${slug}`)).statusCode }).toEqual({
        name,
        detail: 404,
      });
      // reset for the next case
      await h().db.delete(variants).where(eq(variants.productId, product.id));
      await h().db.delete(products).where(eq(products.id, product.id));
      await h()
        .db.update(shops)
        .set({ status: "active", suspendedReason: null, suspendedAt: null, isDemo: false })
        .where(eq(shops.id, SHOP_A));
      await h().db.delete(shopSubscriptions).where(eq(shopSubscriptions.shopId, SHOP_A));
      await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
      await h().db.update(platformCategories).set({ active: true });
    }
  });

  it("listedOnMall agrees with isMallEligible", async () => {
    // A: listed. B: its only categorised product sits in a deactivated category.
    // C: an active subscription, but its only categorised product has no active variant.
    await listed(SHOP_A, "kaos-a");
    await listed(SHOP_B, "teh-b", { cat: "minuman" });
    await h()
      .db.update(platformCategories)
      .set({ active: false })
      .where(eq(platformCategories.slug, "minuman"));
    await h().db.delete(shopSubscriptions).where(eq(shopSubscriptions.shopId, SHOP_C));
    await seedSubscription(h().db, SHOP_C);
    const c = await listed(SHOP_C, "kaos-c");
    await h().db.update(variants).set({ status: "removed" }).where(eq(variants.id, c.variant.id));
    const listedShops = new Set(
      ((await get("/products")).json().data.items as { shop: { id: string } }[]).map(
        (p) => p.shop.id
      )
    );
    expect([...listedShops]).toEqual([SHOP_A]);
    for (const id of [SHOP_A, SHOP_B, SHOP_C]) {
      // system: the test reads across shops like the mall does.
      const eligible = await withSystem(h().db, (tx) => isMallEligible(tx, id));
      expect({ id, eligible }).toEqual({ id, eligible: listedShops.has(id) });
    }
    expect((await get("/shops/toko-b")).statusCode).toBe(404);
    expect((await get("/shops/toko-c")).statusCode).toBe(404);
  });

  it("search matches name and description by prefix, ranked", async () => {
    await listed(SHOP_A, "kemeja", { name: "Kemeja Flanel", description: "bahan kaos lembut" });
    await listed(SHOP_B, "kaos-polos", { name: "Kaos Polos Hitam" });
    await listed(SHOP_B, "topi", { name: "Topi" });
    const items = (await get("/products?search=kao")).json().data.items as { slug: string }[];
    expect(items.map((p) => p.slug)).toEqual(["kaos-polos", "kemeja"]);
    expect(await slugs("/products?search=polos%20hitam")).toEqual(["kaos-polos"]);
  });

  it("tsquery syntax never errors", async () => {
    await listed(SHOP_A, "kaos");
    for (const q of ["kaos & | !", "'", ":*", "-", "🙂", "a".repeat(100), "(kaos) <-> x"]) {
      const res = await get(`/products?search=${encodeURIComponent(q)}`);
      expect({ q, status: res.statusCode }).toEqual({ q, status: 200 });
    }
    expect(await slugs(`/products?search=${encodeURIComponent("-")}`)).toEqual(["kaos"]);
  });

  it("category filter includes children", async () => {
    await listed(SHOP_A, "blus", { cat: "pakaian-wanita" });
    await listed(SHOP_B, "teh", { cat: "minuman" });
    expect(await slugs("/products?category=fashion")).toEqual(["blus"]);
    expect(await slugs("/products?category=pakaian-wanita")).toEqual(["blus"]);
    expect(await slugs("/products?category=minuman")).toEqual(["teh"]);
    expect(await slugs("/products?category=tidak-ada")).toEqual([]);
  });

  it("filters by shop", async () => {
    await listed(SHOP_A, "kaos-a");
    await listed(SHOP_B, "kaos-b");
    expect(await slugs("/products?shop=toko-b")).toEqual(["kaos-b"]);
    expect(await slugs("/products?shop=toko-c")).toEqual([]);
  });

  it("sorts by price and newest, and pages", async () => {
    // Explicit times: rows inserted back to back can share a timestamp.
    const at = (slug: string, iso: string) =>
      h()
        .db.update(products)
        .set({ createdAt: new Date(iso) })
        .where(eq(products.slug, slug));
    await listed(SHOP_A, "murah", { price: 10000 });
    await listed(SHOP_B, "mahal", { price: 90000 });
    await listed(SHOP_A, "sedang", { price: 50000 });
    await at("murah", "2026-12-01T00:00:00Z");
    await at("mahal", "2026-12-02T00:00:00Z");
    await at("sedang", "2026-12-03T00:00:00Z");
    const order = async (q: string) =>
      ((await get(`/products?${q}`)).json().data.items as { slug: string }[]).map((p) => p.slug);
    expect(await order("sort=price_asc")).toEqual(["murah", "sedang", "mahal"]);
    expect(await order("sort=price_desc")).toEqual(["mahal", "sedang", "murah"]);
    expect(await order("sort=newest")).toEqual(["sedang", "mahal", "murah"]);
    const page2 = (await get("/products?sort=price_asc&page=2&page_size=2")).json().data;
    expect(page2).toMatchObject({ total: 3, items: [{ slug: "mahal" }] });
  });

  it("mall availability uses the mall buffer", async () => {
    await listed(SHOP_A, "kaos", { onHand: 5 });
    await h()
      .db.update(salesChannels)
      .set({ stockBuffer: 3 })
      .where(eq(salesChannels.type, "mall"));
    const [item] = (await get("/products")).json().data.items;
    expect(item.variants[0].available).toBe(2);
    const storefront = await h().app.inject({ url: "/store/v1/products/kaos?shop=toko-a" });
    expect(storefront.json().data.variants[0].available).toBe(5);
  });

  it("detail by shop and slug", async () => {
    await listed(SHOP_A, "kaos");
    const res = await get("/products/toko-a/kaos");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ slug: "kaos", shop: { slug: "toko-a" } });
    const wrong = await get("/products/toko-b/kaos");
    expect(wrong.statusCode).toBe(404);
    expect(wrong.json().message).toBe("Produk tidak ditemukan");
  });

  it("shop header", async () => {
    await listed(SHOP_A, "kaos");
    expect((await get("/shops/toko-a")).json().data).toEqual({
      id: SHOP_A,
      slug: "toko-a",
      name: "Toko toko-a",
    });
    const c = await get("/shops/toko-c");
    expect(c.statusCode).toBe(404);
    expect(c.json().message).toBe("Toko tidak tersedia di mall");
  });

  it("lists active platform categories", async () => {
    const res = await get("/categories");
    expect(res.json().data).toHaveLength(10);
    expect(res.json().data[0]).toMatchObject({ slug: "fashion", parent_id: null });
  });

  it("needs the mall credential", async () => {
    for (const url of ["/products", "/categories", "/shops/toko-a", "/products/toko-a/kaos"]) {
      expect((await get(url, {})).statusCode).toBe(401);
    }
  });

  it("repeat request answers 304 with the ETag", async () => {
    await listed(SHOP_A, "kaos");
    const first = await get("/products");
    const etag = String(first.headers.etag);
    expect((await get("/products", { ...MALL, "if-none-match": etag })).statusCode).toBe(304);
  });
});
