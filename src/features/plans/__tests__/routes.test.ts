import { PLAN_FEATURES } from "@mono/commerce";
import { eq, sql } from "drizzle-orm";
import { seedProducts, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { orgWideMembers, outbox, plans, shopAccess, shops } from "../../../db/schema/index.js";
import { type AuthService, AuthServiceError } from "../../../integrations/auth-service.js";

const h = setupApp();
const VIEW = ["shop.order:view"];

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
});

const getPlan = async () =>
  h().app.inject({ method: "GET", url: "/v1/shop/plan", headers: await h().as(VIEW) });

describe("GET /v1/shop/plan", () => {
  it("shows plan, effective fee, limits and product usage", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    await seedProducts(h().db, SHOP_A, 3);
    const res = await getPlan();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      plan: { code: "mulai", name: "Omza Mulai", monthly_price: 179000 },
      status: "trial",
      mall_fee_bps: 300,
      limits: { max_products: 100, max_staff: 1, custom_domain: false },
      usage: { products: 3 },
      single_shop: false,
    });
    expect(typeof res.json().data.current_period_end).toBe("string");
  });

  it("shows the monthly price the shop agreed to, not the plan's new one", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    await h().db.update(plans).set({ monthlyPrice: 250_000 }).where(eq(plans.code, "mulai"));
    expect((await getPlan()).json().data.plan.monthly_price).toBe(179_000);
  });

  it("names the plan that unlocks each limited feature", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    expect((await getPlan()).json().data.unlocks).toEqual({
      more_products: "Omza Tumbuh",
      custom_domain: "Omza Tumbuh",
      more_staff: "Omza Tumbuh",
      vouchers: "Omza Tumbuh",
      customer_export: null,
      custom_logo: "Omza Multi-channel",
    });
  });

  it("has nothing to unlock on the top plan", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "multichannel" });
    expect((await getPlan()).json().data.unlocks).toEqual({
      more_products: null,
      custom_domain: null,
      more_staff: null,
      vouchers: null,
      customer_export: null,
      custom_logo: null,
    });
  });

  it("shows the cheapest plan's limits without a subscription", async () => {
    const res = await getPlan();
    expect(res.json().data).toMatchObject({
      plan: null,
      status: null,
      current_period_end: null,
      mall_fee_bps: null,
      limits: { max_products: 100, vouchers: false },
      limits_plan_name: "Omza Mulai",
      usage: { products: 0 },
      unlocks: { more_products: "Omza Tumbuh", vouchers: "Omza Tumbuh" },
    });
  });

  it("lists the feature catalog in order, with Mulai's gaps and who unlocks them", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    const features = (await getPlan()).json().data.features;
    expect(features.map((f: { key: string }) => f.key)).toEqual(PLAN_FEATURES.map((f) => f.key));
    expect(features.map((f: { label: string }) => f.label)).toEqual(
      PLAN_FEATURES.map((f) => f.label)
    );
    const by = Object.fromEntries(features.map((f: { key: string }) => [f.key, f]));
    for (const key of [
      "custom_domain",
      "vouchers",
      "analytics_advanced",
      "seo_overrides",
      "server_events",
      "catalog_feed",
      "ai_visibility",
      "ads_report",
    ]) {
      expect(by[key]).toMatchObject({ has: false, unlocked_by: "Omza Tumbuh" });
    }
    expect(by.customer_export).toMatchObject({ has: true, unlocked_by: null });
    expect(by.custom_logo).toMatchObject({ has: false, unlocked_by: "Omza Multi-channel" });
  });

  it("marks what a Tumbuh shop has, and points at Multi-channel for the rest", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    const features = (await getPlan()).json().data.features;
    const by = Object.fromEntries(features.map((f: { key: string }) => [f.key, f]));
    expect(by.vouchers).toMatchObject({ has: true, unlocked_by: null });
    expect(by.ai_visibility).toMatchObject({ has: true, unlocked_by: null });
    expect(by.ads_report).toMatchObject({ has: true, unlocked_by: null });
    expect(by.custom_logo).toMatchObject({ has: false, unlocked_by: "Omza Multi-channel" });
  });

  it("needs a shop permission", async () => {
    const res = await h().app.inject({
      method: "GET",
      url: "/v1/shop/plan",
      headers: await h().as([]),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("GET /v1/shop/brand", () => {
  const single = setupApp({ SINGLE_SHOP_ID: SHOP_A });
  const brand = async (app = h, headers?: Record<string, string>) =>
    app().app.inject({
      method: "GET",
      url: "/v1/shop/brand",
      headers: headers ?? (await app().as([])),
    });

  it.each([
    ["mulai", false],
    ["tumbuh", false],
    ["multichannel", true],
  ] as const)("on %s: own logo %s, whatever the caller's permissions", async (plan, own) => {
    await seedSubscription(h().db, SHOP_A, { plan });
    const res = await brand();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ custom_logo: own });
  });

  it("goes back to Omza's logo once the top plan is cancelled", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "multichannel", status: "cancelled" });
    expect((await brand()).json().data).toEqual({ custom_logo: false });
  });

  it("never limits a single-shop deployment, and needs a signed-in user", async () => {
    await seedShop(single().db, SHOP_A);
    expect((await brand(single)).json().data).toEqual({ custom_logo: true });
    expect((await brand(h, {})).statusCode).toBe(401);
  });
});

