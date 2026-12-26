import { eq } from "drizzle-orm";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { outbox, plans, shopAccess, shopSubscriptions, shops } from "../../../db/schema/index.js";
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
/** A working shop: created, then opened by an operator, so on trial. */
async function createOpenShop(extra: object = {}) {
  const shop = await createShop(extra);
  const res = await req("POST", `/v1/platform/shops/${shopId}/open`, { accept_unpaid: true });
  expect(res.statusCode).toBe(200);
  return shop;
}

describe("operator subscriptions", () => {
  it("opening a new shop starts a 1-month trial on the chosen plan, in the shop's zone", async () => {
    const shop = await createShop({ plan_code: "tumbuh", timezone: "Asia/Jakarta" });
    expect((await req("GET", subUrl)).json().data).toMatchObject({
      status: "setup",
      plan_code: "tumbuh",
    });
    await req("POST", `/v1/platform/shops/${shopId}/open`, { accept_unpaid: true });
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
    await createOpenShop();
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
    await createOpenShop();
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
    await createOpenShop();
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
    await createOpenShop();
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

  const start = (body: object = {}) =>
    req("POST", subUrl, {
      plan_code: "tumbuh",
      status: "active",
      mall_fee_bps_override: null,
      ...body,
    });

  it("a new subscription copies the plan's prices", async () => {
    await createOpenShop({ plan_code: "tumbuh" });
    const prices = {
      agreed_monthly_price: 549_000,
      agreed_annual_price: 5_490_000,
      agreed_setup_price: 3_500_000,
      billing_cycle: "monthly",
      prepaid_until: null,
    };
    // The subscription that shop creation starts, and one an operator starts.
    expect((await req("GET", subUrl)).json().data).toMatchObject(prices);
    await h().db.update(plans).set({ monthlyPrice: 600_000 }).where(eq(plans.code, "tumbuh"));
    expect((await req("GET", subUrl)).json().data).toMatchObject(prices);
    expect((await start()).json().data).toMatchObject({
      ...prices,
      agreed_monthly_price: 600_000,
    });
  });

  it("an operator's own price wins, 0 included", async () => {
    await createOpenShop();
    const res = await start({ agreed_monthly_price: 0, agreed_setup_price: 0 });
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({
      agreed_monthly_price: 0,
      agreed_annual_price: 5_490_000,
      agreed_setup_price: 0,
    });
    const none = await start({ agreed_annual_price: null });
    expect(none.json().data).toMatchObject({
      agreed_monthly_price: 549_000,
      agreed_annual_price: null,
    });
    expect((await start({ agreed_annual_price: 1 })).json().data.agreed_annual_price).toBe(1);
  });

  it("refuses a negative or fractional agreed price", async () => {
    await createShop();
    for (const key of ["agreed_monthly_price", "agreed_annual_price", "agreed_setup_price"]) {
      expect((await start({ [key]: -1 })).statusCode, key).toBe(422);
      expect((await start({ [key]: 1.5 })).statusCode, key).toBe(422);
    }
  });

  describe("a plan taken off sale", () => {
    const offSale = (code: "mulai" | "tumbuh") =>
      h().db.update(plans).set({ active: false }).where(eq(plans.code, code));
    const refused = { statusCode: 422, message: "Paket ini sudah tidak dijual" };
    const outcome = (res: Awaited<ReturnType<typeof req>>) => ({
      statusCode: res.statusCode,
      message: res.json().message,
    });
    const rows = () => h().db.select().from(shopSubscriptions);

    it("cannot be started, or changed to", async () => {
      await createOpenShop();
      await offSale("tumbuh");
      // A change from the current plan, then a start for a shop whose subscription ended.
      expect(outcome(await start())).toEqual(refused);
      expect((await rows()).map((r) => [r.planCode, r.status])).toEqual([["mulai", "trial"]]);
      await req("PATCH", subUrl, { status: "cancelled" });
      expect(outcome(await start())).toEqual(refused);
      expect((await rows()).map((r) => r.status)).toEqual(["cancelled"]);
    });

    it("stays with a shop that has it, which may activate and restart it", async () => {
      await createOpenShop({ plan_code: "tumbuh" });
      await offSale("tumbuh");
      expect((await req("PATCH", subUrl, { status: "active" })).statusCode).toBe(200);
      const res = await start({ agreed_monthly_price: 500_000 });
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toMatchObject({ plan_code: "tumbuh", agreed_monthly_price: 500_000 });
    });

    it("is not sold to a new shop, and nothing of the shop is left", async () => {
      await offSale("mulai");
      const res = await req("POST", "/v1/platform/shops", {
        org_id: SHOP_A,
        slug: "toko-a",
        name: "Toko A",
      });
      expect(outcome(res)).toEqual(refused);
      expect(await h().db.select().from(shops)).toEqual([]);
      expect(await rows()).toEqual([]);
      expect(await h().db.select().from(outbox)).toEqual([]);
    });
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

describe("multi-shop owners and plan changes", () => {
  const authFake = { listMembers: vi.fn() };
  const h2 = setupApp({}, { authService: authFake as never });
  const OWNER = "owner-1";
  const post = async (shop: string, plan: string) =>
    h2().app.inject({
      method: "POST",
      url: `/v1/platform/shops/${shop}/subscription`,
      headers: await h2().as(OPERATOR),
      payload: { plan_code: plan, status: "active", mall_fee_bps_override: null },
    });
  async function setup(plan: "mulai" | "multichannel") {
    const mk = async (slug: string) => {
      const res = await h2().app.inject({
        method: "POST",
        url: "/v1/platform/shops",
        headers: await h2().as(OPERATOR),
        payload: { org_id: SHOP_A, slug, name: slug, plan_code: plan },
      });
      const id = res.json().data.id as string;
      const opened = await h2().app.inject({
        method: "POST",
        url: `/v1/platform/shops/${id}/open`,
        headers: await h2().as(OPERATOR),
        payload: { accept_unpaid: true },
      });
      expect(opened.statusCode).toBe(200);
      return id;
    };
    const a = await mk("toko-a");
    const b = await mk("toko-b");
    await h2()
      .db.insert(shopAccess)
      .values([
        { orgId: SHOP_A, userId: OWNER, shopId: a },
        { orgId: SHOP_A, userId: OWNER, shopId: b },
      ]);
    return a;
  }
  beforeEach(() => {
    authFake.listMembers.mockReset();
    authFake.listMembers.mockResolvedValue([{ user_id: OWNER, name: "Budi" }]);
  });

  it("refuses leaving multichannel while an owner holds another shop", async () => {
    const a = await setup("multichannel");
    const res = await post(a, "tumbuh");
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(
      "Paket tidak bisa diturunkan: Budi juga memegang toko lain. Cabut aksesnya ke toko lain dulu."
    );
  });

  it("still refuses with a count when monexa-auth is down", async () => {
    authFake.listMembers.mockRejectedValue(new Error("down"));
    const a = await setup("multichannel");
    const res = await post(a, "tumbuh");
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("1 orang juga memegang toko lain");
  });

  it("allows mulai to tumbuh for the same owner", async () => {
    const a = await setup("mulai");
    expect((await post(a, "tumbuh")).statusCode).toBe(201);
  });

  it("allows leaving multichannel when nobody holds another shop", async () => {
    const a = await setup("multichannel");
    await h2().db.delete(shopAccess);
    expect((await post(a, "mulai")).statusCode).toBe(201);
  });
});
