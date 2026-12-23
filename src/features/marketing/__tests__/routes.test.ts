import { eq } from "drizzle-orm";
import { markSandbox, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { outbox, plans, shops } from "../../../db/schema/index.js";
import { signPreviewToken } from "../../../lib/preview-token.js";

const SECRET = "p".repeat(32);
const h = setupApp({
  STOREFRONT_PREVIEW_SECRET: SECRET,
  PLATFORM_HOST_SUFFIX: ".omza.mngroup.id",
  PAYMENT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
});
const MANAGE = ["shop.settings:manage"];
const EMPTY = {
  ga4_id: null,
  meta_pixel_id: null,
  tiktok_pixel_id: null,
  google_site_verification: null,
  bing_site_verification: null,
};

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

const get = async (perms = MANAGE, orgId?: string) =>
  h().app.inject({
    url: "/v1/shop/marketing",
    headers: await h().as(perms, orgId ? { orgId } : {}),
  });
const patch = async (payload: unknown, perms = MANAGE) =>
  h().app.inject({
    method: "PATCH",
    url: "/v1/shop/marketing",
    payload: payload as object,
    headers: await h().as(perms),
  });
const storefront = (headers: Record<string, string> = {}) =>
  h().app.inject({
    url: "/store/v1/storefront",
    headers: { "x-shop-host": "toko-a.omza.mngroup.id", ...headers },
  });

describe("/v1/shop/marketing", () => {
  it("answers nulls for a shop that set nothing, to order viewers too", async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject(EMPTY);
    expect((await get(["shop.order:view"])).statusCode).toBe(200);
  });

  it("saves valid ids, upper-casing GA4 and TikTok, and queues a storefront refresh", async () => {
    const res = await patch({
      ga4_id: " g-ab12cd34 ",
      meta_pixel_id: "1234567890123",
      tiktok_pixel_id: "c1a2b3c4d5e6f7g8h9i0",
      google_site_verification: "abcDEF_123-xyz",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      ga4_id: "G-AB12CD34",
      meta_pixel_id: "1234567890123",
      tiktok_pixel_id: "C1A2B3C4D5E6F7G8H9I0",
      google_site_verification: "abcDEF_123-xyz",
    });
    expect((await get()).json().data.ga4_id).toBe("G-AB12CD34");
    const events = await h().db.select().from(outbox).where(eq(outbox.shopId, SHOP_A));
    expect(events.some((e) => e.topic === "storefront.changed")).toBe(true);
  });

  it("rejects each invalid field with its own Indonesian message", async () => {
    const cases: [string, string, string][] = [
      ["ga4_id", "UA-123", "ID GA4 harus seperti G-XXXXXXX"],
      ["meta_pixel_id", "12ab", "ID Meta Pixel berupa 10–20 angka"],
      ["tiktok_pixel_id", "short", "ID TikTok Pixel tidak valid"],
      ["google_site_verification", "a b", "Kode verifikasi Google tidak valid"],
      ["bing_site_verification", "xyz", "Kode verifikasi Bing tidak valid"],
      ["bing_site_verification", "A".repeat(33), "Kode verifikasi Bing tidak valid"],
    ];
    for (const [field, value, message] of cases) {
      const res = await patch({ [field]: value });
      expect(res.statusCode).toBe(422);
      expect(JSON.stringify(res.json())).toContain(message);
    }
  });

  it("turns an empty string or null into null and keeps fields not sent", async () => {
    await patch({ ga4_id: "G-ABCD1234", meta_pixel_id: "1234567890" });
    const res = await patch({ ga4_id: "  ", meta_pixel_id: undefined });
    expect(res.json().data).toMatchObject({ ...EMPTY, meta_pixel_id: "1234567890" });
    const cleared = await patch({ meta_pixel_id: null });
    expect(cleared.json().data).toMatchObject(EMPTY);
  });

  it("needs shop.settings:manage to change, and keeps shops apart", async () => {
    expect((await patch({ ga4_id: "G-ABCD1234" }, ["shop.order:view"])).statusCode).toBe(403);
    expect((await get(["shop.product:view"])).statusCode).toBe(403);
    await patch({ ga4_id: "G-ABCD1234" });
    const other = await get(MANAGE, SHOP_B);
    expect(other.json().data).toMatchObject(EMPTY);
  });

  it("answers 404 when the org has no shop", async () => {
    const res = await get(MANAGE, "00000000-0000-4000-8000-0000000000ff");
    expect(res.statusCode).toBe(404);
    const p = await h().app.inject({
      method: "PATCH",
      url: "/v1/shop/marketing",
      payload: { ga4_id: "G-ABCD1234" },
      headers: await h().as(MANAGE, { orgId: "00000000-0000-4000-8000-0000000000ff" }),
    });
    expect(p.statusCode).toBe(404);
  });
});

