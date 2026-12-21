import { eq } from "drizzle-orm";
import { markSandbox, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { outbox, plans, shops } from "../../../db/schema/index.js";
import { signPreviewToken } from "../../../lib/preview-token.js";

const SECRET = "p".repeat(32);
const h = setupApp({ STOREFRONT_PREVIEW_SECRET: SECRET, PLATFORM_HOST_SUFFIX: ".omza.mngroup.id" });
const MANAGE = ["shop.settings:manage"];
const EMPTY = {
  ga4_id: null,
  meta_pixel_id: null,
  tiktok_pixel_id: null,
  google_site_verification: null,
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
    expect(res.json().data).toEqual(EMPTY);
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
    expect(res.json().data).toEqual({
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
    expect(res.json().data).toEqual({ ...EMPTY, meta_pixel_id: "1234567890" });
    const cleared = await patch({ meta_pixel_id: null });
    expect(cleared.json().data).toEqual(EMPTY);
  });

  it("needs shop.settings:manage to change, and keeps shops apart", async () => {
    expect((await patch({ ga4_id: "G-ABCD1234" }, ["shop.order:view"])).statusCode).toBe(403);
    expect((await get(["shop.product:view"])).statusCode).toBe(403);
    await patch({ ga4_id: "G-ABCD1234" });
    const other = await get(MANAGE, SHOP_B);
    expect(other.json().data).toEqual(EMPTY);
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

describe("growth plan limits", () => {
  it("are false on mulai and true on tumbuh and multichannel", async () => {
    const rows = await h().db.select().from(plans);
    const keys = ["analytics_advanced", "seo_overrides", "server_events", "catalog_feed"] as const;
    for (const r of rows) {
      for (const k of keys) expect(r.limits[k]).toBe(r.code !== "mulai");
    }
  });
});
