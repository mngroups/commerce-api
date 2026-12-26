import { eq } from "drizzle-orm";
import {
  SUSPENDED,
  seedOrder,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import type { ShopCaller } from "../../../auth-context.js";
import {
  orderLines,
  orders,
  productMedia,
  products,
  shops,
  variants,
} from "../../../db/schema/index.js";
import { shopExportRepository } from "../repository.js";
import { createShopExportService, EXPORT_PAGE } from "../service.js";

const MEDIA = "https://media.example.com";
const h = setupApp({ MEDIA_BASE_URL: MEDIA });

const PRODUCTS = "/v1/shop/export/products.csv";
const ORDERS = "/v1/shop/export/orders.csv";
const PERMISSION = { [PRODUCTS]: "shop.product:manage", [ORDERS]: "shop.order:manage" };

const PRODUCT_HEADER = "Nama,SKU,Opsi,Harga,Berat (gram),Stok,Status,URL Foto";
const orderHeader = (zone: string) =>
  `Nomor Pesanan,Tanggal (${zone}),Status,Nama Pembeli,Telepon,Alamat,SKU,Produk,Opsi,Jumlah,Harga Satuan,Ongkir,Diskon,Total,Kurir,Nomor Resi`;

/** A minimal RFC 4180 reader, so quoting is checked by reading the file back. */
function parse(body: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const text = body.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\r" && text[i + 1] === "\n") {
      i++;
      rows.push([...row, cell]);
      row = [];
      cell = "";
    } else cell += c;
  }
  return rows;
}

async function download(url: keyof typeof PERMISSION) {
  const res = await h().app.inject({ url, headers: await h().as([PERMISSION[url]]) });
  expect(res.statusCode).toBe(200);
  return res;
}

