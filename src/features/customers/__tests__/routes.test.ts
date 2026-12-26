import { eq, sql } from "drizzle-orm";
import { seedProduct, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { buyers, plans, shopCustomers, shops } from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { createOrderFromChannel } from "../../orders/service.js";

const h = setupApp();
const store = storeClient(h);
const VIEW = ["shop.customer:view"];
let a: string;
let b: string;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  a = (await seedProduct(h().db, SHOP_A, { onHand: 9, price: 50000 })).variant.id;
  b = (await seedProduct(h().db, SHOP_B, { onHand: 9, price: 20000, sku: "b" })).variant.id;
});

/** Places and pays one order per shop for `email` (one checkout per shop). */
async function buy(email: string, items: [string, string, number][]) {
  const cart = await store.newCart();
  for (const [, variant] of items) await store.add(cart, variant, 1);
  for (const [shop, , price] of items) {
    const res = await store.checkout(cart, { email, expected_total: price, shops: [shop] });
    for (const order of res.json().data.orders) {
      await h().app.inject({
        method: "POST",
        url: `/v1/orders/${order.id}/confirm-payment`,
        headers: await h().as(["shop.order:manage"], { orgId: order.shop_id }),
      });
    }
  }
}

describe("customers", () => {
  it("shows a shop only its own customers and their orders with that shop", async () => {
    await buy("budi@x.com", [
      [SHOP_A, a, 50000],
      [SHOP_B, b, 20000],
    ]);
    const headers = await h().as(VIEW);
    const list = await h().app.inject({ url: "/v1/customers", headers });
    expect(list.json().data.total).toBe(1);
    const row = list.json().data.items[0];
    expect(row).toMatchObject({
      email: "budi@x.com",
      order_count: 1,
      total_spent: 50000,
      marketing_consent: false,
    });
    const detail = await h().app.inject({ url: `/v1/customers/${row.buyer_id}`, headers });
    expect(detail.json().data.orders).toHaveLength(1);
    expect(detail.json().data.orders[0].total).toBe(50000);
    expect(
      (await h().app.inject({ url: "/v1/customers?search=zzz", headers })).json().data.total
    ).toBe(0);
    expect(
      (await h().app.inject({ url: "/v1/customers?search=budi", headers })).json().data.total
    ).toBe(1);

    const patch = await h().app.inject({
      method: "PATCH",
      url: `/v1/customers/${row.buyer_id}`,
      headers,
      payload: { note: "Pelanggan setia" },
    });
    expect(patch.json().data.note).toBe("Pelanggan setia");
  });

  it("404s a buyer who never bought from this shop", async () => {
    await buy("budi@x.com", [[SHOP_B, b, 20000]]);
    const [buyer] = await h().db.select().from(buyers);
    const res = await h().app.inject({
      url: `/v1/customers/${buyer!.id}`,
      headers: await h().as(VIEW),
    });
    expect(res.statusCode).toBe(404);
  });

  it("never counts marketplace buyers as customers", async () => {
    const mall = await h().db.query.salesChannels.findFirst({
      where: (c, { eq: is }) => is(c.shopId, SHOP_A),
    });
    await withShop(h().db, SHOP_A, (tx) =>
      createOrderFromChannel(tx, {
        shopId: SHOP_A,
        channelId: mall!.id,
        externalOrderId: "X1",
        buyerSnapshot: { name: "Shopee Buyer" },
        lines: [{ variantId: a, qty: 1, unitPrice: 50000 }],
        status: "paid",
        occurredAt: new Date(),
      })
    );
    const res = await h().app.inject({ url: "/v1/customers", headers: await h().as(VIEW) });
    expect(res.json().data.total).toBe(0);
  });

  it("exports CSV with a BOM and defused formulas", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await buy("budi@x.com", [[SHOP_A, a, 50000]]);
    await h()
      .db.update(buyers)
      .set({ name: "=SUM(1)", phone: "+62812" })
      .where(eq(buyers.email, "budi@x.com"));
    const res = await h().app.inject({
      url: "/v1/customers/export",
      headers: await h().as(["shop.customer:export"]),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    // The decoder strips a BOM from `body`, so read the bytes.
    expect([...res.rawPayload.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = res.body.trim().split(/\r\n/);
    expect(lines[0]).toBe(
      "Nama,Email,Telepon,Jumlah Pesanan,Total Belanja,Pesanan Terakhir (WITA),Setuju Promosi"
    );
    expect(lines[1]).toMatch(
      /^'=SUM\(1\),budi@x\.com,'\+62812,1,50000,\d{4}-\d\d-\d\d \d\d:\d\d,Tidak$/
    );
  });

  it("exports phones Excel keeps whole and times in the shop's zone", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
    await buy("budi@x.com", [[SHOP_A, a, 50000]]);
    await h()
      .db.update(buyers)
      .set({ name: "Budi", phone: "0812 3456 7890", phoneE164: null })
      .where(eq(buyers.email, "budi@x.com"));
    await h()
      .db.update(shopCustomers)
      .set({ lastOrderAt: new Date("2026-12-18T22:06:37Z") })
      .where(eq(shopCustomers.shopId, SHOP_A));
    await h().db.update(shops).set({ timezone: "Asia/Jakarta" }).where(eq(shops.id, SHOP_A));
    const res = await h().app.inject({
      url: "/v1/customers/export",
      headers: await h().as(["shop.customer:export"]),
    });
    const lines = res.body.trim().split(/\r\n/);
    expect(lines[0]).toContain(",Pesanan Terakhir (WIB),");
    // A leading 0 would be dropped by Excel; `'+62…` stays text, like E.164 numbers already do.
    expect(lines[1]).toBe("Budi,budi@x.com,'+6281234567890,1,50000,2026-12-19 05:06,Tidak");
  });

  it("mulai exports customers", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    const res = await h().app.inject({
      url: "/v1/customers/export",
      headers: await h().as(["shop.customer:export"]),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
  });

  it("refuses the export on a plan without it, but still lists customers", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    // Every seeded plan has it, but the limit stays data: switch it off.
    await h()
      .db.update(plans)
      .set({ limits: sql`${plans.limits} || '{"customer_export": false}'::jsonb` })
      .where(eq(plans.code, "mulai"));
    const res = await h().app.inject({
      url: "/v1/customers/export",
      headers: await h().as(["shop.customer:export"]),
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.headers["content-disposition"]).toBeUndefined();
    expect(res.json().message).toBe(
      "Ekspor pelanggan tidak termasuk paket ini. Tersedia di paket Omza Tumbuh"
    );
    const list = await h().app.inject({ url: "/v1/customers", headers: await h().as(VIEW) });
    expect(list.statusCode).toBe(200);
  });

  it("needs the export permission", async () => {
    const res = await h().app.inject({ url: "/v1/customers/export", headers: await h().as(VIEW) });
    expect(res.statusCode).toBe(403);
  });
});

describe("customers without an email", () => {
  async function phoneOnly() {
    const [buyer] = await h()
      .db.insert(buyers)
      .values({ phoneE164: "+6281234567890", name: "Wati" })
      .returning();
    await h().db.insert(shopCustomers).values({
      shopId: SHOP_A,
      buyerId: buyer!.id,
      firstOrderAt: new Date(),
      lastOrderAt: new Date(),
      orderCount: 1,
      totalSpent: 50000,
    });
    return buyer!;
  }

  it("lists a phone-only customer", async () => {
    await phoneOnly();
    const list = await h().app.inject({ url: "/v1/customers", headers: await h().as(VIEW) });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.items[0]).toMatchObject({
      name: "Wati",
      email: null,
      phone: "+6281234567890",
    });
  });

  it("search finds a customer by WhatsApp number in any spelling", async () => {
    const buyer = await phoneOnly();
    const headers = await h().as(VIEW);
    for (const term of ["0812 3456 7890", "+6281234567890", "6281234567890"]) {
      const res = await h().app.inject({
        url: `/v1/customers?search=${encodeURIComponent(term)}`,
        headers,
      });
      expect(res.json().data.items.map((c: { buyer_id: string }) => c.buyer_id)).toEqual([
        buyer.id,
      ]);
    }
  });
});

describe("searching customers by the phone number on screen", () => {
  async function customer(values: { name: string; phoneE164?: string; phone?: string }) {
    const email = `${values.name.toLowerCase()}@x.com`;
    const [buyer] = await h()
      .db.insert(buyers)
      .values({ email, ...values })
      .returning();
    await h().db.insert(shopCustomers).values({
      shopId: SHOP_A,
      buyerId: buyer!.id,
      firstOrderAt: new Date(),
      lastOrderAt: new Date(),
      orderCount: 1,
      totalSpent: 50000,
    });
  }
  async function found(term: string): Promise<string[]> {
    const res = await h().app.inject({
      url: `/v1/customers?search=${encodeURIComponent(term)}`,
      headers: await h().as(VIEW),
    });
    expect(res.statusCode).toBe(200);
    const { items, total } = res.json().data;
    expect(total).toBe(items.length);
    return items.map((c: { name: string }) => c.name).sort();
  }

  it.each(["0812", "62812", "+62812", "+62 0812", "812-3456", "34567", "7890"])(
    "finds a verified number by the part %s",
    async (term) => {
      await customer({ name: "Wati", phoneE164: "+6281234567890" });
      await customer({ name: "Sari", phoneE164: "+6285711112222" });
      expect(await found(term)).toEqual(["Wati"]);
    }
  );

  it.each(["0812-3456-7890", "62 812 3456 7890", "+62 0812 3456 7890", "81234567890"])(
    "finds an unverified number stored as %s",
    async (phone) => {
      await customer({ name: "Budi", phone });
      for (const term of ["081234567890", "+6281234567890", "0812 34", "62812", "567890"]) {
        expect(await found(term)).toEqual(["Budi"]);
      }
    }
  );

  it("finds a foreign number, and does not read it as Indonesian", async () => {
    await customer({ name: "Kenji", phoneE164: "+819012345678" });
    expect(await found("+8190")).toEqual(["Kenji"]);
    expect(await found("08190")).toEqual([]);
  });

  it("finds a guest by the phone on their latest order", async () => {
    await buy("guest@x.com", [[SHOP_A, a, 50000]]);
    const headers = await h().as(VIEW);
    const shown = (await h().app.inject({ url: "/v1/customers", headers })).json().data.items[0];
    expect(shown.phone).toMatch(/\d{6}/);
    expect(await found(shown.phone)).toEqual([shown.name]);
    expect(await found(shown.phone.slice(-5))).toEqual([shown.name]);
  });

  it("never matches a contact number hidden behind the verified one", async () => {
    await customer({ name: "Wati", phoneE164: "+6281234567890", phone: "085799998888" });
    expect(await found("085799998888")).toEqual([]);
  });

  it("leaves phones out of text and very short searches", async () => {
    await customer({ name: "Wati", phoneE164: "+6281234567890" });
    expect(await found("81")).toEqual([]);
    expect(await found("toko 812")).toEqual([]);
    expect(await found("---")).toEqual([]);
  });
});

describe("the export on a single-shop deployment", () => {
  const single = setupApp({ SINGLE_SHOP_ID: SHOP_A });

  it("is never limited", async () => {
    await seedShop(single().db, SHOP_A);
    const res = await single().app.inject({
      url: "/v1/customers/export",
      headers: await single().as(["shop.customer:export"]),
    });
    expect(res.statusCode).toBe(200);
  });
});