describe("GET /v1/shop/plan without limits", () => {
  const single = setupApp({ SINGLE_SHOP_ID: SHOP_A });

  it("has every feature and nothing to unlock", async () => {
    await seedShop(single().db, SHOP_A);
    const res = await single().app.inject({
      method: "GET",
      url: "/v1/shop/plan",
      headers: await single().as(VIEW),
    });
    const { features, limits } = res.json().data;
    expect(limits).toBeNull();
    expect(features).toHaveLength(PLAN_FEATURES.length);
    expect(features.every((f: { has: boolean }) => f.has)).toBe(true);
    expect(features.every((f: { unlocked_by: unknown }) => f.unlocked_by === null)).toBe(true);
  });
});

describe("with staff limits on", () => {
  const on = setupApp({ AUTH_STAFF_LIMITS: "on" });
  const single = setupApp({ AUTH_STAFF_LIMITS: "on", SINGLE_SHOP_ID: SHOP_A });

  const start = async (app: typeof on) => {
    await seedShop(app().db, SHOP_A);
    const res = await app().app.inject({
      method: "POST",
      url: `/v1/platform/shops/${SHOP_A}/subscription`,
      headers: await app().as(["platform.shop:manage"]),
      payload: { plan_code: "tumbuh", status: "active", mall_fee_bps_override: null },
    });
    expect(res.statusCode).toBe(201);
    return app().db.select().from(outbox).where(eq(outbox.topic, "staff_limit.changed"));
  };

  it("queues the limit for monexa-auth when an operator changes the plan", async () => {
    expect(await start(on)).toMatchObject([{ shopId: SHOP_A }]);
  });

  it("does nothing on a single-shop deployment", async () => {
    expect(await start(single)).toEqual([]);
  });
});

