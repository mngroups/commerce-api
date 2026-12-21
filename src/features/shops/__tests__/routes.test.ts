import { eq } from "drizzle-orm";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { outbox, salesChannels } from "../../../db/schema/index.js";

const h = setupApp();
const OPERATOR = ["platform:all"];

async function createShop(id: string, slug: string) {
  return h().app.inject({
    method: "POST",
    url: "/v1/platform/shops",
    headers: await h().as(OPERATOR),
    payload: { id, slug, name: `Toko ${slug}` },
  });
}

describe("platform shops", () => {
  it("an operator creates a shop with its own-store and mall channels", async () => {
    const res = await createShop(SHOP_A, "contoh");
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({ id: SHOP_A, slug: "contoh", status: "active" });
    const channels = await h()
      .db.select()
      .from(salesChannels)
      .where(eq(salesChannels.shopId, SHOP_A));
    expect(channels.map((c) => c.type).sort()).toEqual(["mall", "own_store"]);
  });

  it("refuses a duplicate id or slug", async () => {
    await createShop(SHOP_A, "contoh");
    const dupId = await createShop(SHOP_A, "lain");
    expect(dupId.statusCode).toBe(409);
    expect(dupId.json().message).toBe("Toko sudah terdaftar");
    expect((await createShop(SHOP_B, "contoh")).statusCode).toBe(409);
  });

  it("rejects a slug that is not url-safe", async () => {
    expect((await createShop(SHOP_A, "Toko Saya")).statusCode).toBe(422);
  });

  it("refuses reserved slugs", async () => {
    for (const slug of ["www", "demo", "admin", "api", "mall"]) {
      const res = await createShop(SHOP_A, slug);
      expect(res.statusCode).toBe(422);
      expect(JSON.stringify(res.json())).toContain("Nama toko ini dicadangkan");
    }
  });

  it("is closed to sellers", async () => {
    const res = await h().app.inject({
      method: "POST",
      url: "/v1/platform/shops",
      headers: await h().as(["shop:all"]),
      payload: { id: SHOP_A, slug: "contoh", name: "Contoh" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("lists shops for operators", async () => {
    await createShop(SHOP_A, "toko-a");
    await createShop(SHOP_B, "toko-b");
    const res = await h().app.inject({
      url: "/v1/platform/shops?page=1&page_size=1",
      headers: await h().as(OPERATOR),
    });
    expect(res.json().data.total).toBe(2);
    expect(res.json().data.items).toHaveLength(1);
  });

  it("an operator reads one shop; sellers cannot; unknown is 404", async () => {
    await createShop(SHOP_A, "toko-a");
    const one = await h().app.inject({
      url: `/v1/platform/shops/${SHOP_A}`,
      headers: await h().as(OPERATOR),
    });
    expect(one.statusCode).toBe(200);
    expect(one.json().data).toMatchObject({ id: SHOP_A, slug: "toko-a" });
    const seller = await h().app.inject({
      url: `/v1/platform/shops/${SHOP_A}`,
      headers: await h().as(["shop:all"]),
    });
    expect(seller.statusCode).toBe(403);
    const unknown = await h().app.inject({
      url: `/v1/platform/shops/${SHOP_B}`,
      headers: await h().as(OPERATOR),
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().message).toBe("Toko tidak ditemukan");
  });

  it("an operator turns mode uji on and off; the storefront is told; sellers cannot", async () => {
    await createShop(SHOP_A, "toko-a");
    const sandbox = async (id: string, on: boolean, perms = OPERATOR) =>
      h().app.inject({
        method: "PUT",
        url: `/v1/platform/shops/${id}/sandbox`,
        headers: await h().as(perms),
        payload: { sandbox: on },
      });
    const on = await sandbox(SHOP_A, true);
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ message: "Mode uji dinyalakan", data: { is_sandbox: true } });
    const events = await h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));
    expect(events.map((e) => e.shopId)).toEqual([SHOP_A]);
    const settings = await h().app.inject({
      url: "/v1/shop/settings",
      headers: await h().as(["shop.settings:manage"]),
    });
    expect(settings.json().data.is_sandbox).toBe(true);
    const off = await sandbox(SHOP_A, false);
    expect(off.json()).toMatchObject({
      message: "Mode uji dimatikan",
      data: { is_sandbox: false },
    });
    expect((await sandbox(SHOP_A, true, ["shop:all"])).statusCode).toBe(403);
    expect((await sandbox(SHOP_B, true)).statusCode).toBe(404);
  });
});

describe("shop settings", () => {
  beforeEach(async () => {
    await createShop(SHOP_A, "toko-a");
    await createShop(SHOP_B, "toko-b");
  });

  it("reads and updates only the caller's shop; the secret is write-only", async () => {
    const headers = await h().as(["shop.settings:manage"], { orgId: SHOP_B });
    const patch = await h().app.inject({
      method: "PATCH",
      url: "/v1/shop/settings",
      headers,
      payload: {
        name: "Toko B Baru",
        order_expiry_hours: 12,
        flat_shipping_cost: 15000,
        bank_transfer: { bank: "BCA", account_number: "123", account_name: "B" },
        storefront_revalidate_secret: "s3cret",
      },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().data).toMatchObject({
      id: SHOP_B,
      name: "Toko B Baru",
      order_expiry_hours: 12,
      flat_shipping_cost: 15000,
      has_revalidate_secret: true,
    });
    expect(JSON.stringify(patch.json())).not.toContain("s3cret");
    const a = await h().app.inject({
      url: "/v1/shop/settings",
      headers: await h().as(["shop.order:view"]),
    });
    expect(a.json().data).toMatchObject({
      id: SHOP_A,
      name: "Toko toko-a",
      has_revalidate_secret: false,
    });
  });

  it("lets the seller pick the shop's timezone, one of Indonesia's three", async () => {
    const headers = await h().as(["shop.settings:manage"]);
    const patch = (timezone: string) =>
      h().app.inject({ method: "PATCH", url: "/v1/shop/settings", headers, payload: { timezone } });
    const ok = await patch("Asia/Jakarta");
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.timezone).toBe("Asia/Jakarta");
    expect((await patch("Europe/Paris")).statusCode).toBe(422);
  });

  it("validates the expiry window", async () => {
    const res = await h().app.inject({
      method: "PATCH",
      url: "/v1/shop/settings",
      headers: await h().as(["shop.settings:manage"]),
      payload: { order_expiry_hours: 0 },
    });
    expect(res.statusCode).toBe(422);
  });

  it("answers 404 when the org has no shop yet, 403 without an org", async () => {
    const other = "00000000-0000-4000-8000-0000000000ff";
    const none = await h().app.inject({
      url: "/v1/shop/settings",
      headers: await h().as(["shop:all"], { orgId: other }),
    });
    expect(none.statusCode).toBe(404);
    expect(none.json().message).toBe("Toko tidak ditemukan");
    const noOrg = await h().app.inject({
      url: "/v1/shop/settings",
      headers: await h().as(["shop:all"], { orgId: null }),
    });
    expect(noOrg.statusCode).toBe(403);
  });

  it("lists the caller's channels", async () => {
    const res = await h().app.inject({
      url: "/v1/shop/channels",
      headers: await h().as(["shop.order:view"]),
    });
    expect(
      res
        .json()
        .data.items.map((c: { type: string }) => c.type)
        .sort()
    ).toEqual(["mall", "own_store"]);
  });
});

describe("single-shop mode", () => {
  const single = setupApp({ SINGLE_SHOP_ID: SHOP_A });
  it("refuses to create more shops", async () => {
    const res = await single().app.inject({
      method: "POST",
      url: "/v1/platform/shops",
      headers: await single().as(OPERATOR),
      payload: { id: SHOP_B, slug: "toko-b", name: "B" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe("Tidak tersedia pada mode satu toko");
  });
});
