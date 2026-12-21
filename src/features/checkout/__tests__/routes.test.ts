import { eq } from "drizzle-orm";
import {
  markSandbox,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { ADDRESS, storeClient } from "../../../__tests__/store.js";
import {
  checkouts,
  orders,
  outbox,
  products,
  shopPaymentAccounts,
  shops,
  stockReservations,
  variants,
  voucherRedemptions,
  vouchers,
} from "../../../db/schema/index.js";

const h = setupApp();
const store = storeClient(h);
let a: string;
let b: string;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await h()
    .db.update(shops)
    .set({
      flatShippingCost: 10000,
      bankTransfer: { bank: "BCA", account_number: "1234567890", account_name: "Toko A" },
    })
    .where(eq(shops.id, SHOP_A));
  a = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
  b = (await seedProduct(h().db, SHOP_B, { onHand: 5, price: 20000, sku: "b" })).variant.id;
});

describe("ad attribution", () => {
  const attribution = {
    fbp: "fb.1.1700000000000.111",
    fbc: "fb.1.1700000000000.click",
    ttp: "ttp-1",
    ttclid: null,
    user_agent: "Mozilla/5.0",
  };

  it("stores the consented ad ids on the order, and null without them", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, {
      expected_total: 60000,
      shops: [SHOP_A],
      extra: { attribution },
    });
    expect(res.statusCode).toBe(201);
    const [row] = await h().db.select().from(orders);
    expect(row?.attribution).toEqual(attribution);

    const other = await store.newCart();
    await store.add(other, a, 1);
    const second = await store.checkout(other, {
      expected_total: 60000,
      shops: [SHOP_A],
      extra: { attribution: { fbp: null, fbc: null } },
    });
    expect(second.statusCode).toBe(201);
    const rows = await h().db.select().from(orders);
    expect(rows.find((r) => r.id !== row?.id)?.attribution).toBeNull();
  });

  it("refuses an over-long value", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, {
      expected_total: 60000,
      shops: [SHOP_A],
      extra: { attribution: { ...attribution, user_agent: "x".repeat(501) } },
    });
    expect(res.statusCode).toBe(422);
  });
});

describe("the buyer's number", () => {
  it.each(["081234567890", "6281234567890", "+6281234567890"])(
    "stores %s as one number",
    async (phone) => {
      const cart = await store.newCart();
      await store.add(cart, a, 1);
      const res = await store.checkout(cart, {
        expected_total: 60000,
        shops: [SHOP_A],
        extra: { address: { ...ADDRESS, phone } },
      });
      expect(res.statusCode).toBe(201);
      const [row] = await h().db.select().from(orders);
      expect(row?.buyerPhoneE164).toBe("+6281234567890");
      expect(row?.address.phone).toBe(phone);
    }
  );
});

async function voucher(patch: Partial<typeof vouchers.$inferInsert> = {}) {
  await h()
    .db.insert(vouchers)
    .values({
      shopId: SHOP_A,
      code: "HEMAT",
      kind: "fixed",
      value: 10000,
      startsAt: new Date(Date.now() - 60_000),
      endsAt: new Date(Date.now() + 3_600_000),
      ...patch,
    });
}
const reserved = async (id: string) =>
  (await h().db.select().from(variants).where(eq(variants.id, id)))[0]?.reserved;

