import { asc, eq } from "drizzle-orm";
import { seedProducts, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { outbox, type PlanCode, planChanges, plans, products } from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { plansRepository } from "../repository.js";

const SHOP_C = "00000000-0000-4000-8000-00000000000c";

const h = setupApp({ AUTH_STAFF_LIMITS: "on" });
const MANAGE = ["platform.plan:manage"];
const STALE = "Paket ini baru diubah orang lain. Muat ulang dulu.";

const get = async (url: string, permissions = MANAGE) =>
  h().app.inject({ method: "GET", url, headers: await h().as(permissions) });

const patch = async (code: string, payload: object, permissions = MANAGE) =>
  h().app.inject({
    method: "PATCH",
    url: `/v1/platform/plans/${code}`,
    headers: await h().as(permissions),
    payload,
  });

const rowOf = async (code: PlanCode) =>
  (await h().db.select().from(plans).where(eq(plans.code, code)))[0]!;
const stamp = async (code: PlanCode) => (await rowOf(code)).updatedAt.toISOString();

/** A save by an operator who has just loaded the plan. */
const save = async (code: PlanCode, body: object) =>
  patch(code, { ...body, expected_updated_at: await stamp(code) });

const history = () =>
  h().db.select().from(planChanges).orderBy(asc(planChanges.createdAt), asc(planChanges.planCode));

/** The queued events as `[topic, shop]`, sorted. */
const events = async () =>
  (await h().db.select().from(outbox))
    .map((e) => [e.topic, e.shopId])
    .sort((a, b) => `${a}`.localeCompare(`${b}`));

const refreshOf = (...shopIds: string[]) =>
  ["staff_limit.changed", "storefront.changed"].flatMap((topic) =>
    shopIds.map((id) => [topic, id])
  );

/** A on tumbuh, B on multichannel, C without a current subscription (the fallback's). */
async function seedShops() {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await seedShop(h().db, SHOP_C, "toko-c");
  await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
  await seedSubscription(h().db, SHOP_B, { plan: "multichannel" });
  await seedSubscription(h().db, SHOP_C, { plan: "tumbuh", status: "cancelled" });
}

describe("reading plans", () => {
  it("shows the prices, the shop count and updated_at", async () => {
    await seedShops();
    const res = await get("/v1/platform/plans/tumbuh");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      code: "tumbuh",
      monthly_price: 549_000,
      annual_price: 5_490_000,
      setup_price: 3_500_000,
      price_from: false,
      setup_from: true,
      recommended: true,
      active: true,
      shop_count: 1,
      updated_at: await stamp("tumbuh"),
    });
    const list = (await get("/v1/platform/plans")).json().data.items;
    expect(list.map((p: { code: string; shop_count: number }) => [p.code, p.shop_count])).toEqual([
      ["mulai", 0],
      ["tumbuh", 1],
      ["multichannel", 1],
    ]);
    expect(list[1]).toEqual(res.json().data);
  });

  it("orders plans of one price by code", async () => {
    await h().db.update(plans).set({ monthlyPrice: 100 });
    const list = (await get("/v1/platform/plans")).json().data.items;
    expect(list.map((p: { code: string }) => p.code)).toEqual(["mulai", "multichannel", "tumbuh"]);
  });

  it("needs platform.plan:manage; the list also opens to platform.shop:manage", async () => {
    const shopManage = ["platform.shop:manage"];
    expect((await get("/v1/platform/plans", shopManage)).statusCode).toBe(200);
    expect((await get("/v1/platform/plans", ["shop.settings:manage"])).statusCode).toBe(403);
    for (const url of ["/v1/platform/plans/tumbuh", "/v1/platform/plans/tumbuh/changes"]) {
      expect((await get(url, shopManage)).statusCode, url).toBe(403);
    }
    const body = { monthly_price: 1, expected_updated_at: await stamp("tumbuh") };
    expect((await patch("tumbuh", body, shopManage)).statusCode).toBe(403);
    expect((await rowOf("tumbuh")).monthlyPrice).toBe(549_000);
  });
});

