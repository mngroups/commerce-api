import { PLAN_FEATURES } from "@mono/commerce";
import { eq, sql } from "drizzle-orm";
import { setupApp } from "../../../__tests__/harness.js";
import { plans } from "../../../db/schema/index.js";

const h = setupApp();

const getPublic = () => h().app.inject({ method: "GET", url: "/v1/public/plans" });

/** Every object key anywhere in `value`. */
const keysOf = (value: unknown): string[] =>
  value && typeof value === "object"
    ? Object.entries(value).flatMap(([key, child]) => [key, ...keysOf(child)])
    : [];

describe("GET /v1/public/plans", () => {
  it("lists active plans by price without auth, cacheable", async () => {
    const res = await getPublic();
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    const data = res.json().data;
    expect(data.map((p: { code: string }) => p.code)).toEqual(["mulai", "tumbuh", "multichannel"]);
    expect(data[0]).toMatchObject({
      code: "mulai",
      name: "Omza Mulai",
      max_products: 100,
      max_staff: 1,
      themes: 1,
    });
    expect(data[2]).toMatchObject({ max_products: null, themes: null });
  });

  it("returns the list prices, without a yearly one while it is not on sale", async () => {
    const data = (await getPublic()).json().data;
    expect(data[1]).toMatchObject({
      monthly_price: 549_000,
      annual_price: null,
      setup_price: 3_500_000,
      price_from: false,
      setup_from: true,
      recommended: true,
    });
    expect(data.map((p: { annual_price: number | null }) => p.annual_price)).toEqual([
      null,
      null,
      null,
    ]);
    expect(data[2]).toMatchObject({ price_from: true, recommended: false });
  });

  it("never returns agreed prices, mall fees, shop counts or updated_at", async () => {
    const data = (await getPublic()).json().data;
    expect(keysOf(data).filter((k) => /agreed|mall_fee|shop_count|updated_at/.test(k))).toEqual([]);
    expect(Object.keys(data[0]).sort()).toEqual(
      [
        "annual_price",
        "code",
        "features",
        "max_products",
        "max_staff",
        "monthly_price",
        "name",
        "price_from",
        "recommended",
        "setup_from",
        "setup_price",
        "themes",
      ].sort()
    );
  });

  it("lists every catalog feature in order, has from the plan's limits", async () => {
    await h()
      .db.update(plans)
      .set({ limits: sql`${plans.limits} || '{"vouchers": true, "custom_logo": "yes"}'::jsonb` })
      .where(eq(plans.code, "mulai"));
    const [mulai, tumbuh] = (await getPublic()).json().data;
    expect(mulai.features.map((f: { key: string }) => f.key)).toEqual(
      PLAN_FEATURES.map((f) => f.key)
    );
    const has = (plan: { features: { key: string; has: boolean }[] }, key: string) =>
      plan.features.find((f) => f.key === key)?.has;
    expect(has(mulai, "vouchers")).toBe(true);
    // Only `true` counts: a missing key or another value reads as not included.
    expect(has(mulai, "custom_logo")).toBe(false);
    expect(has(mulai, "custom_domain")).toBe(false);
    expect(has(mulai, "ai_visibility")).toBe(false);
    expect(has(mulai, "ads_report")).toBe(false);
    expect(has(tumbuh, "ads_report")).toBe(true);
    expect(has(tumbuh, "custom_domain")).toBe(true);
    const first = PLAN_FEATURES[0];
    expect(mulai.features[0]).toEqual({
      key: first.key,
      label: first.label,
      description: first.description,
      has: has(mulai, first.key),
    });
  });

  it("leaves out inactive plans", async () => {
    await h().db.update(plans).set({ active: false }).where(eq(plans.code, "tumbuh"));
    const codes = (await getPublic()).json().data.map((p: { code: string }) => p.code);
    expect(codes).toEqual(["mulai", "multichannel"]);
  });
});

describe("GET /v1/public/plans with yearly prices on sale", () => {
  const on = setupApp({ PUBLIC_ANNUAL_PRICES: "on" });

  it("returns each plan's yearly price, null where there is none", async () => {
    const res = await on().app.inject({ method: "GET", url: "/v1/public/plans" });
    expect(res.json().data.map((p: { annual_price: number | null }) => p.annual_price)).toEqual([
      1_790_000,
      5_490_000,
      null,
    ]);
  });
});
