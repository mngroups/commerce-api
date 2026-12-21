import { eq } from "drizzle-orm";
import {
  markSandbox,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  categories,
  productMedia,
  products,
  salesChannels,
  shops,
  variants,
} from "../../../db/schema/index.js";
import { plainText } from "../service.js";

const h = setupApp({
  PLATFORM_HOST_SUFFIX: ".omza.mngroup.id",
  MEDIA_BASE_URL: "https://media.omza.test/",
});
const HOST = "toko-a.omza.mngroup.id";
const feed = (host = HOST) =>
  h().app.inject({ url: "/store/v1/feed", headers: host ? { "x-shop-host": host } : {} });

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
});

describe("GET /store/v1/feed on tumbuh", () => {
  beforeEach(async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
  });

  it("lists one item per active variant with absolute links on the shop host", async () => {
    const [cat] = await h()
      .db.insert(categories)
      .values({ shopId: SHOP_A, slug: "atasan", name: "Atasan" })
      .returning();
    const { product, variant: m } = await seedProduct(h().db, SHOP_A, { onHand: 3 });
    await h()
      .db.update(products)
      .set({
        description: "<p>Kaos <b>katun</b> &amp; adem&nbsp;banget</p><script>x()</script>",
        categoryId: cat!.id,
      })
      .where(eq(products.id, product.id));
    const [l] = await h()
      .db.insert(variants)
      .values({
        shopId: SHOP_A,
        productId: product.id,
        sku: "kaos-l",
        options: { Ukuran: "L" },
        price: 80000,
        compareAtPrice: 100000,
        weightGrams: 200,
        onHand: 0,
      })
      .returning();
    await h().db.insert(variants).values({
      shopId: SHOP_A,
      productId: product.id,
      sku: "kaos-xl",
      price: 80000,
      weightGrams: 200,
      status: "removed",
    });
    await h()
      .db.insert(productMedia)
      .values([
        { shopId: SHOP_A, productId: product.id, s3Key: "uploads/a/1.jpg", position: 0 },
        { shopId: SHOP_A, productId: product.id, s3Key: "uploads/a/2.jpg", position: 1 },
      ]);
    const res = await feed();
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.shop).toEqual({ name: "Toko toko-a", url: `https://${HOST}` });
    expect(data.items).toHaveLength(2);
    const byId = Object.fromEntries(data.items.map((i: { id: string }) => [i.id, i]));
    expect(byId[m.id]).toEqual({
      id: m.id,
      item_group_id: product.id,
      title: "Kaos - M",
      description: "Kaos katun & adem banget",
      link: `https://${HOST}/produk/kaos`,
      image_link: "https://media.omza.test/uploads/a/1.jpg",
      additional_image_links: ["https://media.omza.test/uploads/a/2.jpg"],
      price: 75000,
      sale_price: null,
      availability: "in_stock",
      brand: "Toko toko-a",
      condition: "new",
      product_type: "Atasan",
    });
    expect(byId[l!.id]).toMatchObject({
      title: "Kaos - L",
      price: 100000,
      sale_price: 80000,
      availability: "out_of_stock",
    });
  });

  it("titles a single-variant product by its name, and falls back to it as description", async () => {
    await seedProduct(h().db, SHOP_A, { slug: "topi", sku: "topi", onHand: 0 });
    await h().db.update(variants).set({ trackStock: false });
    const res = await feed();
    const [item] = res.json().data.items;
    expect(item).toMatchObject({
      title: "Kaos",
      description: "Kaos",
      availability: "in_stock",
      image_link: null,
      additional_image_links: [],
      product_type: null,
      link: `https://${HOST}/produk/topi`,
    });
  });

  it("leaves out drafts, archived products, and stock held back by the channel buffer", async () => {
    const { product } = await seedProduct(h().db, SHOP_A, { slug: "draf", sku: "d" });
    await h().db.update(products).set({ status: "draft" }).where(eq(products.id, product.id));
    await seedProduct(h().db, SHOP_A, { slug: "sisa", sku: "s", onHand: 2 });
    await h()
      .db.update(salesChannels)
      .set({ stockBuffer: 2 })
      .where(eq(salesChannels.type, "own_store"));
    const items = (await feed()).json().data.items;
    expect(items).toHaveLength(1);
    expect(items[0].availability).toBe("out_of_stock");
  });

  it("links on the custom domain the request came through", async () => {
    await seedProduct(h().db, SHOP_A);
    await h().db.update(shops).set({ domain: "toko.example.com" }).where(eq(shops.id, SHOP_A));
    const res = await feed("Toko.Example.com:443");
    expect(res.json().data.items[0].link).toBe("https://toko.example.com/produk/kaos");
    expect(res.json().data.shop.url).toBe("https://toko.example.com");
  });

  it("answers 404 in mode uji", async () => {
    await markSandbox(h().db);
    expect((await feed()).statusCode).toBe(404);
  });
});

describe("GET /store/v1/feed on mulai", () => {
  it("answers 404", async () => {
    await seedProduct(h().db, SHOP_A);
    const res = await feed();
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toBe("Feed katalog tidak tersedia");
  });
});

describe("plainText", () => {
  it("strips tags and decodes entities", () => {
    expect(plainText("<style>p{}</style>A&lt;B&gt; &quot;C&quot; &#39;d&#x27; &copy; &#0;")).toBe(
      `A<B> "C" 'd' &copy;`
    );
    expect(plainText("baris<br>dua\n\n tiga")).toBe("baris dua tiga");
  });
});
