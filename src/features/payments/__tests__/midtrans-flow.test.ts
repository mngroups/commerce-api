import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { markSandbox, seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { storeClient } from "../../../__tests__/store.js";
import { createMidtrans } from "../../../adapters/payment/midtrans.js";
import { orders, paymentEvents, shopPaymentAccounts } from "../../../db/schema/index.js";
import { MESSAGES_KEY_MODE } from "../key-mode.js";

const KEY = randomBytes(32).toString("base64");
const SERVER_KEY = "Mid-server-SHOP";
const SANDBOX_KEY = "SB-Mid-server-SHOP";
const SIGNATURE_KEY = "sig-secret-shop";
const SETTINGS = ["shop.settings:manage"];

/** A fake Midtrans: key check by server key, Snap create records its body. */
const snaps: { order_id: string; gross_amount: number }[] = [];
const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = new URL(String(input));
  const auth = String((init.headers as Record<string, string>).authorization);
  const key = Buffer.from(auth.replace("Basic ", ""), "base64").toString().replace(/:$/, "");
  if (key !== SERVER_KEY && key !== SANDBOX_KEY)
    return Response.json({ status_code: "401", status_message: "unauthorized" }, { status: 401 });
  if (url.pathname === "/snap/v1/transactions") {
    const body = JSON.parse(String(init.body));
    snaps.push(body.transaction_details);
    return Response.json(
      {
        token: `tok-${body.transaction_details.order_id}`,
        redirect_url: `https://snap.test/snap/v4/redirection/tok-${body.transaction_details.order_id}`,
      },
      { status: 201 }
    );
  }
  return Response.json({ status_code: "404", status_message: "Transaction doesn't exist." });
}) as typeof fetch;

const h = setupApp(
  { PAYMENT_CREDENTIALS_KEY: KEY, PUBLIC_API_URL: "https://api.toko.test" },
  { gateways: { midtrans: createMidtrans({ fetch: fakeFetch, baseUrl: "https://mt.test" }) } }
);
const store = storeClient(h);

beforeEach(async () => {
  snaps.length = 0;
  await seedShop(h().db, SHOP_A);
});

const connect = async (serverKey = SERVER_KEY, extra: Record<string, string> = {}) =>
  h().app.inject({
    method: "PUT",
    url: "/v1/shop/payment-account",
    headers: await h().as(SETTINGS),
    payload: {
      provider: "midtrans",
      server_key: serverKey,
      signature_key: SIGNATURE_KEY,
      client_key: serverKey.startsWith("SB-") ? "SB-Mid-client-SHOP" : "Mid-client-SHOP",
      ...extra,
    },
  });

async function placeOrder(extra: Record<string, unknown> = {}) {
  const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
  const cart = await store.newCart();
  await store.add(cart, variant.id, 1);
  const res = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A], extra });
  return res.json().data.orders[0] as { id: string; payment: { method: string } };
}

const notification = (orderId: string, over: Record<string, string> = {}, key = SIGNATURE_KEY) => {
  const n = {
    order_id: orderId,
    status_code: "200",
    gross_amount: "50000.00",
    transaction_status: "settlement",
    ...over,
  };
  return {
    ...n,
    signature_key: createHash("sha512")
      .update(`${n.order_id}${n.status_code}${n.gross_amount}${key}`)
      .digest("hex"),
  };
};

