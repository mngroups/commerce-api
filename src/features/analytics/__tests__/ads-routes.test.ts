import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { seedOrder, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  adSpendDaily,
  analyticsEvents,
  metaAdConnections,
  orders,
} from "../../../db/schema/index.js";

const h = setupApp({ PLATFORM_HOST_SUFFIX: ".omza.mngroup.id", META_ADS_SHOP_IDS: "*" });
const VIEW = ["shop.order:view"];
const DAY = 24 * 3600_000;

let channels: Awaited<ReturnType<typeof seedShop>>;
beforeEach(async () => {
  channels = await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

const ads = async (query = "", perms = VIEW) =>
  h().app.inject({ url: `/v1/analytics/ads${query}`, headers: await h().as(perms) });

const click = (extra: object = {}) => ({
  utm_source: "facebook",
  utm_medium: "paid",
  utm_campaign: "Promo Desember",
  utm_content: "Video 1",
  ad_id: "120385",
  campaign_id: "900001",
  clicked_at: new Date().toISOString(),
  ...extra,
});

async function event(shopId: string, extra: object = {}, occurredAt = new Date()) {
  await h()
    .db.insert(analyticsEvents)
    .values({
      shopId,
      type: "page_view",
      visitorId: randomUUID(),
      sessionId: randomUUID(),
      path: "/",
      source: "facebook",
      device: "mobile",
      utmSource: "facebook",
      utmCampaign: "Promo Desember",
      utmContent: "Video 1",
      adId: "120385",
      campaignId: "900001",
      occurredAt,
      ...extra,
    });
}

async function paid(
  shopId: string,
  opts: { total?: number; paidAt?: Date | null; adClick?: object | null; channelId?: string } = {}
) {
  const o = await seedOrder(h().db, shopId);
  await h()
    .db.update(orders)
    .set({
      status: "paid",
      total: opts.total ?? 150000,
      paidAt: opts.paidAt === undefined ? new Date() : opts.paidAt,
      adClick: (opts.adClick === undefined ? click() : opts.adClick) as never,
      channelId: opts.channelId ?? channels.ownStore.id,
    })
    .where(eq(orders.id, o.id));
  return o;
}

describe("GET /v1/analytics/ads", () => {
  it("reports sessions and paid revenue per campaign and ad on Tumbuh", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await event(SHOP_A);
    await event(SHOP_A, { type: "add_to_cart" }); // a second session that added to cart
    await paid(SHOP_A, { total: 150000 });
    await paid(SHOP_A, { total: 99000, adClick: null }); // no ad click: not in the report
    await paid(SHOP_A, { total: 990000, channelId: channels.mall.id }); // not own store

    const res = await ads();
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d).toMatchObject({ range: 30, timezone: "Asia/Makassar" });
    expect(d.tracking_since).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(d.campaigns).toHaveLength(1);
    expect(d.campaigns[0]).toMatchObject({
      key: "900001",
      campaign_id: "900001",
      name: "Promo Desember",
      source: "facebook",
      sessions: 2,
      add_to_cart: 1,
      paid_orders: 1,
      revenue: 150000,
      ads_manager_url:
        "https://adsmanager.facebook.com/adsmanager/manage/campaigns?selected_campaign_ids=900001",
    });
    expect(d.campaigns[0].ads).toEqual([
      {
        key: "120385",
        ad_id: "120385",
        name: "Video 1",
        sessions: 2,
        add_to_cart: 1,
        paid_orders: 1,
        revenue: 150000,
        spend: null,
        roas: null,
        ads_manager_url:
          "https://adsmanager.facebook.com/adsmanager/manage/ads?selected_ad_ids=120385",
      },
    ]);
  });

  it("ignores unpaid orders, orders paid out of range and events out of range", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    const o = await seedOrder(h().db, SHOP_A);
    await h()
      .db.update(orders)
      .set({ adClick: click() as never, channelId: channels.ownStore.id })
      .where(eq(orders.id, o.id)); // unpaid
    await paid(SHOP_A, { paidAt: new Date(Date.now() - 20 * DAY) });
    await event(SHOP_A, {}, new Date(Date.now() - 20 * DAY));

    const week = (await ads("?range=7")).json().data;
    expect(week.campaigns).toEqual([]);
    expect(week.tracking_since).not.toBeNull(); // the first ad order, any time

    const month = (await ads("?range=30")).json().data;
    expect(month.campaigns[0]).toMatchObject({ sessions: 1, paid_orders: 1, revenue: 150000 });
  });

  it("answers 403 with the upsell on Mulai, before any report query", async () => {
    await event(SHOP_A);
    const res = await ads();
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.json())).toContain("Laporan iklan tersedia mulai paket Tumbuh");
  });

  it("allows 90 days on Tumbuh and refuses an unknown range", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    expect((await ads("?range=90")).statusCode).toBe(200);
    expect((await ads("?range=14")).statusCode).toBe(422);
  });

  it("needs shop.order:view", async () => {
    expect((await ads("", ["shop.product:view"])).statusCode).toBe(403);
  });

  it("never shows another shop's rows", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await event(SHOP_B);
    await paid(SHOP_B);
    const d = (await ads()).json().data;
    expect(d.campaigns).toEqual([]);
    expect(d.tracking_since).toBeNull();
  });
});

