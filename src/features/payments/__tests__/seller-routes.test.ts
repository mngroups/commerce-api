import { randomBytes } from "node:crypto";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { markSandbox, markTrial, seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { createMidtrans } from "../../../adapters/payment/midtrans.js";
import { createXendit } from "../../../adapters/payment/xendit.js";
import { orders, shopPaymentAccounts } from "../../../db/schema/index.js";
import { purgeDisconnectedKeys, sweepExpired } from "../../../jobs/sweep.js";
import type { PaymentGateway, WebhookEvent } from "../../../ports/payment.js";

const KEY = randomBytes(32).toString("base64");
const SETTINGS = ["shop.settings:manage"];
const MANAGE = ["shop.order:manage", "shop.order:view"];

const state = {
  paid: new Map<string, WebhookEvent>(),
  found: new Map<string, string>(),
  expired: [] as string[],
  expireFails: false,
  tested: [] as string[],
};
const fake: PaymentGateway = {
  method: "xendit",
  async createPayment(input) {
    return {
      externalRef: `inv_${input.payable.id}`,
      redirectUrl: `https://pay.test/${input.payable.id}`,
      status: "pending",
    };
  },
  async findPayment(_c, payable) {
    const ref = state.found.get(payable.id);
    return ref ? { externalRef: ref, status: "paid" } : null;
  },
  async fetchStatus(credentials, ref) {
    state.tested.push(credentials.secretKey);
    return state.paid.get(ref) ?? null;
  },
  async expirePayment(credentials, ref) {
    if (state.expireFails) throw new AppError(502, "Gagal menghubungi Xendit, coba lagi");
    state.expired.push(`${credentials.secretKey}:${ref}`);
  },
  async testCredentials(credentials) {
    state.tested.push(credentials.secretKey);
    if (credentials.secretKey === "xnd_bad")
      throw new AppError(422, "Kunci API Xendit tidak valid");
  },
};

const h = setupApp(
  { PAYMENT_CREDENTIALS_KEY: KEY, PUBLIC_API_URL: "https://api.toko.test" },
  { gateways: { xendit: fake } }
);
const store = storeClient(h);

beforeEach(async () => {
  state.paid.clear();
  state.found.clear();
  state.expired = [];
  state.expireFails = false;
  state.tested = [];
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

const connect = async (secret = "xnd_one", perms = SETTINGS) =>
  h().app.inject({
    method: "PUT",
    url: "/v1/shop/payment-account",
    headers: await h().as(perms),
    payload: { provider: "xendit", secret_key: secret, callback_token: "cb-secret-token" },
  });

async function placeOrder() {
  const { variant } = await seedProduct(h().db, SHOP_A, {
    onHand: 5,
    price: 50000,
    sku: randomBytes(3).toString("hex"),
    slug: randomBytes(3).toString("hex"),
  });
  const cart = await store.newCart();
  await store.add(cart, variant.id, 1);
  const res = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A] });
  return res.json().data.orders[0] as { id: string; payment: { method: string } };
}

describe("seller payment account", () => {
  it("PUT tests the keys, stores them sealed, and never returns them", async () => {
    const res = await connect();
    expect(res.statusCode).toBe(200);
    const body = JSON.stringify(res.json());
    expect(body).not.toContain("xnd_one");
    expect(body).not.toContain("cb-secret-token");
    const data = res.json().data;
    expect(data).toMatchObject({ provider: "xendit", status: "active", last_webhook_at: null });
    const [row] = await h().db.select().from(shopPaymentAccounts);
    expect(row?.credentialsEnc.startsWith("v1:")).toBe(true);
    expect(data.webhook_url).toBe(
      `https://api.toko.test/store/v1/payments/webhook/xendit/${row?.id}`
    );
    expect(state.tested).toEqual(["xnd_one"]);
    const get = await h().app.inject({
      url: "/v1/shop/payment-account",
      headers: await h().as(SETTINGS),
    });
    expect(get.json().data).toEqual(data);
  });

  it("PUT answers 422 when Xendit rejects the key", async () => {
    const res = await connect("xnd_bad");
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Kunci API Xendit tidak valid");
    expect(await h().db.select().from(shopPaymentAccounts)).toHaveLength(0);
  });

  it("PUT twice disconnects the old account and keeps one active", async () => {
    await connect("xnd_one");
    await connect("xnd_two");
    const rows = await h().db.select().from(shopPaymentAccounts);
    expect(rows.map((r) => r.status).sort()).toEqual(["active", "disconnected"]);
  });

  it("DELETE disconnects, and the next checkout uses manual transfer", async () => {
    await connect();
    expect((await placeOrder()).payment.method).toBe("xendit");
    const del = await h().app.inject({
      method: "DELETE",
      url: "/v1/shop/payment-account",
      headers: await h().as(SETTINGS),
    });
    expect(del.statusCode).toBe(200);
    expect(del.json().data).toBeNull();
    expect((await placeOrder()).payment.method).toBe("manual_transfer");
    const get = await h().app.inject({
      url: "/v1/shop/payment-account",
      headers: await h().as(SETTINGS),
    });
    expect(get.json().data).toBeNull();
  });

  it("a staff member without shop.settings:manage gets 403", async () => {
    expect((await connect("xnd_one", ["shop.order:view"])).statusCode).toBe(403);
  });

  it("another shop's account is invisible", async () => {
    await connect();
    const get = await h().app.inject({
      url: "/v1/shop/payment-account",
      headers: await h().as(SETTINGS, { orgId: SHOP_B }),
    });
    expect(get.json().data).toBeNull();
  });
});

