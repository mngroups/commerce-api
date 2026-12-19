import { eq } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { shops } from "../../../db/schema/index.js";
import { createShopsRepository } from "../repository.js";

const h = setupApp();
const OPERATOR = ["platform:all"];
const SELLER = ["shop.order:view"];
const url = (id = SHOP_A) => `/v1/platform/shops/${id}/location`;

const address = {
  line1: "Jl. Teuku Umar 1",
  district: "Denpasar Barat",
  city: "Denpasar",
  province: "Bali",
  postal_code: "80113",
  note: "",
};
const full = { address, lat: -8.65, lng: 115.216, region_code: "51.71.01", service_radius_m: 5000 };
const empty = { address: null, lat: null, lng: null, region_code: null, service_radius_m: null };

const put = async (payload: object, id = SHOP_A, perms = OPERATOR) =>
  h().app.inject({ method: "PUT", url: url(id), headers: await h().as(perms), payload });
const read = async () =>
  h().app.inject({ method: "GET", url: "/v1/shop/location", headers: await h().as(SELLER) });

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
});

describe("shop location", () => {
  it("an operator sets and a seller reads the location", async () => {
    const res = await put(full);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ message: "Lokasi toko disimpan", data: full });
    expect((await read()).json().data).toEqual(full);
  });

  it("starts empty", async () => {
    expect((await read()).json().data).toEqual(empty);
  });

  it("a second PUT replaces every field", async () => {
    await put(full);
    expect((await put(empty)).statusCode).toBe(200);
    expect((await read()).json().data).toEqual(empty);
  });

  it("refuses half coordinates and bad region codes with 422 and keeps the old location", async () => {
    await put(full);
    for (const bad of [
      { ...full, lng: null },
      { ...full, lat: 91 },
      { ...full, region_code: "5171" },
      { ...full, service_radius_m: 0 },
    ]) {
      expect((await put(bad)).statusCode).toBe(422);
    }
    expect((await read()).json().data).toEqual(full);
  });

  it("answers 404 for an unknown shop", async () => {
    const res = await put(full, SHOP_B);
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toBe("Toko tidak ditemukan");
  });

  it("the database refuses half coordinates too", async () => {
    await expect(
      h().db.update(shops).set({ lat: -8.65 }).where(eq(shops.id, SHOP_A))
    ).rejects.toThrow();
  });

  it("an operator reads any shop's location", async () => {
    const get = async (id = SHOP_A, perms = OPERATOR) =>
      h().app.inject({ url: url(id), headers: await h().as(perms) });
    expect((await get()).json().data).toEqual(empty);
    await put(full);
    expect((await get()).json().data).toEqual(full);
    expect((await get(SHOP_B)).statusCode).toBe(404);
    expect((await get(SHOP_A, ["shop.settings:manage"])).statusCode).toBe(403);
  });

  it("a seller cannot set the location", async () => {
    expect((await put(full, SHOP_A, ["shop.settings:manage"])).statusCode).toBe(403);
  });
});

describe("shops near a point", () => {
  const ids = {
    b: "00000000-0000-4000-8000-0000000000b1",
    c: "00000000-0000-4000-8000-0000000000c1",
    d: "00000000-0000-4000-8000-0000000000d1",
    e: "00000000-0000-4000-8000-0000000000e1",
    f: "00000000-0000-4000-8000-0000000000f1",
    g: "00000000-0000-4000-8000-0000000000a2",
    h: "00000000-0000-4000-8000-0000000000a3",
  };
  const at = (id: string, lat: number, lng: number, extra: object = {}) =>
    h()
      .db.update(shops)
      .set({ lat, lng, ...extra })
      .where(eq(shops.id, id));
  const near = () =>
    createShopsRepository().near(h().db, { lat: -8.65, lng: 115.216, radiusM: 5000 });

  beforeEach(async () => {
    for (const [k, id] of Object.entries(ids)) await seedShop(h().db, id, `toko-${k}`);
    await at(SHOP_A, -8.65, 115.216);
    await at(ids.b, -8.632, 115.216); // ~2 km north
    await at(ids.c, -8.569, 115.216); // ~9 km north
    await at(ids.e, -8.65, 115.216, { status: "suspended" });
    await at(ids.f, -8.65, 115.216, { isDemo: true });
    await at(ids.h, -8.65, 115.216, { isSandbox: true });
  });

  it("returns active shops inside the radius, nearest first", async () => {
    const rows = await near();
    expect(rows.map((r) => r.id)).toEqual([SHOP_A, ids.b]);
    expect(rows[0]?.distanceM).toBeLessThan(1);
    expect(rows[1]?.distanceM).toBeGreaterThan(1900);
    expect(rows[1]?.distanceM).toBeLessThan(2100);
  });

  it("excludes a shop inside the box but outside the radius", async () => {
    // 0.9 of the box half-size on each axis: inside the box, ~6.4 km away diagonally.
    await at(
      ids.g,
      -8.65 + 0.9 * (5000 / 111320),
      115.216 + 0.9 * (5000 / 111320 / Math.cos((8.65 * Math.PI) / 180))
    );
    expect((await near()).map((r) => r.id)).toEqual([SHOP_A, ids.b]);
  });
});
