import { randomBytes } from "node:crypto";
import type { PaymentChannel } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { courierClient, courierEnv } from "../../../__tests__/couriers.js";
import { markTrial, seedConsent, seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { ADDRESS, storeClient } from "../../../__tests__/store.js";
import {
  ledgerEntries,
  orders,
  outbox,
  shopPaymentAccounts,
  shops,
  stockReservations,
} from "../../../db/schema/index.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { GatewayPayment, PaymentGateway, WebhookEvent } from "../../../ports/payment.js";
import { insertAccount, sealCredentials } from "../accounts.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());
const KEY = randomBytes(32).toString("base64");
const box = createSecretBox(KEY);

/** In-memory Xendit: one invoice per external_id, behaviour switchable per test. */
function fakeXendit() {
  const invoices = new Map<string, GatewayPayment & { amount: number }>();
  const state = {
    created: 0,
    finds: 0,
    down: false,
    lose: false,
    noLink: false,
    expired: [] as string[],
    returnUrls: [] as (string | undefined)[],
    channels: [] as (PaymentChannel[] | undefined)[],
    /** Runs inside createPayment: lets a test change the order while the call is in flight. */
    onCreate: null as null | ((payableId: string) => Promise<void>),
  };
  const gateway: PaymentGateway = {
    method: "xendit",
    async createPayment({ payable, amount, credentials, returnUrl, channels }) {
      state.returnUrls.push(returnUrl);
      state.channels.push(channels);
      if (state.down) throw new AppError(502, "Gagal menghubungi Xendit, coba lagi");
      expect(credentials?.secretKey).toBe("xnd_test");
      state.created += 1;
      const inv = {
        externalRef: `inv_${state.created}`,
        redirectUrl: `https://pay.test/inv_${state.created}`,
        status: "pending" as const,
        amount,
      };
      if (state.noLink) delete (inv as GatewayPayment).redirectUrl;
      invoices.set(payable.id, inv);
      await state.onCreate?.(payable.id);
      if (state.lose) throw new AppError(502, "Gagal menghubungi Xendit, coba lagi");
      return inv;
    },
    async findPayment(_c, payable) {
      state.finds += 1;
      if (state.down) throw new AppError(502, "Gagal menghubungi Xendit, coba lagi");
      return invoices.get(payable.id) ?? null;
    },
    async fetchStatus(_c, ref): Promise<WebhookEvent | null> {
      for (const [payableId, inv] of invoices)
        if (inv.externalRef === ref && inv.status !== "pending")
          return { payableId, externalRef: ref, status: inv.status, amount: inv.amount, fee: 4000 };
      return null;
    },
    async expirePayment(_c, ref) {
      state.expired.push(ref);
    },
  };
  return { gateway, invoices, state };
}

const x = fakeXendit();
const h = setupApp(
  { ...courierEnv(fake), PAYMENT_CREDENTIALS_KEY: KEY, PLATFORM_HOST_SUFFIX: ".omza.test" },
  { gateways: { xendit: x.gateway } }
);
const store = storeClient(h);

beforeEach(async () => {
  x.invoices.clear();
  Object.assign(x.state, {
    created: 0,
    finds: 0,
    down: false,
    lose: false,
    noLink: false,
    expired: [],
    returnUrls: [],
    channels: [],
    onCreate: null,
  });
  await seedShop(h().db, SHOP_A);
  await insertAccount(h().db, {
    shopId: SHOP_A,
    provider: "xendit",
    credentialsEnc: sealCredentials(box, { secretKey: "xnd_test", callbackToken: "cb" }),
  });
});

async function checkout(headers: Record<string, string> = {}) {
  const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
  const cart = await store.newCart();
  await store.add(cart, variant.id, 1);
  const res = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A], headers });
  expect(res.statusCode).toBe(201);
  return res.json().data.orders[0] as {
    id: string;
    status_token: string;
    payment: { method: string; url: string | null; instructions: string | null };
  };
}
const pay = (token: string, headers: Record<string, string> = {}) =>
  h().app.inject({ method: "POST", url: `/store/v1/orders/${token}/pay`, headers });
const mails = async () =>
  (await h().db.select().from(outbox)).filter((r) => r.topic === "notification.send");

describe("checkout with xendit", () => {
  it("returns payment.url and stores payment_ref", async () => {
    const order = await checkout();
    expect(order.payment).toMatchObject({
      method: "xendit",
      url: "https://pay.test/inv_1",
      instructions: null,
    });
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row).toMatchObject({ paymentRef: "inv_1", paymentUrl: "https://pay.test/inv_1" });
    expect(row?.paymentAccountId).toEqual(expect.any(String));
    const [mail] = await mails();
    expect(String(mail?.payload.text)).toContain("https://pay.test/inv_1");
    expect(mail?.payload.content).toMatchObject({ action: { url: "https://pay.test/inv_1" } });
  });

  it("makes one gateway call for a brand-new order: no lookup before creating", async () => {
    await checkout();
    expect(x.state.finds).toBe(0);
    expect(x.state.created).toBe(1);
  });

  it("answers 201 with url null when the gateway fails, keeps the reservation, and enqueues no email (Review Focus 3)", async () => {
    x.state.down = true;
    const order = await checkout();
    expect(order.payment.url).toBeNull();
    expect(await h().db.select().from(stockReservations)).toHaveLength(1);
    expect(await mails()).toHaveLength(0);
  });
});