describe("seller payment account without PAYMENT_CREDENTIALS_KEY", () => {
  const h2 = setupApp({}, { gateways: { xendit: fake } });
  it("answers 503", async () => {
    await seedShop(h2().db, SHOP_A);
    const headers = await h2().as(SETTINGS);
    for (const method of ["GET", "PUT", "DELETE"] as const) {
      const res = await h2().app.inject({
        method,
        url: "/v1/shop/payment-account",
        headers,
        payload:
          method === "PUT"
            ? { provider: "xendit", secret_key: "x", callback_token: "y" }
            : undefined,
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().message).toBe("Pembayaran online belum tersedia");
    }
  });
});

describe("a shop still in masa awal", () => {
  const REFUSED =
    "Toko baru perlu gateway yang bisa mengembalikan dana otomatis. Pakai Midtrans dulu.";
  /** Every key check that left the API. */
  const calls: string[] = [];
  const fetchStub = (async (input: string | URL) => {
    const { pathname } = new URL(String(input));
    calls.push(pathname);
    return pathname === "/balance"
      ? Response.json({ balance: 0 })
      : Response.json({ status_code: "404", status_message: "Transaction doesn't exist." });
  }) as typeof fetch;
  // The real adapters: Xendit cannot refund yet, Midtrans can.
  const real = setupApp(
    { PAYMENT_CREDENTIALS_KEY: KEY, PUBLIC_API_URL: "https://api.toko.test" },
    {
      gateways: {
        xendit: createXendit({ fetch: fetchStub, baseUrl: "https://xnd.test" }),
        midtrans: createMidtrans({ fetch: fetchStub, baseUrl: "https://mt.test" }),
      },
    }
  );
  beforeEach(async () => {
    calls.length = 0;
    await seedShop(real().db, SHOP_A);
  });

  const put = async (payload: object) =>
    real().app.inject({
      method: "PUT",
      url: "/v1/shop/payment-account",
      headers: await real().as(SETTINGS),
      payload,
    });
  const xendit = (secret = "xnd_production_one") =>
    put({ provider: "xendit", secret_key: secret, callback_token: "cb-secret-token" });
  const midtrans = (prefix = "") =>
    put({
      provider: "midtrans",
      server_key: `${prefix}Mid-server-SHOP`,
      signature_key: "sig-secret-shop",
      client_key: `${prefix}Mid-client-SHOP`,
    });
  const accounts = () => real().db.select().from(shopPaymentAccounts);

  it("is refused a gateway that cannot refund, before the key is tried", async () => {
    await markTrial(real().db);
    const res = await xendit();
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe(REFUSED);
    expect(calls).toEqual([]);
    expect(await accounts()).toHaveLength(0);
  });

  it("keeps the earlier account active when a new one is refused", async () => {
    await midtrans();
    const before = await accounts();
    await markTrial(real().db);
    calls.length = 0;
    expect((await xendit()).statusCode).toBe(422);
    expect(calls).toEqual([]);
    expect(await accounts()).toEqual(before);
  });

  it("connects a gateway that can refund", async () => {
    await markTrial(real().db);
    const res = await midtrans();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ provider: "midtrans", status: "active" });
  });

  it("is over once the shop graduates", async () => {
    const res = await xendit();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ provider: "xendit", status: "active" });
  });

  it("does not apply to a sandbox shop", async () => {
    await markTrial(real().db);
    await markSandbox(real().db);
    expect((await xendit("xnd_development_one")).statusCode).toBe(200);
    expect((await midtrans("SB-")).statusCode).toBe(200);
  });
});

describe("an account connected before masa awal", () => {
  it("keeps working: shown, and its orders are still confirmed", async () => {
    await connect("xnd_one");
    const order = await placeOrder();
    await markTrial(h().db);
    const get = await h().app.inject({
      url: "/v1/shop/payment-account",
      headers: await h().as(SETTINGS),
    });
    expect(get.json().data).toMatchObject({ provider: "xendit", status: "active" });
    state.paid.set(`inv_${order.id}`, {
      payableId: order.id,
      externalRef: `inv_${order.id}`,
      status: "paid",
      amount: 50000,
    });
    const res = await h().app.inject({
      method: "POST",
      url: `/v1/orders/${order.id}/payment/check`,
      headers: await h().as(MANAGE),
    });
    expect(res.json().data.status).toBe("paid");
  });
});