describe("editing a plan", () => {
  it("saves the fields and writes one history row with only what changed", async () => {
    const res = await save("tumbuh", {
      monthly_price: 600_000,
      setup_price: 3_500_000,
      mall_fee_bps: 250,
      limits: { max_staff: 7, max_products: 1000 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      monthly_price: 600_000,
      mall_fee_bps: 250,
      limits: { max_staff: 7, max_products: 1000, vouchers: true },
      updated_at: await stamp("tumbuh"),
    });
    const rows = await history();
    expect(rows).toHaveLength(1);
    // The test token has no name, so the actor is its user id.
    expect(rows[0]).toMatchObject({ planCode: "tumbuh", actor: "user-1" });
    expect(rows[0]?.before).toEqual({
      monthly_price: 549_000,
      mall_fee_bps: 200,
      limits: { max_staff: 5 },
    });
    expect(rows[0]?.after).toEqual({
      monthly_price: 600_000,
      mall_fee_bps: 250,
      limits: { max_staff: 7 },
    });
  });

  it("lists a plan's history, newest first", async () => {
    await save("mulai", { setup_price: 0 });
    await save("mulai", { annual_price: null });
    await save("tumbuh", { setup_from: false });
    const res = await get("/v1/platform/plans/mulai/changes");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.items).toEqual([
      {
        id: expect.any(String),
        actor: "user-1",
        before: { annual_price: 1_790_000 },
        after: { annual_price: null },
        created_at: expect.any(String),
      },
      expect.objectContaining({
        before: { setup_price: 1_000_000 },
        after: { setup_price: 0 },
      }),
    ]);
  });

  it("keeps the limit keys it was not sent, marketplace_channels included", async () => {
    const before = (await rowOf("tumbuh")).limits;
    await save("tumbuh", { limits: { themes: 2 } });
    expect((await rowOf("tumbuh")).limits).toEqual({ ...before, themes: 2 });
  });

  it("answers 200 and writes nothing when nothing changes", async () => {
    await seedShops();
    const { ads_report: _, ...limits } = (await rowOf("mulai")).limits;
    await h()
      .db.update(plans)
      .set({ limits: limits as never })
      .where(eq(plans.code, "mulai"));
    const before = await stamp("mulai");
    const res = await save("mulai", {
      monthly_price: 179_000,
      active: true,
      // A missing switch already reads as off.
      limits: { max_products: 100, themes: 1, ads_report: false },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.updated_at).toBe(before);
    expect(await history()).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it("answers 409 to a stale expected_updated_at", async () => {
    const loaded = await stamp("tumbuh");
    expect((await save("tumbuh", { monthly_price: 600_000 })).statusCode).toBe(200);
    const res = await patch("tumbuh", { monthly_price: 700_000, expected_updated_at: loaded });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(STALE);
    expect((await rowOf("tumbuh")).monthlyPrice).toBe(600_000);
    expect(await history()).toHaveLength(1);
  });

  it("refuses what it does not know or cannot store", async () => {
    const bodies: object[] = [
      { limits: { marketplace_channels: 3 } },
      { limits: { surprise: true } },
      { name: "Lain" },
      { monthly_price: 0 },
      { monthly_price: null },
      { monthly_price: 1.5 },
      { annual_price: 0 },
      { setup_price: -1 },
      { mall_fee_bps: 10_001 },
      { limits: { max_products: 0 } },
      { limits: { max_staff: -1 } },
      { limits: { themes: 0 } },
      { limits: { vouchers: null } },
    ];
    for (const body of bodies) {
      expect((await save("tumbuh", body)).statusCode, JSON.stringify(body)).toBe(422);
    }
    expect((await patch("tumbuh", { monthly_price: 1 })).statusCode).toBe(422);
    expect(await history()).toEqual([]);
  });

  it("accepts unlimited and a free setup", async () => {
    const res = await save("mulai", {
      setup_price: 0,
      limits: { max_products: null, max_staff: null, themes: null },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.limits).toMatchObject({ max_products: null, max_staff: null });
  });

  it("cannot take the last plan off sale", async () => {
    expect((await save("mulai", { active: false })).statusCode).toBe(200);
    expect((await save("multichannel", { active: false })).statusCode).toBe(200);
    const res = await save("tumbuh", { active: false });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Minimal satu paket harus tetap dijual");
    expect((await rowOf("tumbuh")).active).toBe(true);
  });

  it("moves the recommendation, with a history row for each of the two plans", async () => {
    const loaded = await stamp("tumbuh");
    const res = await save("mulai", { recommended: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.recommended).toBe(true);
    expect((await rowOf("tumbuh")).recommended).toBe(false);
    expect((await history()).map((r) => [r.planCode, r.before, r.after])).toEqual([
      ["mulai", { recommended: false }, { recommended: true }],
      ["tumbuh", { recommended: true }, { recommended: false }],
    ]);
    // Who had the other plan open must reload.
    const stale = await patch("tumbuh", { recommended: true, expected_updated_at: loaded });
    expect(stale.statusCode).toBe(409);
  });

  it("recommends only a plan on sale, and taking it off sale drops the badge", async () => {
    const off = await save("tumbuh", { active: false });
    expect(off.json().data).toMatchObject({ active: false, recommended: false });
    expect((await history())[0]?.after).toEqual({ active: false, recommended: false });
    const res = await save("tumbuh", { recommended: true });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Paket yang tidak dijual tidak bisa direkomendasikan");
    expect((await save("mulai", { active: false, recommended: true })).statusCode).toBe(422);
    expect((await save("tumbuh", { active: true, recommended: true })).statusCode).toBe(200);
  });

  it("answers 404 for a plan that is not there", async () => {
    await h().db.delete(plans).where(eq(plans.code, "multichannel"));
    expect((await get("/v1/platform/plans/multichannel")).statusCode).toBe(404);
    expect((await get("/v1/platform/plans/multichannel/changes")).statusCode).toBe(404);
    const body = { monthly_price: 1, expected_updated_at: new Date().toISOString() };
    expect((await patch("multichannel", body)).statusCode).toBe(404);
  });

  it("lowering max_products keeps the products", async () => {
    await seedShops();
    await seedProducts(h().db, SHOP_A, 5);
    expect((await save("tumbuh", { limits: { max_products: 1 } })).statusCode).toBe(200);
    expect(await h().db.select().from(products)).toHaveLength(5);
  });
});

describe("what protects the plans and their history", () => {
  // PGlite has one connection, so no test here can race two edits: the statement is checked.
  it("locks every plan row, in code order", () => {
    const query = plansRepository.lockPlans(h().db) as unknown as { toSQL(): { sql: string } };
    expect(query.toSQL().sql).toMatch(/order by "plans"\."code" asc for update$/);
  });

  it("the shop role cannot write the history", async () => {
    await save("mulai", { setup_price: 0 });
    const row = { planCode: "mulai" as const, actor: "toko", before: {}, after: {} };
    const writes = [
      () => withShop(h().db, SHOP_A, (tx) => tx.insert(planChanges).values(row)),
      () => withShop(h().db, SHOP_A, (tx) => tx.update(planChanges).set({ actor: "toko" })),
      () => withShop(h().db, SHOP_A, (tx) => tx.delete(planChanges)),
    ];
    for (const write of writes) {
      await expect(write()).rejects.toMatchObject({
        cause: { message: "permission denied for table plan_changes" },
      });
    }
    expect((await history()).map((r) => r.actor)).toEqual(["user-1"]);
  });
});

describe("events after an edit", () => {
  beforeEach(seedShops);

  it("a limits change queues both events for each current shop on the plan", async () => {
    await save("tumbuh", { limits: { max_staff: 2 } });
    expect(await events()).toEqual(refreshOf(SHOP_A));
    const [staff, storefront] = (await h().db.select().from(outbox)).sort((a, b) =>
      a.topic.localeCompare(b.topic)
    );
    expect(staff?.payload).toEqual({ org_id: SHOP_A });
    expect(storefront?.payload).toEqual({ tags: ["config", "products"] });
  });

  it("a price or mall fee change queues nothing", async () => {
    await save("tumbuh", {
      monthly_price: 600_000,
      annual_price: null,
      setup_price: 1,
      mall_fee_bps: 0,
    });
    expect(await events()).toEqual([]);
  });

  it("a change to the fallback's limits reaches the shops without a subscription", async () => {
    await save("mulai", { limits: { vouchers: true } });
    expect(await events()).toEqual(refreshOf(SHOP_C));
  });

  it("a price change that moves the fallback reaches them too", async () => {
    await save("mulai", { monthly_price: 999_000 });
    expect(await events()).toEqual(refreshOf(SHOP_C));
  });

  it("taking the fallback off sale reaches them too", async () => {
    await save("mulai", { active: false });
    expect(await events()).toEqual(refreshOf(SHOP_C));
  });

  it("the fallback's own shops and the unsubscribed get one of each", async () => {
    await save("tumbuh", { monthly_price: 1, limits: { max_staff: 2 } });
    expect(await events()).toEqual(refreshOf(SHOP_A, SHOP_C));
  });
});

describe("events without staff limits", () => {
  const off = setupApp();

  it("queues the storefront refresh only", async () => {
    await seedShop(off().db, SHOP_A);
    await seedSubscription(off().db, SHOP_A, { plan: "tumbuh" });
    const [row] = await off().db.select().from(plans).where(eq(plans.code, "tumbuh"));
    const res = await off().app.inject({
      method: "PATCH",
      url: "/v1/platform/plans/tumbuh",
      headers: await off().as(MANAGE),
      payload: { limits: { max_staff: 2 }, expected_updated_at: row!.updatedAt.toISOString() },
    });
    expect(res.statusCode).toBe(200);
    expect((await off().db.select().from(outbox)).map((e) => e.topic)).toEqual([
      "storefront.changed",
    ]);
  });
});
