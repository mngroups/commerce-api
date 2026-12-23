import { eq } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { addons } from "../../../db/schema/index.js";
import { OPERATOR, SELLER } from "./support.js";

const h = setupApp();
const get = async (url: string, perms: string[]) =>
  h().app.inject({ url, headers: await h().as(perms) });
const send = async (method: "POST" | "PATCH", url: string, payload: object) =>
  h().app.inject({ method, url, payload, headers: await h().as(OPERATOR) });

const body = {
  code: "foto-produk",
  name: "Foto Produk",
  summary: "Foto 10 produk.",
  description: "Studio.",
  price: 500_000,
  form_fields: ["contact_whatsapp", "notes"],
  active: true,
  position: 3,
};

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
});

describe("the add-on catalog", () => {
  it("sellers see active add-ons only, by position", async () => {
    await h().db.update(addons).set({ active: true }).where(eq(addons.code, "ads-setup-tiktok"));
    await send("POST", "/v1/platform/addons", body);
    const res = await get("/v1/shop/addons", SELLER);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ buyable: true, blocked_reason: null });
    expect(res.json().data.items.map((a: { code: string }) => a.code)).toEqual([
      "ads-setup-tiktok",
      "foto-produk",
    ]);
    expect((await get("/v1/shop/addons/ads-setup-meta", SELLER)).statusCode).toBe(404);
    expect((await get("/v1/shop/addons/foto-produk", SELLER)).json().data.price).toBe(500_000);
  });

  it("operators create and edit; a duplicate code is 409", async () => {
    const created = await send("POST", "/v1/platform/addons", body);
    expect(created.statusCode).toBe(200);
    const id = created.json().data.id;
    const edited = await send("PATCH", `/v1/platform/addons/${id}`, {
      price: 600_000,
      active: false,
    });
    expect(edited.json().data).toMatchObject({
      price: 600_000,
      active: false,
      name: "Foto Produk",
    });
    expect((await send("POST", "/v1/platform/addons", body)).statusCode).toBe(409);
    const all = await get("/v1/platform/addons", OPERATOR);
    expect(all.json().data.items).toHaveLength(3);
  });

  it("refuses a zero price, a bad code and a repeated field", async () => {
    expect((await send("POST", "/v1/platform/addons", { ...body, price: 0 })).statusCode).toBe(422);
    expect(
      (await send("POST", "/v1/platform/addons", { ...body, code: "Foto Produk" })).statusCode
    ).toBe(422);
    expect(
      (await send("POST", "/v1/platform/addons", { ...body, form_fields: ["notes", "notes"] }))
        .statusCode
    ).toBe(422);
  });

  it("needs shop.addon:manage for sellers and platform.addon:manage for the catalog", async () => {
    expect((await get("/v1/shop/addons", ["shop.billing:view"])).statusCode).toBe(403);
    expect((await get("/v1/platform/addons", SELLER)).statusCode).toBe(403);
  });
});
