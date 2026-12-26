import { eq } from "drizzle-orm";
import { seedOrder, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  orders,
  outbox,
  platformInvoices,
  shopStatusEvents,
  shops,
} from "../../../db/schema/index.js";
import { resolveShop } from "../../../store/resolve-shop.js";

const URL_ = "https://store.test/api/revalidate";
const state = { status: 200, calls: [] as unknown[] };
const fakeFetch = (async (_: string | URL, init: RequestInit = {}) => {
  state.calls.push(JSON.parse(String(init.body)));
  return new Response("{}", { status: state.status });
}) as typeof fetch;

const h = setupApp(
  { STOREFRONT_REVALIDATE_URL: URL_, STOREFRONT_REVALIDATE_SECRET: "s".repeat(32) },
  { fetch: fakeFetch }
);
const OPERATOR = "00000000-0000-4000-8000-0000000000aa";

beforeEach(async () => {
  Object.assign(state, { status: 200, calls: [] });
  await seedShop(h().db, SHOP_A);
});

const as = () => h().as(["platform.shop:manage"], { sub: OPERATOR });
const put = async (status: string, headers?: Record<string, string>) =>
  h().app.inject({
    method: "PUT",
    url: `/v1/platform/shops/${SHOP_A}/status`,
    payload: { status },
    headers: headers ?? (await as()),
  });
const detail = async () =>
  (await h().app.inject({ url: `/v1/platform/shops/${SHOP_A}`, headers: await as() })).json().data;
const queued = () => h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));
const resolves = () =>
  resolveShop(
    h().db,
    { slug: "toko-a" },
    { SINGLE_SHOP_ID: undefined, PLATFORM_HOST_SUFFIX: undefined }
  );

describe("PUT /v1/platform/shops/:id/status", () => {
  it("closes the shop for the operator: the store is gone and the storefront is told", async () => {
    const res = await put("suspended");
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toBe("Toko dinonaktifkan");
    expect(res.json().data).toMatchObject({
      status: "suspended",
      suspended_reason: "operator",
      suspended_at: expect.any(String),
      has_transactions: false,
    });
    await expect(resolves()).rejects.toMatchObject({ message: "Toko tidak ditemukan" });
    expect(await h().db.select().from(shopStatusEvents)).toMatchObject([
      { reason: "operator", actorUserId: OPERATOR },
    ]);
    expect(await queued()).toMatchObject([{ shopId: SHOP_A, payload: { tags: ["config"] } }]);
    expect(state.calls).toEqual([{ shop_id: SHOP_A, tags: ["config"] }]);
  });

  it("asking for the state it is in queues and revalidates nothing", async () => {
    const res = await put("active");
    expect(res.statusCode).toBe(200);
    expect(await queued()).toHaveLength(0);
    expect(state.calls).toHaveLength(0);
  });

  it("still changes when the storefront refuses the refresh", async () => {
    state.status = 500;
    const res = await put("suspended");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("suspended");
    expect(state.calls).toHaveLength(1);
    expect(await queued()).toHaveLength(1);
  });

  it("reopens an overdue shop", async () => {
    await h()
      .db.update(shops)
      .set({ status: "suspended", suspendedReason: "overdue", suspendedAt: new Date() })
      .where(eq(shops.id, SHOP_A));
    const res = await put("active");
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toBe("Toko diaktifkan kembali");
    expect(res.json().data).toMatchObject({
      status: "active",
      suspended_reason: null,
      suspended_at: null,
    });
  });

  it("needs platform.shop:manage", async () => {
    const res = await put("suspended", await h().as(["shop.settings:manage"]));
    expect(res.statusCode).toBe(403);
  });

  it("is 404 for an unknown shop", async () => {
    const res = await h().app.inject({
      method: "PUT",
      url: "/v1/platform/shops/00000000-0000-4000-8000-0000000000ff/status",
      payload: { status: "suspended" },
      headers: await as(),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("what operators see", () => {
  it("has_transactions is false for a fresh shop and true after any order", async () => {
    await seedSubscription(h().db, SHOP_A);
    expect((await detail()).has_transactions).toBe(false);
    const order = await seedOrder(h().db, SHOP_A);
    await h().db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, order.id));
    expect((await detail()).has_transactions).toBe(true);
  });

  it("has_transactions is true for a shop with only a platform invoice", async () => {
    await h()
      .db.insert(platformInvoices)
      .values({ shopId: SHOP_A, period: "2026-11", number: "OMZ/2611/0001", total: 1 });
    expect((await detail()).has_transactions).toBe(true);
  });

  it("says which shop is the showcase, in the detail and after a status change", async () => {
    expect((await detail()).is_demo).toBe(false);
    expect((await put("suspended")).json().data.is_demo).toBe(false);
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    expect((await detail()).is_demo).toBe(true);
    expect((await put("active")).json().data.is_demo).toBe(true);
  });

  it("the list says why a shop is closed", async () => {
    await put("suspended");
    const res = await h().app.inject({ url: "/v1/platform/shops", headers: await as() });
    expect(res.json().data.items[0]).toMatchObject({
      suspended_reason: "operator",
      suspended_at: expect.any(String),
    });
  });
});