describe("trial payment methods", () => {
  it("limits methods for a trial shop", async () => {
    await markTrial(h().db, SHOP_A);
    await seedConsent(h().db, SHOP_A);
    // A trial shop ships by Biteship only.
    await courierClient(h).connect();
    const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
    const cart = await store.newCart();
    await store.add(cart, variant.id, 1);
    const quoted = await h().app.inject({
      method: "POST",
      url: "/store/v1/shipping/quote",
      payload: { shop_id: SHOP_A, cart_token: cart["x-cart-token"], address: ADDRESS },
    });
    const option = quoted.json().data[0] as { option_id: string; cost: number };
    const res = await store.checkout(cart, {
      expected_total: 50000 + option.cost,
      shops: [SHOP_A],
      extra: { shipping: { [SHOP_A]: { option_id: option.option_id } } },
    });
    expect(res.statusCode).toBe(201);
    expect(x.state.channels).toEqual([["card", "ewallet", "shopeepay", "qris"]]);
  });

  it("does not limit methods for a graduated shop", async () => {
    await markTrial(h().db, SHOP_A, false);
    await checkout();
    expect(x.state.channels).toEqual([undefined]);
  });
});

describe("return to the order page", () => {
  it("sends the buyer back to the order page on the host they shop on", async () => {
    await h().db.update(shops).set({ domain: "tokoku.test" }).where(eq(shops.id, SHOP_A));
    const order = await checkout({ "x-shop-host": "TOKOKU.test:443" });
    expect(x.state.returnUrls).toEqual([`https://tokoku.test/pesanan/${order.status_token}`]);
  });

  it("falls back to the platform host when the asked host is not the shop's", async () => {
    const order = await checkout({ "x-shop-host": "evil.test" });
    expect(x.state.returnUrls).toEqual([`https://toko-a.omza.test/pesanan/${order.status_token}`]);
  });

  it("pay later sends the same order page", async () => {
    x.state.down = true;
    const order = await checkout({ "x-shop-host": "toko-a.omza.test" });
    x.state.down = false;
    await pay(order.status_token, { "x-shop-host": "toko-a.omza.test" });
    expect(x.state.returnUrls.at(-1)).toBe(
      `https://toko-a.omza.test/pesanan/${order.status_token}`
    );
  });
});

describe("pay", () => {
  it("creates the invoice later and enqueues the email exactly once", async () => {
    x.state.down = true;
    const order = await checkout();
    x.state.down = false;
    const res = await pay(order.status_token);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.payment.url).toBe("https://pay.test/inv_1");
    await pay(order.status_token);
    expect(await mails()).toHaveLength(1);
  });

  it("twice returns the same url and creates once", async () => {
    const order = await checkout();
    const again = await pay(order.status_token);
    expect(again.json().data.payment.url).toBe(order.payment.url);
    expect(x.state.created).toBe(1);
  });

  it("reuses an invoice found by external_id instead of creating one (Review Focus 2)", async () => {
    x.state.lose = true;
    const order = await checkout();
    expect(order.payment.url).toBeNull();
    x.state.lose = false;
    const res = await pay(order.status_token);
    expect(res.json().data.payment.url).toBe("https://pay.test/inv_1");
    expect(x.state.created).toBe(1);
  });

  it("confirms the order when the found invoice is already paid", async () => {
    x.state.lose = true;
    const order = await checkout();
    const inv = x.invoices.get(order.id);
    if (inv) inv.status = "paid";
    const res = await pay(order.status_token);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("paid");
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row).toMatchObject({ status: "paid", paymentRef: "inv_1" });
    const ledger = await h().db.select().from(ledgerEntries);
    expect(ledger.map((e) => e.type).sort()).toEqual(["gateway_fee", "sale"]);
  });

  it("answers 409 for an expired invoice and for a paid order", async () => {
    x.state.lose = true;
    const order = await checkout();
    const inv = x.invoices.get(order.id);
    if (inv) inv.status = "expired";
    const expired = await pay(order.status_token);
    expect(expired.statusCode).toBe(409);
    expect(expired.json().message).toBe("Batas waktu pembayaran sudah lewat");
    await h().db.update(orders).set({ status: "paid" }).where(eq(orders.id, order.id));
    const paid = await pay(order.status_token);
    expect(paid.statusCode).toBe(409);
    expect(paid.json().message).toBe("Pesanan ini sudah tidak menunggu pembayaran");
  });

  it("answers 503 when the order's account keys cannot be opened", async () => {
    x.state.down = true;
    const order = await checkout();
    x.state.down = false;
    await h().db.update(shopPaymentAccounts).set({ credentialsEnc: "v1:AAAA:AAAA:AAAA" });
    const res = await pay(order.status_token);
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe("Pembayaran online belum tersedia");
  });

  it("expires its own invoice when a concurrent pay stored another link first", async () => {
    x.state.down = true;
    const order = await checkout();
    x.state.down = false;
    x.state.onCreate = async (id) => {
      await h()
        .db.update(orders)
        .set({ paymentRef: "inv_other", paymentUrl: "https://pay.test/inv_other" })
        .where(eq(orders.id, id));
    };
    const res = await pay(order.status_token);
    expect(res.json().data.payment.url).toBe("https://pay.test/inv_other");
    expect(x.state.expired).toEqual(["inv_1"]);
  });

  it("expires its own invoice when the order was cancelled while it was created", async () => {
    x.state.down = true;
    const order = await checkout();
    x.state.down = false;
    x.state.onCreate = async (id) => {
      await h().db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, id));
    };
    await pay(order.status_token);
    expect(x.state.expired).toEqual(["inv_1"]);
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.paymentUrl).toBeNull();
  });

  it("answers 502 when the gateway returns a payment without a link", async () => {
    x.state.down = true;
    const order = await checkout();
    Object.assign(x.state, { down: false, noLink: true });
    const res = await pay(order.status_token);
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe("Link pembayaran belum tersedia, coba lagi");
  });

  it("with an unknown token answers 404", async () => {
    expect((await pay("nope")).statusCode).toBe(404);
  });
});
