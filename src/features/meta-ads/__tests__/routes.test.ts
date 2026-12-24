import { eq } from "drizzle-orm";
import { markSandbox, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { type MetaMarketing, MetaTokenError } from "../../../adapters/ads/meta-marketing.js";
import {
  adSpendDaily,
  metaAdConnections,
  outbox,
  shopSubscriptions,
  shops,
} from "../../../db/schema/index.js";
import { signMetaState } from "../../../lib/meta-state.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import { MESSAGES_PLANS } from "../../plans/service.js";
import { MESSAGES_META_ADS } from "../messages.js";
import { metaAdsRepository } from "../repository.js";

const APP_SECRET = "m".repeat(32);
const KEY = Buffer.alloc(32, 7).toString("base64");
const TOKEN = "EAAB-secret-token-value";
const ADMIN = "https://admin.omza.test";
const MANAGE = ["shop.settings:manage"];
const VIEW = ["shop.order:view"];
const IDR = {
  id: "111",
  name: "Toko IDR",
  currency: "IDR",
  timezone_name: "Asia/Jakarta",
  account_status: 1,
};
const USD = {
  id: "222",
  name: "Toko USD",
  currency: "USD",
  timezone_name: "America/New_York",
  account_status: 1,
};

const fake = {
  accounts: [IDR, USD] as (typeof IDR)[],
  tokenError: false,
  exchangeFails: false,
};
const client: MetaMarketing = {
  authorizeUrl: (state, redirectUri) =>
    `https://fb.test/dialog?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
  exchangeCode: async () => {
    if (fake.exchangeFails) throw new Error("bad code");
    return { token: TOKEN, expiresAt: new Date("2027-02-20T00:00:00Z") };
  },
  adAccounts: async () => {
    if (fake.tokenError) throw new MetaTokenError("expired");
    return fake.accounts;
  },
  spend: async () => [],
};

const ENV = {
  META_APP_ID: "app-1",
  META_APP_SECRET: APP_SECRET,
  ADMIN_BASE_URL: ADMIN,
  PUBLIC_API_URL: "https://api.omza.test",
  META_ADS_SHOP_IDS: "*",
  PAYMENT_CREDENTIALS_KEY: KEY,
};
const h = setupApp(ENV, { metaMarketing: client });

beforeEach(async () => {
  fake.accounts = [IDR, USD];
  fake.tokenError = false;
  fake.exchangeFails = false;
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await seedSubscription(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_B);
});

const call = async (
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  payload?: object,
  perms = MANAGE
) => h().app.inject({ method, url, payload, headers: await h().as(perms) });
const state = (shopId = SHOP_A, secret = APP_SECRET, now = new Date()) =>
  signMetaState(secret, { shopId, userId: "u-1" }, now);
const callback = (q: Record<string, string>) =>
  h().app.inject({ url: `/v1/ads/meta/callback?${new URLSearchParams(q)}` });
const rows = () => h().db.select().from(metaAdConnections);
const events = () => h().db.select().from(outbox).where(eq(outbox.topic, "meta_ads.sync"));
const connected = async (account?: typeof IDR) => {
  const sealed = createSecretBox(KEY).seal(TOKEN);
  await metaAdsRepository.upsertConnection(h().db, {
    shopId: SHOP_A,
    status: account ? "active" : "pending_account",
    tokenSealed: sealed,
    tokenExpiresAt: null,
    connectedBy: "u-1",
  });
  if (account) {
    await metaAdsRepository.setAccount(h().db, SHOP_A, {
      id: account.id,
      name: account.name,
      currency: account.currency,
      timezoneName: account.timezone_name,
    });
  }
};

describe("POST /v1/ads/meta/connect", () => {
  it("returns Meta's dialog URL with a signed state for the caller's shop", async () => {
    const res = await call("POST", "/v1/ads/meta/connect");
    expect(res.statusCode).toBe(200);
    const url = new URL(res.json().data.url);
    expect(url.searchParams.get("redirect_uri")).toBe("https://api.omza.test/v1/ads/meta/callback");
    const cb = await callback({ code: "c", state: url.searchParams.get("state") as string });
    expect(cb.headers.location).toBe(`${ADMIN}/iklan?meta=pick`);
    expect((await rows())[0]?.shopId).toBe(SHOP_A);
  });

  it("is refused for sandbox and demo shops", async () => {
    await markSandbox(h().db, SHOP_A);
    const res = await call("POST", "/v1/ads/meta/connect");
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe(MESSAGES_META_ADS.sandbox);
    await markSandbox(h().db, SHOP_A, false);
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    expect((await call("POST", "/v1/ads/meta/connect")).statusCode).toBe(403);
  });

  it("is refused on the Mulai plan", async () => {
    await h().db.delete(shopSubscriptions).where(eq(shopSubscriptions.shopId, SHOP_A));
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    const res = await call("POST", "/v1/ads/meta/connect");
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe(MESSAGES_PLANS.adsReport);
    expect((await call("GET", "/v1/ads/meta", undefined, VIEW)).statusCode).toBe(403);
  });

  it("needs the settings permission", async () => {
    expect((await call("POST", "/v1/ads/meta/connect", undefined, VIEW)).statusCode).toBe(403);
  });
});

describe("GET /v1/ads/meta/callback", () => {
  it("sends a cancel at Meta back as cancelled, storing nothing", async () => {
    const res = await callback({ error: "access_denied", state: state() });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${ADMIN}/iklan?meta=cancelled`);
    expect(await rows()).toHaveLength(0);
  });

  it("stores nothing for a tampered, expired, foreign or missing state", async () => {
    const old = new Date(Date.now() - 3600_000);
    const [payload] = state().split(".") as [string];
    for (const bad of [
      `${payload}.AAAA`,
      state(SHOP_A, "o".repeat(32)),
      state(SHOP_A, APP_SECRET, old),
      "junk",
    ]) {
      const res = await callback({ code: "c", state: bad });
      expect(res.headers.location).toBe(`${ADMIN}/iklan?meta=error`);
    }
    expect((await callback({ code: "c" })).headers.location).toBe(`${ADMIN}/iklan?meta=error`);
    expect(await rows()).toHaveLength(0);
  });

  it("lands on error when the code exchange fails", async () => {
    fake.exchangeFails = true;
    const res = await callback({ code: "c", state: state() });
    expect(res.headers.location).toBe(`${ADMIN}/iklan?meta=error`);
    expect(await rows()).toHaveLength(0);
  });

  it("lands on error when the shop became ineligible after connect", async () => {
    await markSandbox(h().db, SHOP_A);
    const res = await callback({ code: "c", state: state() });
    expect(res.headers.location).toBe(`${ADMIN}/iklan?meta=error`);
    expect(await rows()).toHaveLength(0);
  });

  it("stores a pending connection with the token sealed", async () => {
    const res = await callback({ code: "c", state: state() });
    expect(res.headers.location).toBe(`${ADMIN}/iklan?meta=pick`);
    const [row] = await rows();
    expect(row).toMatchObject({
      shopId: SHOP_A,
      status: "pending_account",
      adAccountId: null,
      connectedBy: "u-1",
    });
    expect(row?.tokenSealed.startsWith("v1:")).toBe(true);
    expect(row?.tokenSealed).not.toBe(TOKEN);
    expect(createSecretBox(KEY).open(row?.tokenSealed as string)).toBe(TOKEN);
    expect(await events()).toHaveLength(0);
  });

  it("a reconnect whose account is still readable goes straight to active and syncs", async () => {
    await connected(IDR);
    await h().db.update(metaAdConnections).set({ status: "reconnect" });
    const res = await callback({ code: "c", state: state() });
    expect(res.headers.location).toBe(`${ADMIN}/iklan?meta=connected`);
    const [row] = await rows();
    expect(row).toMatchObject({ status: "active", adAccountId: "111", lastError: null });
    expect(await events()).toHaveLength(1);
  });

  it("a reconnect to a USD account is active without a sync", async () => {
    await connected(USD);
    await h().db.update(metaAdConnections).set({ status: "reconnect" });
    const res = await callback({ code: "c", state: state() });
    expect(res.headers.location).toBe(`${ADMIN}/iklan?meta=connected`);
    expect((await rows())[0]?.status).toBe("active");
    expect(await events()).toHaveLength(0);
  });

  it("a reconnect that lost the old account asks to pick again", async () => {
    await connected(IDR);
    fake.accounts = [USD];
    const res = await callback({ code: "c", state: state() });
    expect(res.headers.location).toBe(`${ADMIN}/iklan?meta=pick`);
    expect((await rows())[0]?.status).toBe("pending_account");
  });
});