describe("storefront view marketing", () => {
  const ids = {
    ga4_id: "G-ABCD1234",
    meta_pixel_id: "1234567890",
    google_site_verification: "abcdefghij",
  };

  it("carries the ids for a normal shop", async () => {
    await patch(ids);
    expect((await storefront()).json().data.shop.marketing).toEqual({
      ...EMPTY,
      ...ids,
    });
  });

  it("is all null by default, for a sandbox shop, a demo shop and a preview", async () => {
    expect((await storefront()).json().data.shop.marketing).toEqual(EMPTY);
    await patch(ids);
    await markSandbox(h().db);
    expect((await storefront()).json().data.shop.marketing).toEqual(EMPTY);
    await markSandbox(h().db, SHOP_A, false);
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    expect((await storefront()).json().data.shop.marketing).toEqual(EMPTY);
    await h().db.update(shops).set({ isDemo: false }).where(eq(shops.id, SHOP_A));
    const token = signPreviewToken(SECRET, SHOP_A, new Date(), 900);
    const preview = await storefront({ "x-preview-token": token });
    expect(preview.json().data.preview).toBe(true);
    expect(preview.json().data.shop.marketing).toEqual(EMPTY);
  });
});

describe("Bing site verification", () => {
  const code = "0123456789ABCDEFabcdef0123456789";

  it("saves a 32-character hex code, clears it with a blank, and shows it in the view", async () => {
    expect((await patch({ bing_site_verification: ` ${code} ` })).json().data).toMatchObject({
      bing_site_verification: code,
    });
    expect((await storefront()).json().data.shop.marketing.bing_site_verification).toBe(code);
    expect((await patch({ bing_site_verification: "" })).json().data).toMatchObject({
      bing_site_verification: null,
    });
  });

  it("is null in the view of a sandbox shop, a demo shop and a preview", async () => {
    await patch({ bing_site_verification: code });
    await markSandbox(h().db);
    expect((await storefront()).json().data.shop.marketing.bing_site_verification).toBeNull();
    await markSandbox(h().db, SHOP_A, false);
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    expect((await storefront()).json().data.shop.marketing.bing_site_verification).toBeNull();
    await h().db.update(shops).set({ isDemo: false }).where(eq(shops.id, SHOP_A));
    const token = signPreviewToken(SECRET, SHOP_A, new Date(), 900);
    const preview = await storefront({ "x-preview-token": token });
    expect(preview.json().data.shop.marketing.bing_site_verification).toBeNull();
  });
});

describe("growth plan limits", () => {
  it("are false on mulai and true on tumbuh and multichannel", async () => {
    const rows = await h().db.select().from(plans);
    const keys = [
      "analytics_advanced",
      "seo_overrides",
      "server_events",
      "catalog_feed",
      "ai_visibility",
    ] as const;
    for (const r of rows) {
      for (const k of keys) expect(r.limits[k]).toBe(r.code !== "mulai");
    }
  });
});

const META_TOKEN = `EAAB${"x".repeat(60)}`;
const TIKTOK_TOKEN = "t".repeat(40);

