import { and, eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { courierClient, courierEnv, TEST_KEY } from "../../../__tests__/couriers.js";
import { markSandbox, seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { ADDRESS, storeClient } from "../../../__tests__/store.js";
import { orders, shippingQuotes, shops, variants } from "../../../db/schema/index.js";
import { deleteExpiredQuotes } from "../quotes.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());

type Quote = { option_id: string; courier: string; service: string; cost: number; cod: boolean };
const UUID = /^[0-9a-f-]{36}$/;

function setup(env: Record<string, string> = {}) {
  const h = setupApp({ ...courierEnv(fake), ...env });
  const store = storeClient(h);
  const couriers = courierClient(h);
  const ctx = { h, store, couriers, variant: "" };
  beforeEach(async () => {
    fake.reset();
    await seedShop(h().db, SHOP_A);
    await seedShop(h().db, SHOP_B);
    await flat(12000);
    ctx.variant = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
  });
  const flat = (cost: number, id = SHOP_A) =>
    h().db.update(shops).set({ flatShippingCost: cost }).where(eq(shops.id, id));
  const cartWith = async (qty = 1) => {
    const cart = await store.newCart();
    await store.add(cart, ctx.variant, qty);
    return cart;
  };
  const ask = (cart: Record<string, string>, address: object = {}, shop = SHOP_A) =>
    h().app.inject({
      method: "POST",
      url: "/store/v1/shipping/quote",
      payload: {
        shop_id: shop,
        cart_token: cart["x-cart-token"],
        address: { ...ADDRESS, ...address },
      },
    });
  const quotes = async (cart: Record<string, string>, address?: object) =>
    (await ask(cart, address)).json().data as Quote[];
  const order = (cart: Record<string, string>, option_id: string, total: number, extra = {}) =>
    store.checkout(cart, {
      shops: [SHOP_A],
      expected_total: total,
      extra: { shipping: { [SHOP_A]: { option_id } }, ...extra },
    });
  /** Prices asked for buyers: connecting a live key asks once for central Jakarta. */
  const priceCalls = () =>
    fake.requests.filter(
      (r) =>
        r.path === "/v1/rates/couriers" &&
        (r.body as { destination_postal_code: number }).destination_postal_code !== 10110
    ).length;
  return { ...ctx, ctx, flat, cartWith, ask, quotes, order, priceCalls };
}

describe("courier prices at checkout", () => {
  const s = setup();

  it("offers each service at its own price, cheapest first", async () => {
    await s.couriers.connect();
    const found = await s.quotes(await s.cartWith(2));
    expect(found).toEqual([
      expect.objectContaining({ courier: "SiCepat", cost: 15000, etd_days: "2-3", cod: false }),
      {
        option_id: expect.stringMatching(UUID),
        courier: "JNE",
        service: "Reguler",
        cost: 18500,
        etd_days: "1-2",
        cod: false,
      },
    ]);
    expect(fake.requests.at(-1)?.body).toMatchObject({
      origin_postal_code: 90231,
      destination_postal_code: 12810,
      items: [{ name: "Kaos", value: 50000, quantity: 2, weight: 200 }],
    });
  });

  it("orders at the price that was shown, without asking Biteship again", async () => {
    await s.couriers.connect();
    const cart = await s.cartWith();
    const jne = (await s.quotes(cart)).find((q) => q.courier === "JNE")!;
    fake.setRates([{ shipping_fee: 90000 }]);
    const res = await s.order(cart, jne.option_id, 68500);
    expect(res.statusCode).toBe(201);
    expect(s.priceCalls()).toBe(1);
    const [row] = await s.h().db.select().from(orders);
    expect(row).toMatchObject({
      courier: "JNE",
      service: "Reguler",
      courierCode: "jne",
      serviceCode: "reg",
      shippingCost: 18500,
      total: 68500,
    });
  });

  it("reuses saved prices, and asks again when anything behind them changes", async () => {
    await s.couriers.connect();
    const cart = await s.cartWith();
    const first = await s.quotes(cart);
    expect(await s.quotes(cart, { recipient: "Orang lain", line1: "Jl. Lain 9" })).toEqual(first);
    expect(s.priceCalls()).toBe(1);
    await s.quotes(cart, { postal_code: "40132" });
    expect(s.priceCalls()).toBe(2);
    await s.store.add(cart, s.ctx.variant, 1);
    await s.quotes(cart);
    expect(s.priceCalls()).toBe(3);
    await s
      .h()
      .db.update(shippingQuotes)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    await s.quotes(cart);
    expect(s.priceCalls()).toBe(4);
  });

  it("holds a price for 60 minutes", async () => {
    await s.couriers.connect();
    const before = Date.now();
    await s.quotes(await s.cartWith());
    const [row] = await s.h().db.select().from(shippingQuotes);
    const minutes = (row!.expiresAt.getTime() - before) / 60_000;
    expect(minutes).toBeGreaterThanOrEqual(60);
    expect(minutes).toBeLessThan(61);
  });

  describe("refuses a quote that no longer fits, and holds no stock", () => {
    const refused = async (
      cart: Record<string, string>,
      option: string,
      total: number,
      extra = {}
    ) => {
      const res = await s.order(cart, option, total, extra);
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toBe("Harga berubah");
      expect(await s.h().db.select().from(orders)).toEqual([]);
      const [v] = await s.h().db.select().from(variants).where(eq(variants.id, s.ctx.variant));
      expect(v?.reserved).toBe(0);
    };
    const quoted = async () => {
      await s.couriers.connect();
      const cart = await s.cartWith();
      const jne = (await s.quotes(cart)).find((q) => q.courier === "JNE")!;
      return { cart, option: jne.option_id };
    };

    it("expired", async () => {
      const { cart, option } = await quoted();
      await s
        .h()
        .db.update(shippingQuotes)
        .set({ expiresAt: new Date(Date.now() - 1) });
      await refused(cart, option, 68500);
    });
    it("a changed cart", async () => {
      const { cart, option } = await quoted();
      await s.store.add(cart, s.ctx.variant, 1);
      await refused(cart, option, 118500);
    });
    it("a changed postal code", async () => {
      const { cart, option } = await quoted();
      await refused(cart, option, 68500, { address: { ...ADDRESS, postal_code: "40132" } });
    });
    it("another shop's quote", async () => {
      const { cart, option } = await quoted();
      await s.h().db.update(shippingQuotes).set({ shopId: SHOP_B });
      await refused(cart, option, 68500);
    });
    it("another buyer's quote", async () => {
      const { option } = await quoted();
      await refused(await s.cartWith(), option, 68500);
    });
    it("the flat rate, once Biteship is connected", async () => {
      const { cart } = await quoted();
      await refused(cart, "flat", 62000);
    });
    it("a courier, once Biteship was disconnected", async () => {
      const { cart, option } = await quoted();
      await s.couriers.call("DELETE", "");
      await refused(cart, option, 68500);
    });
  });

  it("tells the seller why buyers get no courier prices, until one works again", async () => {
    await s.couriers.connect();
    const problem = async () => (await s.couriers.get()).json().data.account.problem;
    const cart = await s.cartWith();
    fake.failNext("timeout");
    await s.quotes(cart, { postal_code: "40131" });
    expect(await problem()).toBeNull();
    fake.failNext("refused");
    await s.quotes(cart, { postal_code: "40132" });
    expect((await problem()).message).toContain("kode 40001234");
    await s.quotes(cart, { postal_code: "40133" });
    expect(await problem()).toBeNull();
  });

  it.each(["timeout", "server", "balance", "limit", "unavailable"] as const)(
    "keeps selling at the flat rate when Biteship answers %s",
    async (how) => {
      await s.couriers.connect();
      fake.failNext(how);
      const cart = await s.cartWith();
      const [option, ...rest] = await s.quotes(cart);
      expect(rest).toEqual([]);
      expect(option).toMatchObject({ courier: "Kurir pilihan toko", cost: 12000, cod: false });
      expect((await s.order(cart, option!.option_id, 62000)).statusCode).toBe(201);
      const [row] = await s.h().db.select().from(orders);
      expect(row).toMatchObject({ shippingCost: 12000, courierCode: null, serviceCode: null });
    }
  );

  it("goes back to couriers as soon as Biteship answers again", async () => {
    await s.couriers.connect();
    fake.failNext("server");
    const cart = await s.cartWith();
    expect(await s.quotes(cart)).toHaveLength(1);
    expect((await s.quotes(cart)).map((q) => q.courier)).toEqual(["SiCepat", "JNE"]);
  });

  it("never turns a failure into free shipping", async () => {
    await s.couriers.connect();
    await s.flat(0);
    fake.failNext("server");
    const res = await s.ask(await s.cartWith());
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe("Ongkir belum bisa dihitung, coba lagi sebentar");
  });

  it("leaves a shop without Biteship as it was, free shipping included", async () => {
    await s.flat(0);
    const cart = await s.cartWith();
    expect(await s.quotes(cart)).toEqual([
      {
        option_id: "flat",
        courier: "Kurir Toko",
        service: "Reguler",
        cost: 0,
        etd_days: "2-4",
        cod: false,
      },
    ]);
    expect((await s.order(cart, "flat", 50000)).statusCode).toBe(201);
    expect(fake.requests).toEqual([]);
    expect(await s.h().db.select().from(shippingQuotes)).toEqual([]);
  });

  it("keeps buyers on the flat rate while the shop only has a test key", async () => {
    await markSandbox(s.h().db);
    await s.couriers.connect({ api_key: TEST_KEY });
    await markSandbox(s.h().db, SHOP_A, false);
    expect((await s.quotes(await s.cartWith()))[0]?.option_id).toBe("flat");
  });

  it("serves a sandbox shop from its test key, never from a live one", async () => {
    await s.couriers.connect();
    await markSandbox(s.h().db);
    expect((await s.quotes(await s.cartWith()))[0]?.option_id).toBe("flat");
    await s.couriers.connect({ api_key: TEST_KEY });
    expect((await s.quotes(await s.cartWith())).map((q) => q.courier)).toEqual(["SiCepat", "JNE"]);
  });

  it("keeps the demo shop on the flat rate", async () => {
    await s.couriers.connect();
    await s.h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    expect((await s.quotes(await s.cartWith()))[0]?.option_id).toBe("flat");
  });

  it("asks Biteship with no transaction open", async () => {
    await s.couriers.connect();
    // PGlite has one connection: this query would wait forever behind an open transaction.
    let answered = false;
    fake.whileAnswering(async () => {
      await s.h().db.select().from(shops);
      answered = true;
    });
    expect(await s.quotes(await s.cartWith())).toHaveLength(2);
    expect(answered).toBe(true);
  });

  it("allows 20 price checks a minute per cart: each one costs the shop money", async () => {
    const cart = await s.cartWith();
    for (let i = 0; i < 20; i++) expect((await s.ask(cart)).statusCode).toBe(200);
    expect((await s.ask(cart)).statusCode).toBe(429);
    expect((await s.ask(await s.cartWith())).statusCode).toBe(200);
  });

  it("deletes expired quotes and keeps the rest", async () => {
    await s.couriers.connect();
    await s.quotes(await s.cartWith());
    const [row] = await s.h().db.select().from(shippingQuotes);
    await s
      .h()
      .db.update(shippingQuotes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(and(eq(shippingQuotes.id, row!.id)));
    expect(await deleteExpiredQuotes(s.h().db, new Date())).toBe(1);
    expect(await s.h().db.select().from(shippingQuotes)).toHaveLength(1);
  });
});

describe("with SHIPPING_SANDBOX_CHECKOUT", () => {
  const s = setup({ SHIPPING_SANDBOX_CHECKOUT: "true" });
  it("lets a test key serve the checkout", async () => {
    await s.couriers.connect({ api_key: TEST_KEY });
    expect((await s.quotes(await s.cartWith())).map((q) => q.courier)).toEqual(["SiCepat", "JNE"]);
  });

  it("offers no COD in a sandbox shop: no courier really collects", async () => {
    await s.couriers.connect({ api_key: TEST_KEY });
    await s.couriers.call("PATCH", "", { cod: { enabled: true, limit: 1_000_000 } });
    expect((await s.quotes(await s.cartWith())).some((q) => q.cod)).toBe(true);
    await markSandbox(s.h().db);
    expect((await s.quotes(await s.cartWith())).some((q) => q.cod)).toBe(false);
  });
});
