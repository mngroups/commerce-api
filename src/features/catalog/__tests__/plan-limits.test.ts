import { eq } from "drizzle-orm";
import {
  seedProduct,
  seedProducts,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { shops } from "../../../db/schema/index.js";
import { createCatalogService } from "../service.js";

const h = setupApp();
const MANAGE = ["shop.product:manage"];
const SETTINGS = ["shop.settings:manage"];
const caller = {
  userId: "u",
  userName: "Sari",
  shopId: SHOP_A,
  orgId: SHOP_A,
  orgWide: true,
  permissions: new Set<string>(),
};

const product = {
  name: "Baru",
  description: "",
  status: "draft",
  variants: [{ sku: "BARU-1", options: {}, price: 10000, weight_grams: 100 }],
};

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
});

describe("plan limits on products", () => {
  it("blocks a new product at the limit, but still edits existing ones", async () => {
    const { product: existing } = await seedProduct(h().db, SHOP_A, { slug: "lama" });
    await seedProducts(h().db, SHOP_A, 99);
    const headers = await h().as(MANAGE);
    const created = await h().app.inject({
      method: "POST",
      url: "/v1/catalog/products",
      headers,
      payload: product,
    });
    expect(created.statusCode).toBe(403);
    expect(created.json().message).toMatch(/^Batas 100 produk/);
    const edited = await h().app.inject({
      method: "PATCH",
      url: `/v1/catalog/products/${existing.id}`,
      headers,
      payload: { name: "Lama diubah" },
    });
    expect(edited.statusCode).toBe(200);
  });

  it("import: SKU updates still work, new products past the limit become row errors", async () => {
    await seedProduct(h().db, SHOP_A, { sku: "OLD-1", slug: "lama" });
    await seedProducts(h().db, SHOP_A, 98);
    const res = await createCatalogService(h().db).importProducts(
      caller,
      [
        { sku: "OLD-1", name: "Lama", price: 12000 },
        { sku: "N-1", name: "Kaos", price: 50000 },
        { sku: "N-2", name: "Topi", price: 30000 },
      ],
      "csv_shopee"
    );
    expect(res.updated).toBe(1);
    expect(res.created).toBe(1);
    expect(res.errors).toEqual([{ row: 3, message: expect.stringMatching(/^Batas 100 produk/) }]);
  });
});

describe("plan limits on the custom domain", () => {
  const patch = async (domain: string | null) =>
    h().app.inject({
      method: "PATCH",
      url: "/v1/shop/settings",
      headers: await h().as(SETTINGS),
      payload: { domain },
    });

  it("blocks a new domain on mulai", async () => {
    const res = await patch("toko.id");
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe(
      "Domain sendiri tidak termasuk paket ini. Tersedia di paket Omza Tumbuh"
    );
  });

  it("allows resending the current domain or clearing it", async () => {
    await h().db.update(shops).set({ domain: "lama.id" }).where(eq(shops.id, SHOP_A));
    expect((await patch("lama.id")).statusCode).toBe(200);
    expect((await patch(null)).statusCode).toBe(200);
  });
});
