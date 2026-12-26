import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  markSandbox,
  seedOrder,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { analyticsEvents, orders } from "../../../db/schema/index.js";
import { EVENTS_PER_MINUTE } from "../routes.js";

const HOST = "toko-a.omza.mngroup.id";
const h = setupApp({ PLATFORM_HOST_SUFFIX: ".omza.mngroup.id" });
const VIEW = ["shop.order:view"];

let channels: Awaited<ReturnType<typeof seedShop>>;
beforeEach(async () => {
  channels = await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

const event = (extra: object = {}) => ({
  type: "page_view",
  visitor_id: randomUUID(),
  session_id: randomUUID(),
  path: "/",
  device: "mobile",
  ...extra,
});
const track = (payload: object, host = HOST) =>
  h().app.inject({
    method: "POST",
    url: "/store/v1/events",
    headers: { "x-shop-host": host },
    payload,
  });
const stored = () => h().db.select().from(analyticsEvents);
const analytics = async (query = "", perms = VIEW) =>
  h().app.inject({ url: `/v1/analytics${query}`, headers: await h().as(perms) });
const csv = async (query = "", perms = VIEW) =>
  h().app.inject({ url: `/v1/analytics/export.csv${query}`, headers: await h().as(perms) });

describe("POST /store/v1/events", () => {
  it("stores the ad fields", async () => {
    const res = await track(
      event({ utm_content: "video-1", ad_id: "120385", campaign_id: "9001" })
    );
    expect(res.statusCode).toBe(204);
    const [row] = await stored();
    expect(row).toMatchObject({ utmContent: "video-1", adId: "120385", campaignId: "9001" });
  });

  it("stores the event with its source and answers 204", async () => {
    const res = await track(
      event({ referrer_host: "l.instagram.com", utm_campaign: "promo-des", path: "/produk/kaos" })
    );
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe("");
    const [row] = await stored();
    expect(row).toMatchObject({
      shopId: SHOP_A,
      type: "page_view",
      path: "/produk/kaos",
      referrerHost: "l.instagram.com",
      utmCampaign: "promo-des",
      source: "instagram",
      device: "mobile",
    });
  });

  it("counts the shop's own host as direct", async () => {
    await track(event({ referrer_host: HOST }));
    expect((await stored())[0]?.source).toBe("direct");
  });

  it("keeps a product event for the shop's own product", async () => {
    const { product } = await seedProduct(h().db, SHOP_A);
    expect((await track(event({ type: "view_item", product_id: product.id }))).statusCode).toBe(
      204
    );
    expect((await stored())[0]?.productId).toBe(product.id);
  });

  it("silently drops a sandbox shop's event and an unknown or other shop's product", async () => {
    const { product: other } = await seedProduct(h().db, SHOP_B);
    expect((await track(event({ type: "view_item", product_id: randomUUID() }))).statusCode).toBe(
      204
    );
    expect((await track(event({ type: "view_item", product_id: other.id }))).statusCode).toBe(204);
    await markSandbox(h().db);
    expect((await track(event())).statusCode).toBe(204);
    expect(await stored()).toHaveLength(0);
  });

  it("refuses an invalid body and an unknown shop", async () => {
    const bad = await track({ ...event(), type: "purchase" });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(bad.statusCode).toBeLessThan(500);
    expect((await track(event(), "nope.omza.mngroup.id")).statusCode).toBe(404);
    expect(await stored()).toHaveLength(0);
  });

  it("rate limits per shop and visitor", async () => {
    const visitor_id = randomUUID();
    for (let i = 0; i < EVENTS_PER_MINUTE; i++) {
      expect((await track(event({ visitor_id }))).statusCode).toBe(204);
    }
    expect((await track(event({ visitor_id }))).statusCode).toBe(429);
    expect((await track(event())).statusCode).toBe(204);
  });
});

describe("GET /v1/analytics", () => {
  it("summarises 30 days by default, without sources or products on Mulai", async () => {
    const visitor = randomUUID();
    const session = randomUUID();
    const { product } = await seedProduct(h().db, SHOP_A);
    await track(event({ visitor_id: visitor, session_id: session }));
    await track(
      event({ visitor_id: visitor, session_id: session, type: "view_item", product_id: product.id })
    );
    await track(
      event({
        visitor_id: visitor,
        session_id: session,
        type: "add_to_cart",
        product_id: product.id,
      })
    );
    await track(event({ device: "desktop" }));
    const paid = async (channelId: string, total: number) => {
      const o = await seedOrder(h().db, SHOP_A);
      await h()
        .db.update(orders)
        .set({ status: "paid", paidAt: new Date(), total, channelId })
        .where(eq(orders.id, o.id));
    };
    await paid(channels.ownStore.id, 150000);
    await paid(channels.mall.id, 990000); // the mall: not the storefront's order
    await seedOrder(h().db, SHOP_A); // unpaid: not counted

    const res = await analytics();
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d).toMatchObject({
      range: 30,
      timezone: "Asia/Makassar",
      advanced: false,
      sources: null,
      products: null,
    });
    expect(d.totals.visitors).toEqual({ value: 2, previous: 0 });
    expect(d.totals.sessions).toEqual({ value: 2, previous: 0 });
    expect(d.totals.page_views).toEqual({ value: 2, previous: 0 });
    expect(d.tracking_since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(d.totals.orders).toEqual({ value: 1, previous: 0 });
    expect(d.totals.revenue).toEqual({ value: 150000, previous: 0 });
    expect(d.totals.conversion_rate).toEqual({ value: 0.5, previous: 0 });
    expect(d.funnel).toEqual({
      sessions: 2,
      product_views: 1,
      add_to_cart: 1,
      checkout: 0,
      paid: 1,
    });
    expect(d.daily).toHaveLength(30);
    expect(d.daily.at(-1)).toMatchObject({
      visitors: 2,
      page_views: 2,
      orders: 1,
      revenue: 150000,
    });
    expect(d.devices).toEqual([
      { device: "desktop", visitors: 1 },
      { device: "mobile", visitors: 1 },
    ]);
  });

  it("answers 403 for 90 days on Mulai, with the upsell", async () => {
    const res = await analytics("?range=90");
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.json())).toContain("Rentang 90 hari tersedia mulai paket Tumbuh");
    expect((await analytics("?range=7")).json().data.daily).toHaveLength(7);
    expect((await analytics("?range=14")).statusCode).toBe(422);
  });

  it("fills sources and products on Tumbuh, 90 days included", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    const { product } = await seedProduct(h().db, SHOP_A);
    const visitor = randomUUID();
    await track(event({ visitor_id: visitor, referrer_host: "www.google.co.id" }));
    await track(
      event({
        visitor_id: visitor,
        type: "view_item",
        product_id: product.id,
        referrer_host: "www.google.co.id",
      })
    );
    await track(event({ utm_source: "wa" }));
    await track(event({ utm_source: "wa" }));
    await track(event({ type: "add_to_cart", product_id: product.id }));

    const d = (await analytics("?range=90")).json().data;
    expect(d.advanced).toBe(true);
    expect(d.daily).toHaveLength(90);
    expect(d.sources).toEqual([
      { source: "whatsapp", visitors: 2, sessions: 2 },
      { source: "direct", visitors: 1, sessions: 1 },
      { source: "google", visitors: 1, sessions: 2 },
    ]);
    expect(d.products).toEqual([
      { product_id: product.id, name: "Kaos", views: 1, add_to_cart: 1 },
    ]);
  });

  it("counts a visit from an AI assistant as ai, and google stays google", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await track(event({ referrer_host: "gemini.google.com" }));
    await track(event({ utm_source: "chatgpt.com", referrer_host: "www.google.com" }));
    await track(event({ referrer_host: "www.google.com" }));
    const { sources } = (await analytics()).json().data;
    expect(sources).toEqual([
      { source: "ai", visitors: 2, sessions: 2 },
      { source: "google", visitors: 1, sessions: 1 },
    ]);
  });

  it("needs shop.order:view and keeps shops apart", async () => {
    expect((await analytics("", ["shop.product:view"])).statusCode).toBe(403);
    expect((await csv("", ["shop.product:view"])).statusCode).toBe(403);
    await track(event(), "toko-b.omza.mngroup.id");
    expect((await analytics()).json().data.totals.visitors.value).toBe(0);
  });
});

describe("GET /v1/analytics/export.csv", () => {
  it("analytics CSV still needs tumbuh", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    const res = await csv();
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.json())).toContain("paket Tumbuh");
  });

  it("is one row per day on Tumbuh", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await track(event());
    const res = await csv("?range=7");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="analisis-7d.csv"');
    const lines = res.body.trim().split("\r\n");
    expect(lines[0]).toBe(
      "date,visitors,sessions,page_views,product_views,add_to_cart,checkout,orders,revenue"
    );
    expect(lines).toHaveLength(8);
    expect(lines.at(-1)).toMatch(/^\d{4}-\d{2}-\d{2},1,1,1,0,0,0,0,0$/);
  });
});
