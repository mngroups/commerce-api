import { eq } from "drizzle-orm";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { products, shopSubscriptions } from "../../../db/schema/index.js";

const h = setupApp({ PLATFORM_HOST_SUFFIX: ".omza.mngroup.id" });
const MANAGE = ["shop.product:manage"];
const SEO = { seo_title: "Kaos Katun Terbaik", seo_description: "Kaos katun adem untuk harian." };
const product = {
  name: "Baru",
  status: "active",
  variants: [{ sku: "BARU-1", options: {}, price: 10000, weight_grams: 100 }],
};

const create = async (payload: object) =>
  h().app.inject({
    method: "POST",
    url: "/v1/catalog/products",
    headers: await h().as(MANAGE),
    payload,
  });
const update = async (id: string, payload: object) =>
  h().app.inject({
    method: "PATCH",
    url: `/v1/catalog/products/${id}`,
    headers: await h().as(MANAGE),
    payload,
  });
const storeView = (slug: string) =>
  h().app.inject({
    url: `/store/v1/products/${slug}`,
    headers: { "x-shop-host": "toko-a.omza.mngroup.id" },
  });

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
});

describe("product SEO on tumbuh", () => {
  beforeEach(async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
  });

  it("saves the SEO texts on create and update, shows them in detail and the store view", async () => {
    const res = await create({ ...product, ...SEO });
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject(SEO);
    const id = res.json().data.id;
    const detail = await h().app.inject({
      url: `/v1/catalog/products/${id}`,
      headers: await h().as(MANAGE),
    });
    expect(detail.json().data).toMatchObject(SEO);
    const view = await storeView(res.json().data.slug);
    expect(view.json().data).toMatchObject(SEO);
    const changed = await update(id, { seo_title: "Judul baru", seo_description: "  " });
    expect(changed.json().data).toMatchObject({ seo_title: "Judul baru", seo_description: null });
  });

  it("refuses texts over the limits", async () => {
    expect((await create({ ...product, seo_title: "x".repeat(71) })).statusCode).toBe(422);
    expect((await create({ ...product, seo_description: "x".repeat(161) })).statusCode).toBe(422);
  });

  it("hides the texts in the store view after a downgrade, keeping them stored", async () => {
    const res = await create({ ...product, ...SEO });
    await h()
      .db.update(shopSubscriptions)
      .set({ planCode: "mulai" })
      .where(eq(shopSubscriptions.shopId, SHOP_A));
    const view = await storeView(res.json().data.slug);
    expect(view.json().data).toMatchObject({ seo_title: null, seo_description: null });
    const [row] = await h().db.select().from(products).where(eq(products.id, res.json().data.id));
    expect(row?.seoTitle).toBe(SEO.seo_title);
  });
});

describe("product SEO on mulai", () => {
  beforeEach(async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
  });

  it("refuses writing SEO texts with 403 on create and update", async () => {
    const res = await create({ ...product, ...SEO });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe("SEO per produk tersedia mulai paket Tumbuh");
    const { product: p } = await seedProduct(h().db, SHOP_A);
    const upd = await update(p.id, { seo_description: "Deskripsi" });
    expect(upd.statusCode).toBe(403);
    expect(upd.json().message).toBe("SEO per produk tersedia mulai paket Tumbuh");
  });

  it("still saves products without SEO texts, and clearing them is allowed", async () => {
    expect((await create({ ...product, seo_title: null })).statusCode).toBe(201);
    const { product: p } = await seedProduct(h().db, SHOP_A);
    const upd = await update(p.id, { seo_title: null, seo_description: "" });
    expect(upd.statusCode).toBe(200);
  });

  it("returns null SEO in the store view even when texts are stored", async () => {
    const { product: p } = await seedProduct(h().db, SHOP_A);
    await h()
      .db.update(products)
      .set({ seoTitle: "Tersimpan", seoDescription: "Tersimpan juga" })
      .where(eq(products.id, p.id));
    const view = await storeView(p.slug);
    expect(view.statusCode).toBe(200);
    expect(view.json().data).toMatchObject({ seo_title: null, seo_description: null });
  });
});
