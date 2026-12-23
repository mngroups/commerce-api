import { eq } from "drizzle-orm";
import { markSandbox, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { aiCrawlDaily, shops } from "../../../db/schema/index.js";
import { CRAWLS_PER_MINUTE, createAnalyticsService, purgeOldEvents } from "../service.js";

const HOST = "toko-a.omza.mngroup.id";
const h = setupApp({ PLATFORM_HOST_SUFFIX: ".omza.mngroup.id" });
const VIEW = ["shop.order:view"];
const caller = { shopId: SHOP_A } as never;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

const crawl = (payload: object = { operator: "openai", page_kind: "product" }, host = HOST) =>
  h().app.inject({
    method: "POST",
    url: "/store/v1/crawls",
    headers: { "x-shop-host": host },
    payload,
  });
const rows = () => h().db.select().from(aiCrawlDaily);
const report = async (query = "") =>
  (await h().app.inject({ url: `/v1/analytics${query}`, headers: await h().as(VIEW) })).json().data
    .ai_crawls;
const service = () => createAnalyticsService(h().db);
const shopA = async () => (await h().db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]!;

describe("POST /store/v1/crawls", () => {
  it("counts hits per shop day, operator and page kind, and answers 204", async () => {
    const res = await crawl();
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe("");
    await crawl();
    await crawl({ operator: "openai", page_kind: "home" });
    await crawl({ operator: "anthropic", page_kind: "product" });
    const all = await rows();
    expect(all).toHaveLength(3);
    expect(all.find((r) => r.operator === "openai" && r.pageKind === "product")?.hits).toBe(2);
    expect(all.every((r) => r.shopId === SHOP_A)).toBe(true);
  });

  it("drops hits for sandbox, demo and unknown shops without an error", async () => {
    await markSandbox(h().db);
    expect((await crawl()).statusCode).toBe(204);
    await markSandbox(h().db, SHOP_A, false);
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    expect((await crawl()).statusCode).toBe(204);
    expect((await crawl(undefined, "nope.omza.mngroup.id")).statusCode).toBe(204);
    expect(await rows()).toHaveLength(0);
  });

  it("refuses an invalid body", async () => {
    const bad = await crawl({ operator: "nobody", page_kind: "product" });
    expect(bad.statusCode).toBe(422);
  });

  it("stops recording past the per-minute budget but keeps answering 204", async () => {
    const shop = await shopA();
    const now = new Date("2026-12-23T03:00:10Z");
    const input = { operator: "openai", page_kind: "home" } as const;
    const svc = service();
    for (let i = 0; i < CRAWLS_PER_MINUTE + 5; i++) await svc.trackCrawl(shop, input, now);
    expect((await rows())[0]?.hits).toBe(CRAWLS_PER_MINUTE);
    await svc.trackCrawl(shop, input, new Date(now.getTime() + 60_000));
    expect((await rows())[0]?.hits).toBe(CRAWLS_PER_MINUTE + 1);
  });
});

describe("GET /v1/analytics ai_crawls", () => {
  it("is locked and empty on Mulai, though hits are collected", async () => {
    await crawl();
    const d = await report("?range=7");
    expect(d).toEqual({ locked: true, total: 0, by_operator: [], by_day: [], by_page_kind: [] });
    expect(await rows()).toHaveLength(1);
  });

  it("sums the range in the shop's timezone, zero-filled by day, most hits first", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    const shop = await shopA();
    const svc = service();
    // Shop zone is WITA (UTC+8): 17:00Z on the 22nd is already the 23rd there.
    const at = (iso: string) => new Date(iso);
    await svc.trackCrawl(
      shop,
      { operator: "openai", page_kind: "product" },
      at("2026-12-22T17:00:00Z")
    );
    await svc.trackCrawl(
      shop,
      { operator: "openai", page_kind: "home" },
      at("2026-12-23T01:00:00Z")
    );
    await svc.trackCrawl(
      shop,
      { operator: "anthropic", page_kind: "product" },
      at("2026-12-20T03:00:00Z")
    );
    // Outside the 7-day range.
    await svc.trackCrawl(
      shop,
      { operator: "meta", page_kind: "other" },
      at("2026-12-10T03:00:00Z")
    );
    const now = at("2026-12-23T04:00:00Z");
    const d = (await svc.summary(caller, 7, now)).ai_crawls;
    expect(d.locked).toBe(false);
    expect(d.total).toBe(3);
    expect(d.by_operator).toEqual([
      { operator: "openai", hits: 2 },
      { operator: "anthropic", hits: 1 },
    ]);
    expect(d.by_page_kind).toEqual([
      { page_kind: "product", hits: 2 },
      { page_kind: "home", hits: 1 },
    ]);
    expect(d.by_day).toHaveLength(7);
    expect(d.by_day[0]).toEqual({ day: "2026-12-17", hits: 0 });
    expect(d.by_day.find((x) => x.day === "2026-12-20")?.hits).toBe(1);
    expect(d.by_day.at(-1)).toEqual({ day: "2026-12-23", hits: 2 });
    // 30 days reaches the older hit too.
    expect((await svc.summary(caller, 30, now)).ai_crawls.total).toBe(4);
  });

  it("keeps shops apart", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await crawl(undefined, "toko-b.omza.mngroup.id");
    expect((await report()).total).toBe(0);
  });
});

describe("crawl retention", () => {
  it("purges days older than 90 days along with the events", async () => {
    const now = new Date("2026-12-23T00:00:00Z");
    await h()
      .db.insert(aiCrawlDaily)
      .values([
        { shopId: SHOP_A, day: "2026-09-01", operator: "openai", pageKind: "home", hits: 3 },
        { shopId: SHOP_A, day: "2026-12-20", operator: "openai", pageKind: "home", hits: 1 },
      ]);
    await purgeOldEvents(h().db, now);
    expect((await rows()).map((r) => r.day)).toEqual(["2026-12-20"]);
  });
});