async function order(
  shopId: string,
  number: string,
  lines: Partial<typeof orderLines.$inferInsert>[],
  values: Partial<typeof orders.$inferInsert> = {}
) {
  const row = await seedOrder(h().db, shopId, number);
  if (Object.keys(values).length) {
    await h().db.update(orders).set(values).where(eq(orders.id, row.id));
  }
  for (const line of lines) {
    await h()
      .db.insert(orderLines)
      .values({
        orderId: row.id,
        shopId,
        variantId: crypto.randomUUID(),
        productName: "Kaos",
        variantLabel: "M",
        sku: "kaos-m",
        unitPrice: 50000,
        qty: 1,
        weightGrams: 200,
        lineTotal: 50000,
        ...line,
      });
  }
  return row;
}

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each([PRODUCTS, ORDERS] as const)("GET %s", (url) => {
  it("is a CSV download with a BOM, header only for an empty shop", async () => {
    const res = await download(url);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="${url === PRODUCTS ? "produk" : "pesanan"}.csv"`
    );
    expect([...res.rawPayload.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(parse(res.body)).toHaveLength(1);
  });

  it("needs its permission", async () => {
    const other = url === PRODUCTS ? "shop.order:manage" : "shop.product:manage";
    const res = await h().app.inject({
      url,
      headers: await h().as([other, "shop.order:view", "shop.customer:export"]),
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers["content-disposition"]).toBeUndefined();
  });

  it("answers an error, not a cut file, when the first read fails", async () => {
    const read = url === PRODUCTS ? "products" : "orders";
    const spy = vi.spyOn(shopExportRepository, read).mockImplementation(() => {
      throw new Error("database down");
    });
    const res = await h().app.inject({ url, headers: await h().as([PERMISSION[url]]) });
    expect(spy).toHaveBeenCalled();
    expect(res.statusCode).toBe(500);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body).not.toContain("Nama");
  });

  it("needs a signed-in seller", async () => {
    expect((await h().app.inject({ url })).statusCode).toBe(401);
  });

  it("works for a closed shop on the smallest plan", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai", status: "cancelled" });
    await seedProduct(h().db, SHOP_A);
    await order(SHOP_A, "A-1", [{}]);
    for (const reason of ["overdue", "operator"] as const) {
      await h()
        .db.update(shops)
        .set({ ...SUSPENDED, suspendedReason: reason })
        .where(eq(shops.id, SHOP_A));
      expect(parse((await download(url)).body)).toHaveLength(2);
    }
  });

  it("never reads another shop, even one asked for by header", async () => {
    await seedProduct(h().db, SHOP_B, { sku: "rahasia" });
    await order(SHOP_B, "B-1", [{ sku: "rahasia" }]);
    const res = await download(url);
    expect(res.body).not.toContain("rahasia");
    expect(parse(res.body)).toHaveLength(1);
    const headers = await h().as([PERMISSION[url]]);
    const foreign = await h().app.inject({ url, headers: { ...headers, "x-omza-shop": SHOP_B } });
    expect(foreign.statusCode).toBe(403);
  });
});

describe("the products download", () => {
  it("writes one row per variant with options, price, weight, stock, status and photos", async () => {
    const { product } = await seedProduct(h().db, SHOP_A, { onHand: 7, price: 75000 });
    await h()
      .db.insert(variants)
      .values([
        {
          shopId: SHOP_A,
          productId: product.id,
          sku: "kaos-l",
          options: { Ukuran: "L", Warna: "Merah" },
          price: 80000,
          weightGrams: 210,
          trackStock: false,
        },
        {
          shopId: SHOP_A,
          productId: product.id,
          sku: "kaos-old",
          price: 1,
          status: "removed",
        },
      ]);
    await h()
      .db.insert(productMedia)
      .values([
        { shopId: SHOP_A, productId: product.id, s3Key: "p/second.jpg", position: 1 },
        { shopId: SHOP_A, productId: product.id, s3Key: "p/first.jpg", position: 0 },
      ]);
    const archived = await seedProduct(h().db, SHOP_A, { slug: "topi" });
    await h()
      .db.update(products)
      .set({ status: "archived", name: "Topi" })
      .where(eq(products.id, archived.product.id));

    // Option order is jsonb's own, as in the variant labels elsewhere.
    const photos = `${MEDIA}/p/first.jpg ${MEDIA}/p/second.jpg`;
    expect(parse((await download(PRODUCTS)).body)).toEqual([
      PRODUCT_HEADER.split(","),
      ["Kaos", "kaos-l", "Warna: Merah / Ukuran: L", "80000", "210", "", "Aktif", photos],
      ["Kaos", "kaos-m", "Ukuran: M", "75000", "200", "7", "Aktif", photos],
      ["Topi", "topi-m", "Ukuran: M", "75000", "200", "0", "Diarsipkan", ""],
    ]);
  });

  it("defuses formulas and keeps commas, quotes and new lines", async () => {
    const { product, variant } = await seedProduct(h().db, SHOP_A, { sku: "+SKU" });
    const name = 'Kaos "polos", hitam\nlengan panjang';
    await h().db.update(products).set({ name }).where(eq(products.id, product.id));
    await h()
      .db.update(variants)
      .set({ options: { "@opsi": "-1" } })
      .where(eq(variants.id, variant.id));
    const [, row] = parse((await download(PRODUCTS)).body);
    expect(row?.slice(0, 3)).toEqual([name, "'+SKU", "'@opsi: -1"]);
  });
});

describe("the orders download", () => {
  const address = {
    recipient: "Budi",
    phone: "0812 3456 7890",
    line1: "Jl. Mawar 1",
    district: "Kuta",
    city: "Badung",
    province: "Bali",
    postal_code: "80361",
    note: "pagar hijau",
  };

  it("writes one row per line, with the order's amounts repeated, oldest order first", async () => {
    await h().db.update(shops).set({ timezone: "Asia/Jakarta" }).where(eq(shops.id, SHOP_A));
    await order(SHOP_A, "A-2", [{}], { createdAt: new Date("2026-12-20T01:00:00Z"), address: {} });
    await order(
      SHOP_A,
      "A-1",
      [
        { sku: "a", productName: "Kaos", variantLabel: "M", qty: 2, unitPrice: 50000 },
        { sku: "b", productName: "Topi", variantLabel: "Hitam", qty: 1, unitPrice: 30000 },
      ],
      {
        createdAt: new Date("2026-12-18T22:06:37Z"),
        status: "shipped",
        buyerSnapshot: { name: "Budi", phone: "0812 3456 7890" },
        address,
        shippingCost: 10000,
        discountAmount: 5000,
        total: 135000,
        courier: "JNE",
        service: "REG",
        trackingNumber: "JNE123",
      }
    );
    const shared = ["10000", "5000", "135000", "JNE REG", "JNE123"];
    const head = [
      "A-1",
      "2026-12-19 05:06",
      "Dikirim",
      "Budi",
      "'+6281234567890",
      "Jl. Mawar 1, Kuta, Badung, Bali, 80361",
    ];
    const rows = parse((await download(ORDERS)).body);
    expect(rows[0]).toEqual(orderHeader("WIB").split(","));
    expect(rows.slice(1, 3)).toEqual([
      [...head, "a", "Kaos", "M", "2", "50000", ...shared],
      [...head, "b", "Topi", "Hitam", "1", "30000", ...shared],
    ]);
    expect(rows[3]?.slice(0, 6)).toEqual([
      "A-2",
      "2026-12-20 08:00",
      "Menunggu pembayaran",
      "A",
      "'+628123456789",
      "",
    ]);
  });

  it("falls back to the address for the buyer, and defuses formulas", async () => {
    await order(SHOP_A, "A-1", [{ productName: "=HYPERLINK(1)", sku: "@x" }], {
      buyerSnapshot: {},
      address: { ...address, recipient: "=Budi", line1: '-Jl, "A"\nB' },
    });
    const [header, row] = parse((await download(ORDERS)).body);
    expect(header).toEqual(orderHeader("WITA").split(","));
    expect(row?.slice(3, 8)).toEqual([
      "'=Budi",
      "'+6281234567890",
      '\'-Jl, "A"\nB, Kuta, Badung, Bali, 80361',
      "'@x",
      "'=HYPERLINK(1)",
    ]);
  });
});

describe("batches", () => {
  const caller = { shopId: SHOP_A } as ShopCaller;

  async function chunksOf(source: AsyncIterable<string>): Promise<string[]> {
    const chunks: string[] = [];
    for await (const chunk of source) chunks.push(chunk);
    return chunks;
  }

  it("reads products a page at a time, skipping and repeating none", async () => {
    const rows = await h()
      .db.insert(products)
      .values(
        Array.from({ length: EXPORT_PAGE + 1 }, (_, i) => ({
          shopId: SHOP_A,
          slug: `p-${i}`,
          name: `Produk ${i}`,
          description: "",
        }))
      )
      .returning({ id: products.id });
    await h()
      .db.insert(variants)
      .values(rows.map((p, i) => ({ shopId: SHOP_A, productId: p.id, sku: `s-${i}`, price: 1 })));
    const chunks = await chunksOf(createShopExportService(h().db).products(caller));
    expect(chunks).toHaveLength(3); // header, a full page, the rest
    const skus = parse(chunks.join(""))
      .slice(1)
      .map((r) => r[1]);
    expect(new Set(skus).size).toBe(EXPORT_PAGE + 1);
    expect(skus).toHaveLength(EXPORT_PAGE + 1);
  });

  it("reads orders a page at a time, skipping and repeating none", async () => {
    const channel = (await seedOrder(h().db, SHOP_A, "first")).channelId;
    await h().db.delete(orders);
    const rows = await h()
      .db.insert(orders)
      .values(
        Array.from({ length: EXPORT_PAGE + 1 }, (_, i) => ({
          shopId: SHOP_A,
          channelId: channel,
          buyerSnapshot: {},
          number: `N-${i}`,
          status: "paid" as const,
          statusTokenHash: String(i).padStart(64, "0"),
          subtotal: 0,
          total: 0,
          address: {},
          courier: "",
          service: "",
        }))
      )
      .returning({ id: orders.id });
    await h()
      .db.insert(orderLines)
      .values(
        rows.map((o) => ({
          orderId: o.id,
          shopId: SHOP_A,
          variantId: o.id,
          productName: "Kaos",
          variantLabel: "M",
          sku: "s",
          unitPrice: 1,
          qty: 1,
          weightGrams: 1,
          lineTotal: 1,
        }))
      );
    const chunks = await chunksOf(createShopExportService(h().db).orders(caller));
    expect(chunks).toHaveLength(3);
    const numbers = parse(chunks.join(""))
      .slice(1)
      .map((r) => r[0]);
    expect(numbers).toHaveLength(EXPORT_PAGE + 1);
    expect(new Set(numbers).size).toBe(EXPORT_PAGE + 1);
  });
});
