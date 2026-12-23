import { eq } from "drizzle-orm";
import {
  seedPlatformCategory,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { orders, products, shops, variants } from "../../../db/schema/index.js";

const SECRET = "m".repeat(40);
const MALL = { "x-mall-client": SECRET };
const h = setupApp({ MALL_CLIENT_SECRETS: SECRET });
const store = storeClient(h);
let a: string;
let b: string;

async function listed(shopId: string, slug: string) {
  const { product, variant } = await seedProduct(h().db, shopId, {
    slug,
    onHand: 5,
    price: 10000,
  });
  await h()
    .db.update(products)
    .set({ platformCategoryId: await seedPlatformCategory(h().db) })
    .where(eq(products.id, product.id));
  return variant.id;
}

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await h().db.update(shops).set({ domain: "toko-a.id" }).where(eq(shops.id, SHOP_A));
  await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
  await seedSubscription(h().db, SHOP_B, { plan: "tumbuh" });
  a = await listed(SHOP_A, "kaos");
  b = await listed(SHOP_B, "topi");
});

const mallCheckout = (cart: Record<string, string>, shop: string, headers = {}) =>
  store.checkout(cart, {
    expected_total: 10000,
    shops: [shop],
    url: "/store/v1/mall/checkout",
    headers,
  });

describe("mall checkout", () => {
  it("answers 401 without the mall client header", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await mallCheckout(cart, SHOP_A);
    expect(res.statusCode).toBe(401);
  });

  it("places a mall order with the plan's fee snapshotted", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await mallCheckout(cart, SHOP_A, MALL);
    expect(res.statusCode).toBe(201);
    const [order] = await h().db.select().from(orders);
    const channel = await h().db.query.salesChannels.findFirst({
      where: (c, { eq: is }) => is(c.id, order!.channelId),
    });
    expect(channel?.type).toBe("mall");
    expect(order?.platformFeeBps).toBe(300);
  });

  it("keeps no ad click on a mall order", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, {
      expected_total: 10000,
      shops: [SHOP_A],
      url: "/store/v1/mall/checkout",
      headers: MALL,
      extra: {
        ad_click: {
          utm_campaign: "promo",
          ad_id: "120385",
          clicked_at: new Date(Date.now() - 86_400_000).toISOString(),
        },
      },
    });
    expect(res.statusCode).toBe(201);
    const [row] = await h().db.select().from(orders);
    expect(row?.adClick).toBeNull();
  });

  it("refuses a product the seller kept off the mall", async () => {
    const kept = (await seedProduct(h().db, SHOP_A, { slug: "polos", onHand: 5, price: 10000 }))
      .variant.id;
    const cart = await store.newCart();
    await store.add(cart, kept, 1);
    const res = await mallCheckout(cart, SHOP_A, MALL);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Produk Kaos tidak dijual di mall");
    expect(await h().db.select().from(orders)).toHaveLength(0);
  });

  it("rejects an ineligible shop and holds no stock", async () => {
    await h()
      .db.update(products)
      .set({ platformCategoryId: null })
      .where(eq(products.shopId, SHOP_A));
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await mallCheckout(cart, SHOP_A, MALL);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Toko tidak tersedia di mall");
    expect(await h().db.select().from(orders)).toHaveLength(0);
    const [v] = await h().db.select().from(variants).where(eq(variants.id, a));
    expect(v?.reserved).toBe(0);
  });

  it("lists a buyer's orders across shops on the mall, and one shop's on its storefront", async () => {
    const buyer = await store.login("a@x.com");
    for (const [variant, shop] of [
      [a, SHOP_A],
      [b, SHOP_B],
    ] as const) {
      const cart = await store.newCart();
      await store.add(cart, variant, 1);
      const res = await mallCheckout(cart, shop, { ...MALL, ...buyer });
      expect(res.statusCode).toBe(201);
    }
    const mall = await h().app.inject({
      url: "/store/v1/mall/me/orders",
      headers: { ...MALL, ...buyer },
    });
    expect(mall.json().data.items).toHaveLength(2);
    const own = await h().app.inject({
      url: "/store/v1/me/orders",
      headers: { ...buyer, "x-shop-host": "toko-a.id" },
    });
    expect(own.statusCode).toBe(200);
    expect(own.json().data.items.map((o: { shop_id: string }) => o.shop_id)).toEqual([SHOP_A]);

    const [first] = mall.json().data.items as { id: string }[];
    const one = await h().app.inject({
      url: `/store/v1/mall/me/orders/${first?.id}`,
      headers: { ...MALL, ...buyer },
    });
    expect(one.statusCode).toBe(200);
    expect(one.json().data.timeline.length).toBeGreaterThan(0);
    const other = await store.login("z@x.com");
    const stranger = await h().app.inject({
      url: `/store/v1/mall/me/orders/${first?.id}`,
      headers: { ...MALL, ...other },
    });
    expect(stranger.statusCode).toBe(404);
  });
});

describe("mall routes are off", () => {
  const plain = setupApp();
  it("without MALL_CLIENT_SECRETS", async () => {
    const res = await plain().app.inject({ method: "POST", url: "/store/v1/mall/checkout" });
    expect(res.statusCode).toBe(404);
  });
});

describe("mall routes in single-shop mode", () => {
  const single = setupApp({ MALL_CLIENT_SECRETS: SECRET, SINGLE_SHOP_ID: SHOP_A });
  it("are absent", async () => {
    const res = await single().app.inject({
      method: "POST",
      url: "/store/v1/mall/checkout",
      headers: MALL,
    });
    expect(res.statusCode).toBe(404);
  });
});
