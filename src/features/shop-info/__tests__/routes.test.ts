import { eq } from "drizzle-orm";
import {
  markSandbox,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { outbox, shopSubscriptions, shops } from "../../../db/schema/index.js";

const h = setupApp({ PLATFORM_HOST_SUFFIX: ".omza.mngroup.id" });
const MANAGE = ["shop.settings:manage"];
const PRODUCT_MANAGE = ["shop.product:manage"];
const INFO = {
  story: "Kami menjual kaos sejak 2019.",
  shipping_policy: { processing_days: 2, note: "Dikirim dari Denpasar." },
  return_policy: { accepted: true, days: 7, fee_paid_by: "buyer", conditions: "Label masih ada." },
  faq: [{ question: "Ada COD?", answer: "Ada." }],
};
const EMPTY = { story: null, shipping_policy: null, return_policy: null, faq: [] };
const FAQ = [{ question: "Bahan?", answer: "Katun." }];
const HOST = { "x-shop-host": "toko-a.omza.mngroup.id" };

const get = async (perms = MANAGE) =>
  h().app.inject({ url: "/v1/shop/info", headers: await h().as(perms) });
const put = async (payload: unknown, perms = MANAGE) =>
  h().app.inject({
    method: "PUT",
    url: "/v1/shop/info",
    payload: payload as object,
    headers: await h().as(perms),
  });
const view = () => h().app.inject({ url: "/store/v1/storefront", headers: HOST });
const createProduct = async (extra: object) =>
  h().app.inject({
    method: "POST",
    url: "/v1/catalog/products",
    headers: await h().as(PRODUCT_MANAGE),
    payload: {
      name: "Baru",
      status: "active",
      variants: [{ sku: "BARU-1", options: {}, price: 10000, weight_grams: 100 }],
      ...extra,
    },
  });
const patchProduct = async (id: string, payload: object) =>
  h().app.inject({
    method: "PATCH",
    url: `/v1/catalog/products/${id}`,
    headers: await h().as(PRODUCT_MANAGE),
    payload,
  });
const storeProduct = (slug: string) =>
  h().app.inject({ url: `/store/v1/products/${slug}`, headers: HOST });

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
});

describe("on Mulai (no ai_visibility)", () => {
  it("reads empty and locked, and refuses a write with 403", async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ info: EMPTY, locked: true });
    const denied = await put(INFO);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().message).toBe("Info toko dan visibilitas AI tersedia mulai paket Tumbuh");
    expect((await get()).json().data.info).toEqual(EMPTY);
  });

  it("ignores a product faq in a write and answers an empty one in the store", async () => {
    const res = await createProduct({ faq: FAQ });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.faq).toEqual([]);
    const id = res.json().data.id;
    expect((await patchProduct(id, { faq: FAQ })).json().data.faq).toEqual([]);
    expect((await storeProduct(res.json().data.slug)).json().data.faq).toEqual([]);
  });
});

describe("on Tumbuh", () => {
  beforeEach(async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
  });

  it("saves, reads back unlocked, and queues a storefront refresh", async () => {
    const saved = await put(INFO);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().data).toEqual({ info: INFO, locked: false });
    expect((await get(["shop.order:view"])).json().data).toEqual({ info: INFO, locked: false });
    const events = await h().db.select().from(outbox).where(eq(outbox.shopId, SHOP_A));
    expect(events.some((e) => e.topic === "storefront.changed")).toBe(true);
  });

  it("validates the body and needs shop.settings:manage to write", async () => {
    expect((await put({ story: "x".repeat(3001) })).statusCode).toBe(422);
    expect((await put({ faq: Array.from({ length: 21 }, () => FAQ[0]) })).statusCode).toBe(422);
    expect((await put(INFO, ["shop.order:view"])).statusCode).toBe(403);
    expect((await get(["shop.product:view"])).statusCode).toBe(403);
  });

  it("puts the info in the storefront view only while it has something to show", async () => {
    expect((await view()).json().data.shop_info).toBeNull();
    await put(INFO);
    expect((await view()).json().data.shop_info).toEqual(INFO);
    await put({});
    expect((await view()).json().data.shop_info).toBeNull();
  });

  it("keeps the product faq and shows it in the store", async () => {
    const res = await createProduct({ faq: FAQ });
    expect(res.json().data.faq).toEqual(FAQ);
    const id = res.json().data.id;
    expect((await storeProduct(res.json().data.slug)).json().data.faq).toEqual(FAQ);
    expect((await patchProduct(id, { name: "Lain" })).json().data.faq).toEqual(FAQ);
    expect((await patchProduct(id, { faq: [] })).json().data.faq).toEqual([]);
    expect(
      (await createProduct({ faq: Array.from({ length: 11 }, () => FAQ[0]) })).statusCode
    ).toBe(422);
  });

  it("keeps the data on a downgrade, drops it from the view and brings it back on upgrade", async () => {
    await put(INFO);
    const created = await createProduct({ faq: FAQ });
    const id = created.json().data.id;
    const slug = created.json().data.slug;
    await h().db.update(shopSubscriptions).set({ planCode: "mulai" });
    expect((await view()).json().data.shop_info).toBeNull();
    expect((await storeProduct(slug)).json().data.faq).toEqual([]);
    // The seller still reads what they wrote, locked, and a write does not clear the stored faq.
    expect((await get()).json().data).toEqual({ info: INFO, locked: true });
    expect((await patchProduct(id, { faq: [] })).json().data.faq).toEqual(FAQ);
    await h().db.update(shopSubscriptions).set({ planCode: "tumbuh" });
    expect((await view()).json().data.shop_info).toEqual(INFO);
    expect((await storeProduct(slug)).json().data.faq).toEqual(FAQ);
  });

  it("answers 404 for an org without a shop", async () => {
    const res = await h().app.inject({
      url: "/v1/shop/info",
      headers: await h().as(MANAGE, { orgId: "00000000-0000-4000-8000-0000000000ff" }),
    });
    expect(res.statusCode).toBe(404);
  });

  it("treats stored info the schema no longer accepts as empty", async () => {
    await h()
      .db.update(shops)
      .set({ shopInfo: { story: 5 } as never })
      .where(eq(shops.id, SHOP_A));
    expect((await get()).json().data.info).toEqual(EMPTY);
    expect((await view()).json().data.shop_info).toBeNull();
  });

  it("stays out of the way of sandbox shops' other settings", async () => {
    await markSandbox(h().db);
    await seedProduct(h().db, SHOP_A);
    expect((await get()).json().data.locked).toBe(false);
  });
});