describe("GET /v1/ads/meta", () => {
  it("is none for a shop that never connected, and never shows the token", async () => {
    const res = await call("GET", "/v1/ads/meta", undefined, VIEW);
    expect(res.json().data).toEqual({
      available: true,
      status: "none",
      ad_account: null,
      currency_supported: true,
      token_expires_at: null,
      last_synced_at: null,
      spend_since: null,
      last_error: null,
    });
    await callback({ code: "c", state: state() });
    const after = await call("GET", "/v1/ads/meta", undefined, VIEW);
    expect(after.json().data.status).toBe("pending_account");
    expect(after.body).not.toContain(TOKEN);
    expect(after.body).not.toContain("v1:");
    expect(after.json().data.token_expires_at).toBe("2027-02-20T00:00:00.000Z");
  });

  it("says unavailable for sandbox shops", async () => {
    await markSandbox(h().db, SHOP_A);
    expect((await call("GET", "/v1/ads/meta", undefined, VIEW)).json().data.available).toBe(false);
  });

  it("does not show shop A's connection to shop B", async () => {
    await connected(IDR);
    const asB = await h().app.inject({
      url: "/v1/ads/meta",
      headers: { ...(await h().as(VIEW, { orgId: SHOP_B })) },
    });
    expect(asB.statusCode).toBe(200);
    expect(asB.json().data.status).toBe("none");
    const asA = await call("GET", "/v1/ads/meta", undefined, VIEW);
    expect(asA.json().data.ad_account.id).toBe("111");
  });
});