describe("Conversions API tokens", () => {
  beforeEach(async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
  });

  const stored = async () => {
    const [row] = await h().db.select().from(shops).where(eq(shops.id, SHOP_A));
    return row!;
  };

  it("are set sealed, never returned, and reported as set", async () => {
    const res = await patch({ meta_capi_token: META_TOKEN, tiktok_events_token: TIKTOK_TOKEN });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.meta_capi_token_set).toBe(true);
    expect(data.tiktok_events_token_set).toBe(true);
    expect(JSON.stringify(data)).not.toContain(META_TOKEN);
    expect(JSON.stringify(data)).not.toContain(TIKTOK_TOKEN);
    expect(data).not.toHaveProperty("meta_capi_token");
    const row = await stored();
    expect(row.marketingSecrets.meta_capi_token).toMatch(/^v1:/);
    expect(JSON.stringify(row)).not.toContain(META_TOKEN);
    const again = (await get()).json().data;
    expect(again.meta_capi_token_set).toBe(true);
    expect(JSON.stringify(again)).not.toContain(META_TOKEN);
  });

  it("stay unchanged when absent and clear with null or blank", async () => {
    await patch({ meta_capi_token: META_TOKEN, tiktok_events_token: TIKTOK_TOKEN });
    const sealed = (await stored()).marketingSecrets.meta_capi_token;
    const kept = await patch({ ga4_id: "G-ABCD1234" });
    expect(kept.json().data.meta_capi_token_set).toBe(true);
    expect((await stored()).marketingSecrets.meta_capi_token).toBe(sealed);
    const cleared = await patch({ meta_capi_token: null, tiktok_events_token: "  " });
    expect(cleared.json().data.meta_capi_token_set).toBe(false);
    expect(cleared.json().data.tiktok_events_token_set).toBe(false);
    expect((await stored()).marketingSecrets).toEqual({});
  });

  it("resets a provider's delivery status when its token changes", async () => {
    await h()
      .db.update(shops)
      .set({
        serverEvents: {
          meta: { last_sent_at: null, last_error: "Meta 400: token salah" },
          tiktok: { last_sent_at: "2026-12-20T00:00:00.000Z", last_error: null },
        },
      })
      .where(eq(shops.id, SHOP_A));
    expect((await get()).json().data.server_events).toEqual({
      meta: { last_sent_at: null, last_error: "Meta 400: token salah" },
      tiktok: { last_sent_at: "2026-12-20T00:00:00.000Z", last_error: null },
    });
    const res = await patch({ meta_capi_token: META_TOKEN });
    expect(res.json().data.server_events).toEqual({
      meta: null,
      tiktok: { last_sent_at: "2026-12-20T00:00:00.000Z", last_error: null },
    });
  });

  it("saves the Meta test event code and refuses a bad one or a bad token", async () => {
    const res = await patch({ meta_test_event_code: "TEST12345" });
    expect(res.json().data.meta_test_event_code).toBe("TEST12345");
    const bad = await patch({ meta_test_event_code: "a b" });
    expect(bad.statusCode).toBe(422);
    expect(JSON.stringify(bad.json())).toContain("Kode uji Meta tidak valid");
    const short = await patch({ meta_capi_token: "short" });
    expect(short.statusCode).toBe(422);
    expect(JSON.stringify(short.json())).toContain("Token tidak valid");
  });
});

describe("Conversions API on mulai", () => {
  it("refuses setting a token with 403, but allows clearing one", async () => {
    const res = await patch({ meta_capi_token: META_TOKEN });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe("Conversions API tersedia mulai paket Tumbuh");
    const tt = await patch({ tiktok_events_token: TIKTOK_TOKEN });
    expect(tt.statusCode).toBe(403);
    expect((await patch({ meta_capi_token: null })).statusCode).toBe(200);
  });

  it("reports the plan's features as off and no feed urls", async () => {
    const data = (await get()).json().data;
    expect(data.features).toEqual({
      server_events: false,
      seo_overrides: false,
      catalog_feed: false,
    });
    expect(data.feed_urls).toBeNull();
    expect(data.server_events).toEqual({ meta: null, tiktok: null });
    expect(data.meta_capi_token_set).toBe(false);
  });
});

describe("marketing features and feed urls", () => {
  it("are on for tumbuh, with feed urls on the shop host", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    const data = (await get()).json().data;
    expect(data.features).toEqual({ server_events: true, seo_overrides: true, catalog_feed: true });
    expect(data.feed_urls).toEqual({
      google: "https://toko-a.omza.mngroup.id/feeds/google.xml",
      meta: "https://toko-a.omza.mngroup.id/feeds/meta.xml",
    });
  });

  it("use the custom domain, and are null in mode uji", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await h().db.update(shops).set({ domain: "toko.example.com" }).where(eq(shops.id, SHOP_A));
    expect((await get()).json().data.feed_urls.google).toBe(
      "https://toko.example.com/feeds/google.xml"
    );
    await markSandbox(h().db);
    expect((await get()).json().data.feed_urls).toBeNull();
  });
});

describe("Conversions API without a secret box", () => {
  const bare = setupApp({}, {});
  it("answers 503 when setting a token", async () => {
    await seedShop(bare().db, SHOP_A);
    await seedSubscription(bare().db, SHOP_A, { plan: "tumbuh" });
    const res = await bare().app.inject({
      method: "PATCH",
      url: "/v1/shop/marketing",
      payload: { meta_capi_token: META_TOKEN },
      headers: await bare().as(MANAGE),
    });
    expect(res.statusCode).toBe(503);
  });
});
