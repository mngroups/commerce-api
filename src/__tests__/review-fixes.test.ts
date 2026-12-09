import { eq } from "drizzle-orm";
import { buyers, shops, stockReservations } from "../db/schema/index.js";
import { withShop, withSystem } from "../db/with-shop.js";
import { createShopsRepository } from "../features/shops/repository.js";
import { createShopsService } from "../features/shops/service.js";
import { stockRepository } from "../features/stock/repository.js";
import { createHandlers } from "../jobs/handlers.js";
import { createConsoleSender } from "../ports/notifications.js";
import { seedOrder, seedProduct, seedShop } from "./fixtures.js";
import { setupApp } from "./harness.js";
import { SHOP_A, SHOP_B } from "./helpers.js";
import { storeClient } from "./store.js";

const h = setupApp();
const store = storeClient(h);

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

describe("final review #2: guests never write a buyer's profile", () => {
  it("keeps a guest's details on the order only; the shop still sees a name", async () => {
    const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
    const cart = await store.newCart();
    await store.add(cart, variant.id, 1);
    const res = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A] });
    await h().app.inject({
      method: "POST",
      url: `/v1/orders/${res.json().data.orders[0].id}/confirm-payment`,
      headers: await h().as(["shop.order:manage"]),
    });
    const [buyer] = await h().db.select().from(buyers);
    expect(buyer).toMatchObject({ name: null, phone: null });
    const list = await h().app.inject({
      url: "/v1/customers",
      headers: await h().as(["shop.customer:view"]),
    });
    expect(list.json().data.items[0]).toMatchObject({
      name: "Budi Santoso",
      phone: "081234567890",
    });
  });

  it("fills an empty profile from a logged-in buyer's own checkout", async () => {
    const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
    const session = await store.login("a@x.com");
    const cart = await store.newCart();
    await store.add(cart, variant.id, 1);
    await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A], headers: session });
    const [buyer] = await h().db.select().from(buyers);
    expect(buyer).toMatchObject({
      name: "Budi Santoso",
      phone: "081234567890",
      phoneVerified: false,
    });
  });
});

describe("final review #3: one lock order everywhere", () => {
  it("places a multi-shop checkout shop by shop in id order", async () => {
    const a = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 1000 })).variant.id;
    const b = (await seedProduct(h().db, SHOP_B, { onHand: 5, price: 1000, sku: "b" })).variant.id;
    const cart = await store.newCart();
    await store.add(cart, b, 1);
    await store.add(cart, a, 1);
    const res = await store.checkout(cart, { expected_total: 2000, shops: [SHOP_A, SHOP_B] });
    expect(res.json().data.orders.map((o: { shop_id: string }) => o.shop_id)).toEqual([
      SHOP_A,
      SHOP_B,
    ]);
  });

  it("reads an order's reservations in variant order and never releases one twice", async () => {
    const v1 = (await seedProduct(h().db, SHOP_A, { slug: "p1", sku: "s1", onHand: 5 })).variant.id;
    const v2 = (await seedProduct(h().db, SHOP_A, { slug: "p2", sku: "s2", onHand: 5 })).variant.id;
    const order = await seedOrder(h().db, SHOP_A);
    const [hi, lo] = [v1, v2].sort().reverse() as [string, string];
    const expiresAt = new Date(Date.now() + 60_000);
    await h()
      .db.insert(stockReservations)
      .values([
        { shopId: SHOP_A, variantId: hi, orderId: order.id, qty: 1, expiresAt },
        { shopId: SHOP_A, variantId: lo, orderId: order.id, qty: 1, expiresAt },
      ]);
    const held = await withShop(h().db, SHOP_A, (tx) => stockRepository.heldForOrder(tx, order.id));
    expect(held.map((r) => r.variantId)).toEqual([lo, hi]);
    const id = held[0]!.id;
    const first = await withShop(h().db, SHOP_A, (tx) =>
      stockRepository.setReservationStatus(tx, id, "released")
    );
    const again = await withShop(h().db, SHOP_A, (tx) =>
      stockRepository.setReservationStatus(tx, id, "released")
    );
    expect([first, again]).toEqual([true, false]);
  });

  it("answers a deadlock or serialization failure with 503, not 500", async () => {
    for (const code of ["40P01", "40001"]) {
      const fail = () => Promise.reject(Object.assign(new Error("x"), { code }));
      await expect(withSystem(h().db, fail)).rejects.toMatchObject({ code: 503 });
      await expect(withShop(h().db, SHOP_A, fail)).rejects.toMatchObject({ code: 503 });
    }
  });
});

describe("final review #4: checkout is limited per cart, not per storefront", () => {
  it("lets many carts behind one storefront address check out", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const cart = await store.newCart();
      codes.push((await store.checkout(cart, { expected_total: 0, shops: [] })).statusCode);
    }
    expect(codes).not.toContain(429);
    const cart = await store.newCart();
    const same: number[] = [];
    for (let i = 0; i < 11; i += 1)
      same.push((await store.checkout(cart, { expected_total: 0, shops: [] })).statusCode);
    expect(same.at(-1)).toBe(429);
  });
});

describe("final review #5: shared caches key on the shop host", () => {
  it("varies the public catalog on x-shop-host", async () => {
    const res = await h().app.inject({ url: "/store/v1/products?shop=toko-a" });
    expect(String(res.headers.vary)).toMatch(/x-shop-host/i);
  });
});

describe("final review #6: the revalidate URL cannot reach internal hosts", () => {
  const caller = { userId: "u", userName: "u", shopId: SHOP_A, permissions: new Set<string>() };
  it.each([
    "http://toko.example/r",
    "https://localhost/r",
    "https://127.0.0.1/r",
    "https://169.254.169.254/latest",
    "https://10.0.0.5/r",
    "https://192.168.1.2/r",
    "https://[::1]/r",
  ])("refuses %s in production", async (url) => {
    const service = createShopsService(h().db, createShopsRepository(), {
      allowPrivateRevalidate: false,
    });
    await expect(
      service.updateSettings(caller, { storefront_revalidate_url: url })
    ).rejects.toMatchObject({ code: 422 });
  });

  it("accepts a public https URL, and any URL outside production", async () => {
    const strict = createShopsService(h().db, createShopsRepository(), {
      allowPrivateRevalidate: false,
    });
    await strict.updateSettings(caller, { storefront_revalidate_url: "https://toko.example/r" });
    const dev = createShopsService(h().db, createShopsRepository(), {
      allowPrivateRevalidate: true,
    });
    const row = await dev.updateSettings(caller, {
      storefront_revalidate_url: "http://localhost:3000/r",
    });
    expect(row.storefront_revalidate_url).toBe("http://localhost:3000/r");
  });

  it("gives up on a storefront that does not answer", async () => {
    await h()
      .db.update(shops)
      .set({ storefrontRevalidateUrl: "https://toko.example/r" })
      .where(eq(shops.id, SHOP_A));
    let signal: AbortSignal | undefined;
    const fetch = (async (_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Response(null, { status: 200 });
    }) as typeof globalThis.fetch;
    const handlers = createHandlers({ db: h().db, notifier: createConsoleSender(() => {}), fetch });
    await handlers["product.changed"]?.({ product_ids: ["p"] }, { shopId: SHOP_A });
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});
