import { PLAN_FEATURES } from "@mono/commerce";
import { eq, sql } from "drizzle-orm";
import { setupApp } from "../../../__tests__/harness.js";
import { plans } from "../../../db/schema/index.js";

const h = setupApp();

const getPublic = () => h().app.inject({ method: "GET", url: "/v1/public/plans" });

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

  it("returns no prices, fees or subscription data", async () => {
    const [plan] = (await getPublic()).json().data;
    expect(Object.keys(plan).sort()).toEqual(
      ["code", "features", "max_products", "max_staff", "name", "themes"].sort()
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