describe("payment check", () => {
  const check = async (id: string) =>
    h().app.inject({
      method: "POST",
      url: `/v1/orders/${id}/payment/check`,
      headers: await h().as(MANAGE),
    });

  it("confirms a paid xendit order using the order's account after the keys were replaced", async () => {
    await connect("xnd_one");
    const order = await placeOrder();
    await connect("xnd_two");
    state.tested = [];
    state.paid.set(`inv_${order.id}`, {
      payableId: order.id,
      externalRef: `inv_${order.id}`,
      status: "paid",
      amount: 50000,
      fee: 3000,
    });
    const res = await check(order.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("paid");
    expect(state.tested).toEqual(["xnd_one"]);
  });

  it("stores the channel when Periksa pembayaran confirms the order", async () => {
    await connect();
    const order = await placeOrder();
    state.paid.set(`inv_${order.id}`, {
      payableId: order.id,
      externalRef: `inv_${order.id}`,
      status: "paid",
      amount: 50000,
      channel: "qris",
    });
    expect((await check(order.id)).statusCode).toBe(200);
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.paymentChannel).toBe("qris");
    const detail = await h().app.inject({
      url: `/v1/orders/${order.id}`,
      headers: await h().as(MANAGE),
    });
    expect(detail.json().data.payment.channel).toBe("qris");
  });

  it("leaves a pending order unchanged", async () => {
    await connect();
    const order = await placeOrder();
    const res = await check(order.id);
    expect(res.json().data.status).toBe("pending_payment");
  });

  it("stores the payment ref it found for an order that had none", async () => {
    await connect();
    const order = await placeOrder();
    await h().db.update(orders).set({ paymentRef: null }).where(eq(orders.id, order.id));
    state.found.set(order.id, "inv_found");
    state.paid.set("inv_found", {
      payableId: order.id,
      externalRef: "inv_found",
      status: "paid",
      amount: 50000,
    });
    expect((await check(order.id)).json().data.status).toBe("paid");
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.paymentRef).toBe("inv_found");
  });

  it("refuses a manual confirm of a gateway order", async () => {
    await connect();
    const order = await placeOrder();
    const res = await h().app.inject({
      method: "POST",
      url: `/v1/orders/${order.id}/confirm-payment`,
      headers: await h().as(MANAGE),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Pesanan ini dibayar online: gunakan Periksa pembayaran");
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.status).toBe("pending_payment");
  });

  it("answers 422 for a manual order", async () => {
    const order = await placeOrder();
    const res = await check(order.id);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Pesanan ini dibayar lewat transfer manual");
  });
});

describe("cancel", () => {
  const cancel = async (id: string) =>
    h().app.inject({
      method: "POST",
      url: `/v1/orders/${id}/cancel`,
      headers: await h().as(MANAGE),
      payload: { reason: "Stok habis" },
    });

  it("of a pending xendit order expires the invoice, and a gateway failure still cancels", async () => {
    await connect();
    const first = await placeOrder();
    expect((await cancel(first.id)).statusCode).toBe(200);
    expect(state.expired).toEqual([`xnd_one:inv_${first.id}`]);
    state.expireFails = true;
    const second = await placeOrder();
    const res = await cancel(second.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("cancelled");
  });
});

describe("key purge", () => {
  it("purges keys of a disconnected account once it has no pending orders, keeps them while one does", async () => {
    await connect("xnd_one");
    const order = await placeOrder();
    await connect("xnd_two");
    await purgeDisconnectedKeys(h().db);
    const keep = await h().db.select().from(shopPaymentAccounts);
    expect(keep.every((r) => r.credentialsEnc.startsWith("v1:"))).toBe(true);

    await h()
      .db.update(orders)
      .set({ paymentExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(orders.id, order.id));
    await sweepExpired(h().db, new Date());
    // An expired order may still be paid late for 7 days: its webhook must still verify.
    expect(await purgeDisconnectedKeys(h().db)).toBe(0);
    const eightDays = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect(await purgeDisconnectedKeys(h().db, eightDays)).toBe(1);
    const rows = await h().db.select().from(shopPaymentAccounts);
    expect(rows.find((r) => r.status === "disconnected")?.credentialsEnc).toBe("");
    expect(rows.find((r) => r.status === "active")?.credentialsEnc.startsWith("v1:")).toBe(true);
  });

  it("keeps the keys while a cancelled order's invoice may still be paid", async () => {
    await connect("xnd_one");
    const order = await placeOrder();
    await h().db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, order.id));
    await connect("xnd_two");
    expect(await purgeDisconnectedKeys(h().db)).toBe(0);
  });
});