describe("GET /v1/ads/meta/accounts and PUT /v1/ads/meta/account", () => {
  it("lists the live accounts", async () => {
    await connected();
    const res = await call("GET", "/v1/ads/meta/accounts");
    expect(res.json().data.map((a: { id: string }) => a.id)).toEqual(["111", "222"]);
  });

  it("answers 409 when not connected", async () => {
    const res = await call("GET", "/v1/ads/meta/accounts");
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_META_ADS.notConnected);
  });

  it("marks reconnect and answers 409 when Meta says the token is dead", async () => {
    await connected();
    fake.tokenError = true;
    const res = await call("GET", "/v1/ads/meta/accounts");
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_META_ADS.reconnect);
    const [row] = await rows();
    expect(row?.status).toBe("reconnect");
    expect(row?.lastError).toBe(MESSAGES_META_ADS.reconnect);
  });

  it("rejects an account that is not in the list", async () => {
    await connected();
    const res = await call("PUT", "/v1/ads/meta/account", { ad_account_id: "999" });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe(MESSAGES_META_ADS.unknownAccount);
    expect((await rows())[0]?.status).toBe("pending_account");
  });

  it("an IDR account becomes active and queues one sync", async () => {
    await connected();
    const res = await call("PUT", "/v1/ads/meta/account", { ad_account_id: "111" });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      status: "active",
      ad_account: { id: "111", name: "Toko IDR", currency: "IDR" },
      currency_supported: true,
    });
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ shopId: SHOP_A, payload: { shopId: SHOP_A } });
  });

  it("a USD account becomes active, unsupported, with no sync", async () => {
    await connected();
    const res = await call("PUT", "/v1/ads/meta/account", { ad_account_id: "222" });
    expect(res.json().data).toMatchObject({ status: "active", currency_supported: false });
    expect(await events()).toHaveLength(0);
  });

  it("switching account drops the old account's spend and resets the window", async () => {
    await connected(IDR);
    await metaAdsRepository.replaceSpend(h().db, SHOP_A, "111", "2026-12-01", "2026-12-02", [
      {
        date: "2026-12-01",
        adId: "a1",
        adName: null,
        adsetId: null,
        adsetName: null,
        campaignId: "c1",
        campaignName: null,
        spend: "100.00",
        currency: "IDR",
      },
    ]);
    await metaAdsRepository.markSynced(h().db, SHOP_A, new Date(), "2026-12-01");
    const res = await call("PUT", "/v1/ads/meta/account", { ad_account_id: "222" });
    expect(res.json().data).toMatchObject({ spend_since: null, last_synced_at: null });
    expect(await h().db.select().from(adSpendDaily)).toHaveLength(0);
  });

  it("picking the same account again keeps its spend window", async () => {
    await connected(IDR);
    await metaAdsRepository.markSynced(h().db, SHOP_A, new Date(), "2026-12-01");
    const res = await call("PUT", "/v1/ads/meta/account", { ad_account_id: "111" });
    expect(res.json().data.spend_since).toBe("2026-12-01");
  });
});

describe("DELETE /v1/ads/meta", () => {
  it("removes the connection and its spend", async () => {
    await connected(IDR);
    await metaAdsRepository.replaceSpend(h().db, SHOP_A, "111", "2026-12-01", "2026-12-02", [
      {
        date: "2026-12-01",
        adId: "a1",
        adName: null,
        adsetId: null,
        adsetName: null,
        campaignId: "c1",
        campaignName: null,
        spend: "100.00",
        currency: "IDR",
      },
    ]);
    const res = await call("DELETE", "/v1/ads/meta");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("none");
    expect(await rows()).toHaveLength(0);
    expect(await h().db.select().from(adSpendDaily)).toHaveLength(0);
  });
});