describe("GET /v1/shop/plan/staff", () => {
  const getMemberLimit = vi.fn<AuthService["getMemberLimit"]>();
  const injected = { authService: { getMemberLimit } as unknown as AuthService };
  const on = setupApp({ AUTH_STAFF_LIMITS: "on" }, injected);
  const off = setupApp({}, injected);
  const single = setupApp({ AUTH_STAFF_LIMITS: "on", SINGLE_SHOP_ID: SHOP_A }, injected);
  const enforced = setupApp({ AUTH_STAFF_LIMITS: "on" }, injected);
  beforeEach(() => void getMemberLimit.mockReset());

  const staff = async (app: typeof on, permissions = VIEW) =>
    app().app.inject({ url: "/v1/shop/plan/staff", headers: await app().as(permissions) });
  const tumbuh = async (app: typeof on) => {
    await seedShop(app().db, SHOP_A);
    await seedSubscription(app().db, SHOP_A, { plan: "tumbuh" });
  };

  it("shows how many of the plan's staff are in use", async () => {
    await tumbuh(on);
    getMemberLimit.mockResolvedValue({ max_members: 1, used: 3 });
    const res = await staff(on);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ max: 5, used: 3 });
    expect(getMemberLimit).toHaveBeenCalledWith(SHOP_A);
  });

  it("in a single-shop org, counts every member of the org (auth's count)", async () => {
    await tumbuh(on);
    getMemberLimit.mockResolvedValue({ max_members: 5, used: 4 });
    expect((await staff(on)).json().data).toEqual({ max: 5, used: 4 });
  });

  it("with several shops, counts only this shop's restricted members, never the org", async () => {
    await tumbuh(on);
    const [a2] = await on()
      .db.insert(shops)
      .values({ id: crypto.randomUUID(), orgId: SHOP_A, slug: "toko-a2", name: "A2" })
      .returning();
    await on().db.insert(orgWideMembers).values({ orgId: SHOP_A, userId: "wide" });
    await on()
      .db.insert(shopAccess)
      .values([
        { orgId: SHOP_A, userId: "r1", shopId: SHOP_A },
        { orgId: SHOP_A, userId: "r2", shopId: SHOP_A },
        { orgId: SHOP_A, userId: "wide", shopId: SHOP_A },
        { orgId: SHOP_A, userId: "r3", shopId: a2!.id },
      ]);
    getMemberLimit.mockResolvedValue({ max_members: 9, used: 7 });
    const res = await on().app.inject({
      url: "/v1/shop/plan/staff",
      headers: { ...(await on().as(VIEW)), "x-omza-shop": SHOP_A },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ max: 5, used: 2 });
    expect(getMemberLimit).not.toHaveBeenCalled();
  });

  it("still shows the maximum when monexa-auth does not answer", async () => {
    await tumbuh(on);
    getMemberLimit.mockRejectedValue(new AuthServiceError("auth service timed out"));
    const res = await staff(on);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ max: 5, used: null });
  });

  it("does not ask monexa-auth when limits are off or for a single shop", async () => {
    await tumbuh(off);
    expect((await staff(off)).json().data).toEqual({ max: 5, used: null });
    await tumbuh(single);
    expect((await staff(single)).json().data).toEqual({ max: null, used: null });
    expect(getMemberLimit).not.toHaveBeenCalled();
  });

  describe("in a single-shop org with one org-wide and one restricted member", () => {
    const CLIENT = "client-1";
    const PARTNER = "partner-1";
    const staffAs = async (sub: string) =>
      enforced().app.inject({
        url: "/v1/shop/plan/staff",
        headers: await enforced().as(VIEW, { orgId: SHOP_A, sub }),
      });
    const setMaxStaff = (max: number) =>
      enforced().db.execute(
        sql`update plans set limits = jsonb_set(limits, '{max_staff}', ${String(max)}::jsonb) where code = 'tumbuh'`
      );

    beforeEach(async () => {
      await tumbuh(enforced);
      await setMaxStaff(3);
      // PARTNER is the one org-wide member.
      await enforced().db.update(orgWideMembers).set({ userId: PARTNER });
      await enforced()
        .db.insert(shopAccess)
        .values({ orgId: SHOP_A, userId: CLIENT, shopId: SHOP_A });
      getMemberLimit.mockResolvedValue({ max_members: 3, used: 2 });
    });

    it("leaves org-wide members out of a restricted caller's count", async () => {
      expect((await staffAs(CLIENT)).json().data).toEqual({ max: 2, used: 1 });
    });

    it("shows an org-wide caller the whole org", async () => {
      expect((await staffAs(PARTNER)).json().data).toEqual({ max: 3, used: 2 });
    });

    it("still lowers the maximum when monexa-auth does not answer", async () => {
      getMemberLimit.mockRejectedValue(new AuthServiceError("auth service timed out"));
      expect((await staffAs(CLIENT)).json().data).toEqual({ max: 2, used: null });
    });

    it("never goes below zero", async () => {
      await setMaxStaff(0);
      getMemberLimit.mockResolvedValue({ max_members: 0, used: 0 });
      expect((await staffAs(CLIENT)).json().data).toEqual({ max: 0, used: 0 });
    });
  });

  it("needs a shop permission", async () => {
    expect((await staff(on, [])).statusCode).toBe(403);
  });
});