describe("GET /v1/analytics/ads cost", () => {
  const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
  const connect = (extra: Partial<typeof metaAdConnections.$inferInsert> = {}) =>
    h()
      .db.insert(metaAdConnections)
      .values({
        shopId: SHOP_A,
        status: "active",
        tokenSealed: "sealed",
        connectedBy: "u-1",
        adAccountId: "5550001",
        currency: "IDR",
        spendSince: day(40),
        lastSyncedAt: new Date("2026-12-24T01:00:00Z"),
        ...extra,
      });
  const spend = (ago: number, amount: string, adId = "120385") =>
    h()
      .db.insert(adSpendDaily)
      .values({
        shopId: SHOP_A,
        adAccountId: "5550001",
        date: day(ago),
        adId,
        campaignId: "900001",
        adName: "Video 1",
        campaignName: "Promo Desember",
        spend: amount,
        currency: "IDR",
      });

  beforeEach(async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await event(SHOP_A);
  });

  it("has cost null and null spend/roas without a connection", async () => {
    const d = (await ads()).json().data;
    expect(d.cost).toBeNull();
    expect(d.campaigns[0]).toMatchObject({ spend: null, roas: null });
    expect(d.campaigns[0].ads[0]).toMatchObject({ spend: null, roas: null });
  });

  it("returns spend, roas and act= links for a connected account", async () => {
    await connect();
    await spend(1, "30000");
    await spend(2, "20000.50");
    await paid(SHOP_A, { total: 150000 });
    const d = (await ads()).json().data;
    expect(d.cost).toEqual({
      ad_account_id: "5550001",
      spend_since: day(40),
      fetched_at: "2026-12-24T01:00:00.000Z",
      needs_reconnect: false,
    });
    expect(d.campaigns[0]).toMatchObject({ spend: 50001, roas: 3 });
    expect(d.campaigns[0].ads_manager_url).toContain("act=5550001");
    expect(d.campaigns[0].ads[0].ads_manager_url).toContain("act=5550001");
  });

  it("counts ROAS revenue only from spend_since on a 90 day range", async () => {
    await connect({ spendSince: day(10) });
    await spend(3, "100000");
    await spend(30, "999999"); // before spend_since: not counted
    await paid(SHOP_A, { total: 200000, paidAt: new Date(Date.now() - 3 * DAY) });
    await paid(SHOP_A, { total: 800000, paidAt: new Date(Date.now() - 30 * DAY) });
    const d = (await ads("?range=90")).json().data;
    expect(d.cost.spend_since).toBe(day(10));
    expect(d.campaigns[0]).toMatchObject({ revenue: 1000000, spend: 100000, roas: 2 });
  });

  it("shows a spend-only ad and keeps the last cost on reconnect", async () => {
    await connect({ status: "reconnect" });
    await spend(1, "5000", "777");
    const d = (await ads()).json().data;
    expect(d.cost.needs_reconnect).toBe(true);
    const c = d.campaigns[0];
    expect(c.spend).toBe(5000);
    expect(c.ads.find((a: { ad_id: string }) => a.ad_id === "777")).toMatchObject({
      sessions: 0,
      spend: 5000,
    });
  });

  it.each([
    ["a non-IDR account", { currency: "USD" }],
    ["a never-synced connection", { spendSince: null }],
    ["a pending account", { status: "pending_account" as const }],
  ])("has cost null for %s", async (_n, extra) => {
    await connect(extra);
    await spend(1, "5000");
    const d = (await ads()).json().data;
    expect(d.cost).toBeNull();
    expect(d.campaigns[0]).toMatchObject({ spend: null, roas: null });
  });
});

describe("GET /v1/analytics/ads cost when not allowlisted", () => {
  const off = setupApp({ PLATFORM_HOST_SUFFIX: ".omza.mngroup.id", META_ADS_SHOP_IDS: SHOP_B });
  it("has cost null after the shop leaves the rollout list", async () => {
    await seedShop(off().db, SHOP_A);
    await seedSubscription(off().db, SHOP_A, { plan: "tumbuh" });
    await off().db.insert(metaAdConnections).values({
      shopId: SHOP_A,
      status: "active",
      tokenSealed: "sealed",
      connectedBy: "u-1",
      adAccountId: "5550001",
      currency: "IDR",
      spendSince: "2026-01-01",
    });
    const res = await off().app.inject({
      url: "/v1/analytics/ads",
      headers: await off().as(VIEW),
    });
    expect(res.json().data.cost).toBeNull();
  });
});