describe("Midtrans as a shop's gateway", () => {
  it("connects with a server key only, and refuses a wrong key", async () => {
    const res = await connect();
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toBe("Midtrans terhubung");
    expect(JSON.stringify(res.json())).not.toContain(SERVER_KEY);
    expect(JSON.stringify(res.json())).not.toContain(SIGNATURE_KEY);
    const [row] = await h().db.select().from(shopPaymentAccounts);
    expect(res.json().data).toMatchObject({
      provider: "midtrans",
      webhook_url: `https://api.toko.test/store/v1/payments/webhook/midtrans/${row?.id}`,
    });

    const bad = await connect("Mid-server-WRONG");
    expect(bad.statusCode).toBe(422);
    expect(bad.json().message).toBe("Server key Midtrans tidak valid");

    const off = await h().app.inject({
      method: "DELETE",
      url: "/v1/shop/payment-account",
      headers: await h().as(SETTINGS),
    });
    expect(off.json().message).toBe("Pembayaran online diputuskan");
  });

  it("refuses a Midtrans connect without the Signature Secret Key", async () => {
    const res = await h().app.inject({
      method: "PUT",
      url: "/v1/shop/payment-account",
      headers: await h().as(SETTINGS),
      payload: { provider: "midtrans", server_key: SERVER_KEY },
    });
    expect(res.statusCode).toBe(422);
  });

  it("refuses a Midtrans connect without the server key", async () => {
    const res = await h().app.inject({
      method: "PUT",
      url: "/v1/shop/payment-account",
      headers: await h().as(SETTINGS),
      payload: { provider: "midtrans", secret_key: SERVER_KEY, callback_token: "x" },
    });
    expect(res.statusCode).toBe(422);
  });

  it("takes payment through Snap and confirms the order from a signed notification", async () => {
    const account = (await connect()).json().data.webhook_url as string;
    const order = await placeOrder();
    expect(order.payment.method).toBe("midtrans");
    const [snap] = snaps;
    expect(snap?.order_id.startsWith(`${order.id}-`)).toBe(true);
    expect(snap?.gross_amount).toBe(50000);
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.paymentUrl).toBe(`https://snap.test/snap/v4/redirection/tok-${snap?.order_id}`);

    const path = new URL(account).pathname;
    const forged = await h().app.inject({
      method: "POST",
      url: path,
      payload: notification(String(snap?.order_id), {}, "sig-secret-OTHER"),
    });
    expect(forged.statusCode).toBe(401);
    // Since 2026-10-28 Midtrans no longer signs with the server key.
    const serverSigned = await h().app.inject({
      method: "POST",
      url: path,
      payload: notification(String(snap?.order_id), {}, SERVER_KEY),
    });
    expect(serverSigned.statusCode).toBe(401);

    const ok = await h().app.inject({
      method: "POST",
      url: path,
      payload: notification(String(snap?.order_id)),
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({ duplicate: false, ignored: false, refused: false });
    const [after] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(after?.status).toBe("paid");
    const [event] = await h().db.select().from(paymentEvents);
    expect(event).toMatchObject({ provider: "midtrans", externalRef: snap?.order_id });
  });

  it("stores the channel from the paid webhook", async () => {
    const account = (await connect()).json().data.webhook_url as string;
    const order = await placeOrder();
    const [snap] = snaps;
    const res = await h().app.inject({
      method: "POST",
      url: new URL(account).pathname,
      payload: notification(String(snap?.order_id), { payment_type: "gopay" }),
    });
    expect(res.statusCode).toBe(200);
    const [after] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(after?.paymentChannel).toBe("gopay");
  });

  it("takes a sandbox key only in mode uji, where it serves checkout", async () => {
    const live = await connect(SANDBOX_KEY);
    expect(live.statusCode).toBe(422);
    expect(live.json().message).toBe(MESSAGES_KEY_MODE.liveShop);

    await markSandbox(h().db);
    const sandbox = await connect(SERVER_KEY);
    expect(sandbox.statusCode).toBe(422);
    expect(sandbox.json().message).toBe(MESSAGES_KEY_MODE.sandboxShop);
    expect((await connect(SANDBOX_KEY)).statusCode).toBe(200);
    expect((await placeOrder()).payment.method).toBe("midtrans");
  });

  it("keeps no ad click on a sandbox shop's order", async () => {
    await markSandbox(h().db);
    expect((await connect(SANDBOX_KEY)).statusCode).toBe(200);
    const order = await placeOrder({
      ad_click: {
        utm_campaign: "promo",
        ad_id: "120385",
        clicked_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      },
    });
    const [row] = await h().db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.adClick).toBeNull();
  });

  it("takes no order in mode uji without a sandbox gateway: no real money", async () => {
    await connect();
    await markSandbox(h().db);
    const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
    const cart = await store.newCart();
    await store.add(cart, variant.id, 1);
    const res = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A] });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe(MESSAGES_KEY_MODE.noSandboxPayment);
  });

  const pay = async (orderId: string) => {
    const [row] = await h().db.select().from(orders).where(eq(orders.id, orderId));
    return row;
  };

  it("hands the storefront a Snap popup when the shop has a Client Key", async () => {
    const res = await connect(SERVER_KEY, { client_key: "Mid-client-SHOP" });
    expect(res.json().data.client_key).toBe("Mid-client-SHOP");
    const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
    const cart = await store.newCart();
    await store.add(cart, variant.id, 1);
    const placed = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A] });
    const { status_token, id } = placed.json().data.orders[0];
    const paid = await h().app.inject({
      method: "POST",
      url: `/store/v1/orders/${status_token}/pay`,
    });
    const [snap] = snaps;
    expect(paid.json().data.payment.popup).toEqual({
      provider: "midtrans",
      token: `tok-${snap?.order_id}`,
      client_key: "Mid-client-SHOP",
      sandbox: false,
    });
    expect(paid.json().data.payment.url).toBe((await pay(id))?.paymentUrl);
  });

  it("keeps the hosted page for an account connected before the Client Key was required", async () => {
    await connect();
    await h().db.update(shopPaymentAccounts).set({ clientKey: null });
    const { variant } = await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 });
    const cart = await store.newCart();
    await store.add(cart, variant.id, 1);
    const placed = await store.checkout(cart, { expected_total: 50000, shops: [SHOP_A] });
    const { status_token } = placed.json().data.orders[0];
    const paid = await h().app.inject({
      method: "POST",
      url: `/store/v1/orders/${status_token}/pay`,
    });
    expect(paid.json().data.payment.popup).toBeNull();
    expect(paid.json().data.payment.url).toContain("/snap/v4/redirection/");
  });

  it.each([
    ["missing", undefined],
    ["empty", "  "],
  ])("refuses a Midtrans connect with the Client Key %s", async (_why, clientKey) => {
    const res = await h().app.inject({
      method: "PUT",
      url: "/v1/shop/payment-account",
      headers: await h().as(SETTINGS),
      payload: {
        provider: "midtrans",
        server_key: SERVER_KEY,
        signature_key: SIGNATURE_KEY,
        ...(clientKey !== undefined && { client_key: clientKey }),
      },
    });
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain("Client Key wajib diisi");
    expect(await h().db.select().from(shopPaymentAccounts)).toHaveLength(0);
  });

  it("refuses a Client Key from the other environment", async () => {
    const res = await connect(SERVER_KEY, { client_key: "SB-Mid-client-SHOP" });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe(MESSAGES_KEY_MODE.clientKeyMismatch);
  });
});