describe("checkout", () => {
  it("refuses orders on the demo shop and holds no stock", async () => {
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_B));
    const cart = await store.newCart();
    await store.add(cart, b, 1);
    const res = await store.checkout(cart, { expected_total: 20000, shops: [SHOP_B] });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe("Toko demo tidak menerima pesanan");
    expect(await h().db.select().from(orders)).toHaveLength(0);
    expect(await reserved(b)).toBe(0);
  });

  it("orders only the chosen shop and keeps other shops' items in the cart (Review Focus 5)", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 2);
    await store.add(cart, b, 1);
    const res = await store.checkout(cart, { expected_total: 110000, shops: [SHOP_A, SHOP_B] });
    expect(res.statusCode).toBe(201);
    const { orders: placed } = res.json().data;
    expect(placed).toHaveLength(1);
    const [orderA] = placed;
    expect(orderA).toMatchObject({
      shop_id: SHOP_A,
      status: "pending_payment",
      subtotal: 100000,
      shipping_cost: 10000,
      total: 110000,
      shop_name: "Toko toko-a",
      shop_timezone: "Asia/Makassar",
      payment: {
        method: "manual_transfer",
        instructions: "Transfer ke BCA 1234567890 a.n. Toko A sebesar Rp110.000",
        url: null,
      },
      shipment: { courier: "Kurir Toko", service: "Reguler", tracking_number: null },
    });
    expect(orderA.number).toMatch(/^INV\/\d{6}\/0001$/);
    expect(orderA.status_token).toEqual(expect.any(String));
    expect(await h().db.select().from(checkouts)).toHaveLength(1);
    const [mail] = (await h().db.select().from(outbox)).filter(
      (r) => r.topic === "notification.send"
    );
    expect(String(mail?.payload.text)).toMatch(/Bayar sebelum: .* WITA/);
    expect(mail?.payload.content).toMatchObject({
      rows: expect.arrayContaining([
        { label: "Total", value: "Rp110.000" },
        { label: "Nomor rekening", value: "1234567890" },
        { label: "Atas nama", value: "Toko A" },
      ]),
    });
    expect(await reserved(a)).toBe(2);
    expect(await reserved(b)).toBe(0);
    const left = await h().app.inject({ url: "/store/v1/cart", headers: cart });
    expect(left.statusCode).toBe(200);
    expect(left.json().data.lines.map((l: { variant_id: string }) => l.variant_id)).toEqual([b]);

    // The rest of the cart is a checkout of its own; then the cart is gone.
    const second = await store.checkout(cart, { expected_total: 20000, shops: [SHOP_B] });
    expect(second.statusCode).toBe(201);
    expect(second.json().data.orders[0].shop_id).toBe(SHOP_B);
    expect((await h().app.inject({ url: "/store/v1/cart", headers: cart })).statusCode).toBe(404);

    const lookup = await h().app.inject({ url: `/store/v1/orders/${orderA.status_token}` });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().data).toMatchObject({
      id: orderA.id,
      status_token: null,
      address_masked: "Budi, Jakarta Selatan, 08*******890",
    });
    expect(lookup.json().data.lines[0]).toMatchObject({
      qty: 2,
      unit_price: 50000,
      variant_label: "M",
    });
    expect((await h().app.inject({ url: "/store/v1/orders/nope" })).statusCode).toBe(404);
  });

  it("ignores shipping and vouchers keyed to another shop", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, {
      expected_total: 60000,
      shops: [SHOP_A, SHOP_B],
      vouchers: { [SHOP_B]: "NOPE" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.orders[0].total).toBe(60000);
  });

  it("refuses a shop with nothing in the cart", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, { expected_total: 0, shops: [SHOP_B] });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Keranjang kosong");
  });

  it("pay for a manual order returns its instructions", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const order = (await store.checkout(cart, { expected_total: 60000, shops: [SHOP_A] })).json()
      .data.orders[0];
    const res = await h().app.inject({
      method: "POST",
      url: `/store/v1/orders/${order.status_token}/pay`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.payment).toMatchObject({
      method: "manual_transfer",
      instructions: "Transfer ke BCA 1234567890 a.n. Toko A sebesar Rp60.000",
      url: null,
    });
  });

  it("uses manual transfer for a Xendit shop when PAYMENT_CREDENTIALS_KEY is unset", async () => {
    await h()
      .db.insert(shopPaymentAccounts)
      .values({ shopId: SHOP_A, provider: "xendit", credentialsEnc: "v1:x:y:z" });
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, { expected_total: 60000, shops: [SHOP_A] });
    expect(res.json().data.orders[0].payment).toMatchObject({
      method: "manual_transfer",
      url: null,
    });
  });

  it("storefront checkout is own_store with a 0 fee snapshot, even with via: mall", async () => {
    await seedSubscription(h().db, SHOP_B, { plan: "mulai" });
    const cart = await store.newCart();
    await store.add(cart, b, 1);
    const res = await store.checkout(cart, {
      expected_total: 20000,
      shops: [SHOP_B],
      extra: { via: "mall" },
    });
    expect(res.statusCode).toBe(201);
    const [order] = await h().db.select().from(orders);
    const channel = await h().db.query.salesChannels.findFirst({
      where: (c, { eq: is }) => is(c.id, order!.channelId),
    });
    expect(channel?.type).toBe("own_store");
    expect(order?.platformFeeBps).toBe(0);
  });

  it("lets only one of two racing checkouts take the last unit (Review Focus 1)", async () => {
    await h().db.update(variants).set({ onHand: 1 }).where(eq(variants.id, a));
    const c1 = await store.newCart();
    const c2 = await store.newCart();
    await store.add(c1, a, 1);
    await store.add(c2, a, 1);
    const results = await Promise.all([
      store.checkout(c1, { expected_total: 60000, shops: [SHOP_A] }),
      store.checkout(c2, { expected_total: 60000, shops: [SHOP_A], email: "b@x.com" }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.statusCode === 409)?.json().message).toBe("Stok tidak cukup");
    expect(await reserved(a)).toBe(1);
    expect(await h().db.select().from(orders)).toHaveLength(1);
  });

  it("refuses a changed price with the refreshed cart, then accepts it (Review Focus 5)", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    await h().db.update(variants).set({ price: 55000 }).where(eq(variants.id, a));
    const res = await store.checkout(cart, { expected_total: 60000, shops: [SHOP_A] });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe("Harga berubah");
    expect(res.json().data.cart.lines[0].unit_price).toBe(55000);
    expect(await h().db.select().from(stockReservations)).toHaveLength(0);
    expect(await h().db.select().from(orders)).toHaveLength(0);
    const retry = await store.checkout(cart, { expected_total: 65000, shops: [SHOP_A] });
    expect(retry.statusCode).toBe(201);
  });

  it("refuses a wrong expected total even when prices held", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, { expected_total: 1, shops: [SHOP_A] });
    expect(res.statusCode).toBe(409);
  });

  it("names a product no longer on sale", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    await h().db.update(products).set({ status: "archived" }).where(eq(products.shopId, SHOP_A));
    const res = await store.checkout(cart, { expected_total: 60000, shops: [SHOP_A] });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Produk Kaos tidak tersedia lagi");
  });

  it("refuses an empty cart, an unknown cart and a missing shipping option", async () => {
    const cart = await store.newCart();
    const empty = await store.checkout(cart, { expected_total: 0, shops: [], shop: SHOP_A });
    expect(empty.statusCode).toBe(422);
    expect(empty.json().message).toBe("Keranjang kosong");
    expect(
      (
        await store.checkout(
          { "x-cart-token": "nope" },
          { expected_total: 0, shops: [], shop: SHOP_A }
        )
      ).statusCode
    ).toBe(404);
    await store.add(cart, a, 1);
    const noShip = await store.checkout(cart, { expected_total: 60000, shops: [], shop: SHOP_A });
    expect(noShip.statusCode).toBe(422);
    expect(noShip.json().message).toBe("Pilihan pengiriman tidak valid");
  });

  it("applies a voucher; quota 1 holds under a race (Review Focus 4)", async () => {
    await voucher({ quota: 1, perBuyerLimit: 5 });
    const c1 = await store.newCart();
    const c2 = await store.newCart();
    await store.add(c1, a, 1);
    await store.add(c2, a, 1);
    const p = { expected_total: 50000, shops: [SHOP_A], vouchers: { [SHOP_A]: "hemat" } };
    const results = await Promise.all([
      store.checkout(c1, p),
      store.checkout(c2, { ...p, email: "b@x.com" }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    const ok = results.find((r) => r.statusCode === 201)?.json().data.orders[0];
    expect(ok).toMatchObject({ discount_amount: 10000, total: 50000 });
    expect(await h().db.select().from(voucherRedemptions)).toHaveLength(1);
    expect((await h().db.select().from(vouchers))[0]?.usedCount).toBe(1);
  });

  it("counts a guest's use against the same email after login (Review Focus 4)", async () => {
    await voucher();
    const guest = await store.newCart();
    await store.add(guest, a, 1);
    const p = { expected_total: 50000, shops: [SHOP_A], vouchers: { [SHOP_A]: "HEMAT" } };
    expect((await store.checkout(guest, p)).statusCode).toBe(201);
    const buyer = await store.login("A@x.com");
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, { ...p, headers: buyer });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Voucher ini sudah kamu pakai");
    // The storefront drops the discount it showed when the voucher is what was refused.
    expect(res.json().data).toEqual({ field: "voucher" });
  });

  it("refuses a voucher from another shop", async () => {
    await voucher({ shopId: SHOP_B });
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, {
      expected_total: 50000,
      shops: [SHOP_A],
      vouchers: { [SHOP_A]: "HEMAT" },
    });
    expect(res.statusCode).toBe(422);
  });

  it("lists the storefront shop's orders for a buyer, guest orders under their email included", async () => {
    await h().db.update(shops).set({ domain: "toko-a.id" }).where(eq(shops.id, SHOP_A));
    const guest = await store.newCart();
    await store.add(guest, a, 1);
    await store.checkout(guest, { expected_total: 60000, shops: [SHOP_A] });
    const buyer = await store.login("a@x.com");
    for (const [variant, shop, total] of [
      [a, SHOP_A, 60000],
      [b, SHOP_B, 20000],
    ] as const) {
      const cart = await store.newCart();
      await store.add(cart, variant, 1);
      await store.checkout(cart, { expected_total: total, shops: [shop], headers: buyer });
    }
    const res = await h().app.inject({
      url: "/store/v1/me/orders",
      headers: { ...buyer, "x-shop-host": "toko-a.id" },
    });
    const items = res.json().data.items as { shop_id: string; status_token: unknown }[];
    expect(items.map((o) => o.shop_id)).toEqual([SHOP_A, SHOP_A]);
    expect(items[0]?.status_token).toBeNull();
    expect((await h().app.inject({ url: "/store/v1/me/orders" })).statusCode).toBe(401);
  });
});

describe("shipping quote", () => {
  it("quotes the flat rate for a shop", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await h().app.inject({
      method: "POST",
      url: "/store/v1/shipping/quote",
      payload: { shop_id: SHOP_A, cart_token: cart["x-cart-token"], address: ADDRESS },
    });
    expect(res.json().data).toEqual([
      {
        option_id: "flat",
        courier: "Kurir Toko",
        service: "Reguler",
        cost: 10000,
        etd_days: "2-4",
        cod: false,
      },
    ]);
  });

  it("refuses cash on delivery at the flat rate, and places nothing", async () => {
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, {
      shops: [SHOP_A],
      expected_total: 60000,
      extra: { payment: "cod" },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("COD tidak tersedia untuk pesanan ini");
    expect(await h().db.select().from(orders)).toEqual([]);
  });

  it("refuses cash on delivery in a sandbox shop before anything else", async () => {
    await markSandbox(h().db);
    const cart = await store.newCart();
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, {
      shops: [SHOP_A],
      expected_total: 60000,
      extra: { payment: "cod" },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("COD tidak tersedia untuk pesanan ini");
  });
});
