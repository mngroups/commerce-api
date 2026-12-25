import { seedOrgWide, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import type { MetaMarketing } from "../../../adapters/ads/meta-marketing.js";
import { metaAdConnections } from "../../../db/schema/index.js";
import { signMetaState } from "../../../lib/meta-state.js";
import { MESSAGES_MARKETING_SERVICE } from "../../marketing/service.js";
import { MESSAGES_META_ADS } from "../messages.js";

const SECRET = "m".repeat(32);
const client: MetaMarketing = {
  authorizeUrl: (state) => `https://fb.test/dialog?state=${state}`,
  exchangeCode: async () => ({ token: "t", expiresAt: null }),
  adAccounts: async () => [],
  spend: async () => [],
};
const base = {
  META_APP_ID: "app-1",
  META_APP_SECRET: SECRET,
  ADMIN_BASE_URL: "https://admin.omza.test",
  PUBLIC_API_URL: "https://api.omza.test",
  PAYMENT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const MANAGE = ["shop.settings:manage"];

async function seed(db: Parameters<typeof seedShop>[0]) {
  await seedShop(db, SHOP_A);
  await seedShop(db, SHOP_B);
  await seedOrgWide(db, "u");
  await seedSubscription(db, SHOP_A);
}

describe("not on the rollout list", () => {
  const h = setupApp({ ...base, META_ADS_SHOP_IDS: SHOP_B }, { metaMarketing: client });
  beforeEach(() => seed(h().db));

  it("refuses connect, reports unavailable, and the callback stores nothing", async () => {
    const res = await h().app.inject({
      method: "POST",
      url: "/v1/ads/meta/connect",
      headers: await h().as(MANAGE),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe(MESSAGES_META_ADS.notAvailable);
    const status = await h().app.inject({
      url: "/v1/ads/meta",
      headers: await h().as(["shop.order:view"]),
    });
    expect(status.json().data.available).toBe(false);
    const state = signMetaState(SECRET, { shopId: SHOP_A, userId: "u" }, new Date());
    const done = await h().app.inject({
      method: "POST",
      url: "/v1/ads/meta/complete",
      payload: { code: "c", state },
      headers: await h().as(MANAGE, { sub: "u" }),
    });
    expect(done.statusCode).toBe(403);
    expect(done.json().message).toBe(MESSAGES_META_ADS.notAvailable);
    expect(await h().db.select().from(metaAdConnections)).toHaveLength(0);
  });

  it("still lets the shop disconnect and remove its token", async () => {
    await h().db.insert(metaAdConnections).values({
      shopId: SHOP_A,
      status: "active",
      tokenSealed: "sealed",
      connectedBy: "u",
    });
    const res = await h().app.inject({
      method: "DELETE",
      url: "/v1/ads/meta",
      headers: await h().as(MANAGE),
    });
    expect(res.statusCode).toBe(200);
    expect(await h().db.select().from(metaAdConnections)).toHaveLength(0);
  });
});

describe("Meta app not configured", () => {
  const h = setupApp({
    META_ADS_SHOP_IDS: "*",
    PAYMENT_CREDENTIALS_KEY: base.PAYMENT_CREDENTIALS_KEY,
  });
  beforeEach(() => seed(h().db));

  it("answers 503 notConfigured", async () => {
    const res = await h().app.inject({
      method: "POST",
      url: "/v1/ads/meta/connect",
      headers: await h().as(MANAGE),
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe(MESSAGES_META_ADS.notConfigured);
  });
});

describe("no credentials key", () => {
  const h = setupApp(
    { ...base, META_ADS_SHOP_IDS: "*", PAYMENT_CREDENTIALS_KEY: "" },
    { metaMarketing: client }
  );
  beforeEach(() => seed(h().db));

  it("answers 503 noBox", async () => {
    const res = await h().app.inject({
      method: "POST",
      url: "/v1/ads/meta/connect",
      headers: await h().as(MANAGE),
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe(MESSAGES_MARKETING_SERVICE.noBox);
  });
});
