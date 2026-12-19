import { eq } from "drizzle-orm";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { shopSubscriptions, vouchers } from "../../../db/schema/index.js";
import { startSubscription } from "../../plans/service.js";

const h = setupApp();
const MANAGE = ["shop.voucher:manage"];
const body = (patch: object = {}) => ({
  code: "hemat10",
  kind: "percent",
  value: 10,
  max_discount: 10000,
  starts_at: "2026-01-01T00:00:00.000Z",
  ends_at: "2099-01-01T00:00:00.000Z",
  ...patch,
});

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
  await seedSubscription(h().db, SHOP_B, { plan: "tumbuh" });
});

async function create(payload: object, orgId = SHOP_A) {
  return h().app.inject({
    method: "POST",
    url: "/v1/vouchers",
    headers: await h().as(MANAGE, { orgId }),
    payload,
  });
}
const check = (shop_id: string, code: string, subtotal: number) =>
  h().app.inject({
    method: "POST",
    url: "/store/v1/vouchers/check",
    payload: { shop_id, code, subtotal },
  });

describe("seller vouchers", () => {
  it("creates uppercased codes and refuses duplicates", async () => {
    const res = await create(body());
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({ code: "HEMAT10", used_count: 0, active: true });
    const dup = await create(body({ code: "HEMAT10" }));
    expect(dup.statusCode).toBe(409);
    expect(dup.json().message).toBe("Kode voucher sudah dipakai");
    expect((await create(body(), SHOP_B)).statusCode).toBe(201);
  });

  it("validates dates and percent", async () => {
    expect((await create(body({ ends_at: "2025-01-01T00:00:00.000Z" }))).statusCode).toBe(422);
    expect((await create(body({ value: 101 }))).statusCode).toBe(422);
    expect((await create(body({ kind: "fixed", value: 50000 }))).statusCode).toBe(201);
  });

  it("lists, updates and isolates per shop", async () => {
    const id = (await create(body())).json().data.id;
    const a = await h().as(MANAGE);
    const b = await h().as(MANAGE, { orgId: SHOP_B });
    expect((await h().app.inject({ url: "/v1/vouchers", headers: a })).json().data.total).toBe(1);
    expect((await h().app.inject({ url: "/v1/vouchers", headers: b })).json().data.total).toBe(0);
    expect((await h().app.inject({ url: `/v1/vouchers/${id}`, headers: b })).statusCode).toBe(404);
    expect(
      (
        await h().app.inject({
          method: "PATCH",
          url: `/v1/vouchers/${id}`,
          headers: b,
          payload: { active: false },
        })
      ).statusCode
    ).toBe(404);
    const upd = await h().app.inject({
      method: "PATCH",
      url: `/v1/vouchers/${id}`,
      headers: a,
      payload: { active: false },
    });
    expect(upd.json().data.active).toBe(false);
    const bad = await h().app.inject({
      method: "PATCH",
      url: `/v1/vouchers/${id}`,
      headers: a,
      payload: { value: 150 },
    });
    expect(bad.statusCode).toBe(422);
    expect((await h().app.inject({ url: `/v1/vouchers/${id}`, headers: a })).json().data.code).toBe(
      "HEMAT10"
    );
  });

  it("needs the permission", async () => {
    const res = await h().app.inject({
      url: "/v1/vouchers",
      headers: await h().as(["shop.order:view"]),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("store voucher check", () => {
  it("prices a valid code", async () => {
    await create(body());
    const res = await check(SHOP_A, "hemat10", 150000);
    expect(res.json().data).toEqual({ valid: true, amount: 10000, message: "Voucher berlaku" });
  });

  it("refuses another shop's code", async () => {
    await create(body({ code: "BONLY" }), SHOP_B);
    const res = await check(SHOP_A, "BONLY", 150000);
    expect(res.json().data).toEqual({ valid: false, amount: 0, message: "Voucher tidak berlaku" });
  });

  it("explains a used-up quota", async () => {
    await create(body({ quota: 1 }));
    await h().db.update(vouchers).set({ usedCount: 1 });
    const res = await check(SHOP_A, "HEMAT10", 150000);
    expect(res.json().data).toMatchObject({ valid: false, message: "Kuota voucher sudah habis" });
  });

  it("explains a minimum spend", async () => {
    await create(body({ min_spend: 200000 }));
    const res = await check(SHOP_A, "HEMAT10", 150000);
    expect(res.json().data).toMatchObject({ valid: false, message: "Minimal belanja Rp200.000" });
  });
});

describe("vouchers on a plan without them", () => {
  const LOCKED = "Voucher tidak termasuk paket ini. Tersedia di paket Omza Tumbuh";
  const END_ONLY = "Voucher lama hanya bisa diakhiri di paket ini. Tersedia di paket Omza Tumbuh";
  const moveDown = () =>
    startSubscription(h().db, {
      shopId: SHOP_A,
      planCode: "mulai",
      status: "active",
      override: null,
      actor: "test",
      now: new Date(),
      syncStaff: false,
    });
  const patch = async (id: string, payload: object) =>
    h().app.inject({
      method: "PATCH",
      url: `/v1/vouchers/${id}`,
      headers: await h().as(MANAGE),
      payload,
    });
  const read = async (id: string) =>
    (await h().app.inject({ url: `/v1/vouchers/${id}`, headers: await h().as(MANAGE) })).json()
      .data;

  it("refuses a new voucher and names the plan, also without a subscription", async () => {
    await moveDown();
    const res = await create(body());
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe(LOCKED);
    await h().db.delete(shopSubscriptions).where(eq(shopSubscriptions.shopId, SHOP_A));
    expect((await create(body())).statusCode).toBe(403);
    expect((await create(body(), SHOP_B)).statusCode).toBe(201);
  });

  it("keeps old vouchers working and listed, and lets them only be ended", async () => {
    const { id } = (await create(body())).json().data;
    await moveDown();
    const list = await h().app.inject({ url: "/v1/vouchers", headers: await h().as(MANAGE) });
    expect(list.json().data.total).toBe(1);
    expect((await check(SHOP_A, "HEMAT10", 150000)).json().data.valid).toBe(true);

    const before = await read(id);
    for (const payload of [{ value: 20 }, { active: false, quota: 99 }, { active: true }]) {
      const res = await patch(id, payload);
      expect(res.statusCode).toBe(403);
      expect(res.json().message).toBe(END_ONLY);
    }
    expect(await read(id)).toEqual(before);

    const ended = await patch(id, { active: false });
    expect(ended.statusCode).toBe(200);
    expect(ended.json().data.active).toBe(false);
    expect((await patch(id, { active: true })).statusCode).toBe(403);
  });

  it("still answers 404 for a voucher that is not there", async () => {
    await moveDown();
    expect((await patch("00000000-0000-4000-8000-000000000099", { value: 5 })).statusCode).toBe(
      404
    );
  });
});

describe("vouchers on a single-shop deployment", () => {
  const single = setupApp({ SINGLE_SHOP_ID: SHOP_A });

  it("are never limited", async () => {
    await seedShop(single().db, SHOP_A);
    const res = await single().app.inject({
      method: "POST",
      url: "/v1/vouchers",
      headers: await single().as(MANAGE),
      payload: body(),
    });
    expect(res.statusCode).toBe(201);
  });
});
