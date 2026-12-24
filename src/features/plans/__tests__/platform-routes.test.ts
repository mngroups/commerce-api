import { eq } from "drizzle-orm";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { shopSubscriptions } from "../../../db/schema/index.js";
import { addLocalMonths } from "../../../lib/local-time.js";

const h = setupApp();
const OPERATOR = ["platform:all"];

async function req(method: "GET" | "POST" | "PATCH", url: string, payload?: object) {
  return h().app.inject({ method, url, headers: await h().as(OPERATOR), payload });
}
// Set by createShop: the shop id is generated.
let shopId = "";
let subUrl = "";

async function createShop(extra: object = {}) {
  const res = await req("POST", "/v1/platform/shops", {
    org_id: SHOP_A,
    slug: "toko-a",
    name: "Toko A",
    ...extra,
  });
  expect(res.statusCode).toBe(201);
  shopId = res.json().data.id;
  subUrl = `/v1/platform/shops/${shopId}/subscription`;
  return res.json().data;
}

describe("operator subscriptions", () => {
  it("creating a shop starts a 1-month trial on the chosen plan, in the shop's zone", async () => {
    const shop = await createShop({ plan_code: "tumbuh", timezone: "Asia/Jakarta" });
    expect(shop.timezone).toBe("Asia/Jakarta");
    const sub = (await req("GET", subUrl)).json().data;
    expect(sub).toMatchObject({
      status: "trial",
      plan_code: "tumbuh",
      effective_mall_fee_bps: 200,
    });
    const expected = addLocalMonths(new Date(sub.current_period_start), 1, "Asia/Jakarta");
    expect(Math.abs(new Date(sub.current_period_end).getTime() - expected.getTime())).toBeLessThan(
      1000
    );
  });

  it("defaults to mulai and WITA", async () => {
    const shop = await createShop();
    expect(shop.timezone).toBe("Asia/Makassar");
    expect((await req("GET", subUrl)).json().data.plan_code).toBe("mulai");
  });

  it("POST subscription replaces the current one, keeping history", async () => {
    await createShop();
    const res = await req("POST", subUrl, {
      plan_code: "multichannel",
      status: "active",
      mall_fee_bps_override: null,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({ plan_code: "multichannel", status: "active" });
    expect(res.json().data.activated_at).not.toBeNull();
    const rows = await h()
      .db.select()
      .from(shopSubscriptions)
      .where(eq(shopSubscriptions.shopId, shopId));
    expect(rows.map((r) => r.status).sort()).toEqual(["active", "cancelled"]);
  });

  it("changing an active plan keeps the first activation date (setup is billed once)", async () => {
    await createShop();
    const first = await req("POST", subUrl, {
      plan_code: "tumbuh",
      status: "active",
      mall_fee_bps_override: null,
    });
    await h()
      .db.update(shopSubscriptions)
      .set({ activatedAt: new Date("2026-06-01T00:00:00Z") })
      .where(eq(shopSubscriptions.id, first.json().data.id));
    const changed = await req("POST", subUrl, {
      plan_code: "multichannel",
      status: "active",
      mall_fee_bps_override: null,
    });
    expect(changed.json().data.activated_at).toBe("2026-06-01T00:00:00.000Z");
  });

  it("trial → active sets activated_at once and starts a new period", async () => {
    await createShop();
    const before = (await req("GET", subUrl)).json().data;
    expect(before.activated_at).toBeNull();
    const res = await req("PATCH", subUrl, { status: "active" });
    expect(res.statusCode).toBe(200);
    const after = res.json().data;
    expect(after.status).toBe("active");
    expect(after.activated_at).not.toBeNull();
    expect(new Date(after.current_period_start).getTime()).toBeGreaterThanOrEqual(
      new Date(before.current_period_start).getTime()
    );
  });

  it("after cancelling there is no current subscription: PATCH answers 404", async () => {
    await createShop();
    expect((await req("PATCH", subUrl, { status: "cancelled" })).statusCode).toBe(200);
    const res = await req("PATCH", subUrl, { status: "active" });
    expect(res.statusCode).toBe(404);
    expect((await req("GET", subUrl)).json().data).toBeNull();
  });

  it("active → active answers 422", async () => {
    await createShop();
    await req("PATCH", subUrl, { status: "active" });
    const res = await req("PATCH", subUrl, { status: "active" });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Status langganan tidak bisa diubah ke sini");
  });

  it("override can be set to 0 and back to null", async () => {
    await createShop({ plan_code: "tumbuh" });
    const zero = await req("PATCH", subUrl, { mall_fee_bps_override: 0 });
    expect(zero.json().data.effective_mall_fee_bps).toBe(0);
    const back = await req("PATCH", subUrl, { mall_fee_bps_override: null });
    expect(back.json().data.effective_mall_fee_bps).toBe(200);
  });

  it("lists plans", async () => {
    const res = await req("GET", "/v1/platform/plans");
    expect(res.json().data.items.map((p: { code: string }) => p.code)).toEqual([
      "mulai",
      "tumbuh",
      "multichannel",
    ]);
  });

  it("requires platform.shop:manage", async () => {
    const res = await h().app.inject({
      method: "GET",
      url: "/v1/platform/plans",
      headers: await h().as(["shop.settings:manage"]),
    });
    expect(res.statusCode).toBe(403);
  });
});
