import { randomBytes } from "node:crypto";
import { defaultStorefrontConfig, type StorefrontConfig } from "@mono/commerce";
import { eq } from "drizzle-orm";
import { markSandbox, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { shopPaymentAccounts, shops, storefrontConfigs } from "../../../db/schema/index.js";
import { signPreviewToken } from "../../../lib/preview-token.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import { sealCredentials } from "../../payments/accounts.js";
import { defaultFor } from "../service.js";

const SECRET = "p".repeat(32);
const BOX_KEY = randomBytes(32).toString("base64");
const box = createSecretBox(BOX_KEY);
const h = setupApp({
  PAYMENT_CREDENTIALS_KEY: BOX_KEY,
  PLATFORM_HOST_SUFFIX: ".omza.mngroup.id",
  STOREFRONT_PREVIEW_SECRET: SECRET,
  MEDIA_BASE_URL: "https://cdn.test/media",
});
const SETTINGS = ["shop.settings:manage"];
const KEY = "uploads/00000000-0000-4000-8000-0000000000aa/hero.jpg";
const HOST = { "x-shop-host": "toko-a.omza.mngroup.id" };

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

const view = (headers: Record<string, string> = {}) =>
  h().app.inject({ method: "GET", url: "/store/v1/storefront", headers: { ...HOST, ...headers } });

const seller = async (method: "PUT" | "POST", url: string, payload?: StorefrontConfig) =>
  h().app.inject({ method, url, payload, headers: await h().as(SETTINGS) });

const heroConfig = (title: string): StorefrontConfig => {
  const c = defaultStorefrontConfig("Toko toko-a");
  c.home.sections[0] = {
    id: "hero",
    type: "hero",
    model: "split",
    visible: true,
    content: { title, image_key: KEY },
  };
  return c;
};

describe("GET /store/v1/storefront", () => {
  it("answers the default config for a shop that never saved one", async () => {
    const res = await view();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      shop: {
        id: SHOP_A,
        name: "Toko toko-a",
        slug: "toko-a",
        canonical_host: "toko-a.omza.mngroup.id",
        is_demo: false,
      },
      config: defaultFor("Toko toko-a"),
      preview: false,
      payment_methods: [],
    });
  });

  it("serves the published config, not the newer draft, with media URLs", async () => {
    await seller("PUT", "/v1/storefront/config", heroConfig("Terbit"));
    await seller("POST", "/v1/storefront/config/publish");
    await seller("PUT", "/v1/storefront/config", heroConfig("Draf"));
    const data = (await view()).json().data;
    expect(data.config.home.sections[0].content.title).toBe("Terbit");
    expect(data.media).toEqual({ [KEY]: `https://cdn.test/media/${KEY}` });
  });

  it("serves the draft only with a valid preview token for this shop", async () => {
    await seller("PUT", "/v1/storefront/config", heroConfig("Terbit"));
    await seller("POST", "/v1/storefront/config/publish");
    await seller("PUT", "/v1/storefront/config", heroConfig("Draf"));
    const tokenRes = await seller("POST", "/v1/storefront/preview-token");
    expect(tokenRes.statusCode).toBe(200);
    const { token, expires_at } = tokenRes.json().data;
    expect(new Date(expires_at).getTime()).toBeGreaterThan(Date.now());

    const ok = await view({ "x-preview-token": token });
    expect(ok.json().data.config.home.sections[0].content.title).toBe("Draf");
    expect(ok.json().data.preview).toBe(true);
    expect(ok.headers["cache-control"]).toBe("no-store");

    const now = new Date();
    const wrong = [
      signPreviewToken(SECRET, SHOP_B, now),
      signPreviewToken(SECRET, SHOP_A, new Date(now.getTime() - 3600_000)),
      `${token}x`,
    ];
    for (const t of wrong) {
      const res = await view({ "x-preview-token": t });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.preview).toBe(false);
      expect(res.json().data.config.home.sections[0].content.title).toBe("Terbit");
    }
  });

  it("uses the custom domain as the canonical host when set", async () => {
    await h().db.update(shops).set({ domain: "tokoani.id" }).where(eq(shops.id, SHOP_A));
    expect((await view()).json().data.shop.canonical_host).toBe("tokoani.id");
  });

  const withGateway = async (secretKey: string) => {
    await h()
      .db.update(shops)
      .set({ bankTransfer: { bank: "BCA", account_number: "1", account_name: "Ani" } })
      .where(eq(shops.id, SHOP_A));
    await h()
      .db.insert(shopPaymentAccounts)
      .values({
        shopId: SHOP_A,
        provider: "xendit",
        credentialsEnc: sealCredentials(box, { secretKey, callbackToken: "cb" }),
        status: "active",
      });
  };

  it("lists manual transfer and the active gateway as payment methods", async () => {
    await withGateway("xnd_production_a");
    const { shop, payment_methods } = (await view()).json().data;
    expect(payment_methods).toEqual(["manual_transfer", "xendit"]);
    expect(shop.is_sandbox).toBe(false);
  });

  it("names only a gateway whose key fits the shop, and no bank transfer in mode uji", async () => {
    await withGateway("xnd_development_a");
    expect((await view()).json().data.payment_methods).toEqual(["manual_transfer"]);
    await markSandbox(h().db);
    const { shop, payment_methods } = (await view()).json().data;
    expect(payment_methods).toEqual(["xendit"]);
    expect(shop.is_sandbox).toBe(true);
  });

  it("keeps a long-named shop's default config valid (final review: critical)", async () => {
    await h()
      .db.update(shops)
      .set({ name: "N".repeat(120) })
      .where(eq(shops.id, SHOP_A));
    const store = await view();
    expect(store.statusCode).toBe(200);
    expect(store.json().data.config.home.sections[0].content.title).toBe("N".repeat(80));
    const editor = await h().app.inject({
      method: "GET",
      url: "/v1/storefront/config",
      headers: await h().as(SETTINGS),
    });
    expect(editor.statusCode).toBe(200);
  });

  it("falls back to the default when a stored config no longer fits the schema (final review: important)", async () => {
    await seller("PUT", "/v1/storefront/config", heroConfig("Terbit"));
    await seller("POST", "/v1/storefront/config/publish");
    const broken = {
      ...heroConfig("Terbit"),
      theme: { preset: "Tema Lama", brand_color: "#000000", mode: "light" },
    };
    await h()
      .db.update(storefrontConfigs)
      .set({
        published: broken as unknown as StorefrontConfig,
        draft: broken as unknown as StorefrontConfig,
      });
    const store = await view();
    expect(store.statusCode).toBe(200);
    expect(store.json().data.config).toEqual(defaultFor("Toko toko-a"));
    const editor = await h().app.inject({
      method: "GET",
      url: "/v1/storefront/config",
      headers: await h().as(SETTINGS),
    });
    expect(editor.statusCode).toBe(200);
    expect(editor.json().data.draft).toEqual(defaultFor("Toko toko-a"));
    expect(editor.json().data.published).toBeNull();
  });

  it("answers 404 for an unknown host", async () => {
    expect((await view({ "x-shop-host": "nope.omza.mngroup.id" })).statusCode).toBe(404);
  });
});

describe("POST /v1/storefront/preview-token", () => {
  it("needs the settings permission", async () => {
    const res = await h().app.inject({
      method: "POST",
      url: "/v1/storefront/preview-token",
      headers: await h().as([]),
    });
    expect(res.statusCode).toBe(403);
  });
});
