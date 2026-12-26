import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { platformInvoiceLines, platformInvoices } from "../../../db/schema/index.js";
import type { GatewayPayment, PaymentGateway, WebhookEvent } from "../../../ports/payment.js";

const CLIENT_KEY = "SB-Mid-client-MN";
const SELLER = ["shop.billing:view"];
const OPERATOR = ["platform:all"];
const DAY = 24 * 3600_000;
const snapUrl = (token: string) => `https://app.sandbox.midtrans.com/snap/v4/redirection/${token}`;

/** MN's Midtrans account in memory; `lose` makes link creation fail. */
const state = { creates: 0, lose: false };
const gateway: PaymentGateway = {
  method: "midtrans",
  async createPayment() {
    if (state.lose) throw new AppError(502, "Gagal menghubungi Midtrans, coba lagi");
    state.creates += 1;
    return {
      externalRef: `mt_${state.creates}`,
      redirectUrl: snapUrl(`tok${state.creates}`),
      status: "pending",
      expiresAt: new Date(Date.now() + 7 * DAY),
    } satisfies GatewayPayment;
  },
  async findPayment() {
    return null;
  },
  async expirePayment() {},
  parseWebhook: (body) => body as WebhookEvent,
  verifyWebhook: () => true,
};

const h = setupApp(
  {
    PLATFORM_PAYMENT_PROVIDER: "midtrans",
    PLATFORM_MIDTRANS_SERVER_KEY: "SB-Mid-server-MN",
    PLATFORM_MIDTRANS_SIGNATURE_KEY: "sig",
    PLATFORM_MIDTRANS_CLIENT_KEY: CLIENT_KEY,
  },
  { gateways: { midtrans: gateway } }
);

beforeEach(async () => {
  Object.assign(state, { creates: 0, lose: false });
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

async function invoice(shopId: string, values: Partial<typeof platformInvoices.$inferInsert> = {}) {
  const [inv] = await h()
    .db.insert(platformInvoices)
    .values({
      shopId,
      period: "2026-12",
      number: `OMZ/${shopId.slice(-1)}/2612`,
      status: "issued",
      total: 549_000,
      issuedAt: new Date(),
      dueAt: new Date(Date.now() + 14 * DAY),
      paymentRef: "mt_old",
      paymentUrl: snapUrl("live"),
      paymentExpiresAt: new Date(Date.now() + 3 * DAY),
      ...values,
    })
    .returning();
  await h().db.insert(platformInvoiceLines).values({
    invoiceId: inv!.id,
    shopId,
    kind: "subscription",
    description: "Langganan",
    amount: 549_000,
    createdBy: "system",
  });
  return inv!;
}

const pay = async (id: string, shopId = SHOP_A) =>
  h().app.inject({
    method: "POST",
    url: `/v1/shop/billing/invoices/${id}/pay`,
    headers: await h().as(SELLER, { orgId: shopId }),
  });
const get = async (url: string, perms = SELLER) =>
  h().app.inject({ url, headers: await h().as(perms, { orgId: SHOP_A }) });

describe("seller pays an MN invoice", () => {
  it("pay returns the live link unchanged", async () => {
    const inv = await invoice(SHOP_A);
    const res = await pay(inv.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.payment_url).toBe(snapUrl("live"));
    expect(state.creates).toBe(0);
  });

  it("pay renews an expired link", async () => {
    const inv = await invoice(SHOP_A, { paymentExpiresAt: new Date(Date.now() - DAY) });
    const res = await pay(inv.id);
    expect(res.statusCode).toBe(200);
    expect(state.creates).toBe(1);
    expect(res.json().data.payment_url).toBe(snapUrl("tok1"));
    expect(res.json().data.popup).toEqual({
      provider: "midtrans",
      token: "tok1",
      client_key: CLIENT_KEY,
      sandbox: true,
    });
  });

  it("lists an issued setup invoice and pays it like any other", async () => {
    const inv = await invoice(SHOP_A, {
      kind: "upfront",
      paymentRef: null,
      paymentUrl: null,
      paymentExpiresAt: null,
    });
    await invoice(SHOP_A, { kind: "upfront", status: "draft", number: "D-2" });
    const { items } = (await get("/v1/shop/billing/invoices")).json().data;
    expect(items.map((i: { id: string }) => i.id)).toEqual([inv.id]);
    expect(items[0]).toMatchObject({ kind: "upfront", status: "issued", total: 549_000 });
    const res = await pay(inv.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ kind: "upfront", payment_url: snapUrl("tok1") });
  });

  it("pay refuses paid and void", async () => {
    const paid = await invoice(SHOP_A, { status: "paid", paidAt: new Date() });
    const res = await pay(paid.id);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Tagihan ini sudah lunas atau dibatalkan");
    await h()
      .db.update(platformInvoices)
      .set({ status: "void" })
      .where(eq(platformInvoices.id, paid.id));
    expect((await pay(paid.id)).statusCode).toBe(422);
  });

  it("pay hides drafts and other shops", async () => {
    const draft = await invoice(SHOP_A, { status: "draft", paymentUrl: null, number: "D-1" });
    const other = await invoice(SHOP_B);
    expect((await pay(draft.id)).statusCode).toBe(404);
    expect((await pay(other.id)).statusCode).toBe(404);
    const [row] = await h()
      .db.select()
      .from(platformInvoices)
      .where(eq(platformInvoices.id, draft.id));
    expect(row?.status).toBe("draft");
  });

  it("pay link failure answers 502", async () => {
    state.lose = true;
    const inv = await invoice(SHOP_A, {
      paymentUrl: null,
      paymentRef: null,
      paymentExpiresAt: null,
    });
    const res = await pay(inv.id);
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe("Link pembayaran belum bisa dibuat, coba lagi");
  });

  it("pay answers 502 when an expired link cannot be renewed", async () => {
    state.lose = true;
    const inv = await invoice(SHOP_A, { paymentExpiresAt: new Date(Date.now() - DAY) });
    const res = await pay(inv.id);
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe("Link pembayaran belum bisa dibuat, coba lagi");
  });

  it("is closed without the billing permission", async () => {
    const inv = await invoice(SHOP_A);
    const res = await h().app.inject({
      method: "POST",
      url: `/v1/shop/billing/invoices/${inv.id}/pay`,
      headers: await h().as(["shop.order:view"], { orgId: SHOP_A }),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("Snap popup on invoice views", () => {
  it("the seller view of an open invoice with a live Snap link carries the popup", async () => {
    const inv = await invoice(SHOP_A);
    const res = await get(`/v1/shop/billing/invoices/${inv.id}`);
    expect(res.json().data.popup).toEqual({
      provider: "midtrans",
      token: "live",
      client_key: CLIENT_KEY,
      sandbox: true,
    });
    const list = await get("/v1/shop/billing/invoices");
    expect(list.json().data.items[0].popup?.token).toBe("live");
  });

  it.each([
    ["an expired link", { paymentExpiresAt: new Date(Date.now() - DAY) }],
    ["a Xendit link", { paymentUrl: "https://checkout.xendit.co/web/123" }],
    ["a paid invoice", { status: "paid" as const, paidAt: new Date() }],
  ])("is null for %s", async (_why, values) => {
    const inv = await invoice(SHOP_A, values);
    expect((await get(`/v1/shop/billing/invoices/${inv.id}`)).json().data.popup).toBeNull();
  });

  it("operators never get a popup", async () => {
    const inv = await invoice(SHOP_A);
    const res = await get(`/v1/platform/billing/invoices/${inv.id}`, OPERATOR);
    expect(res.json().data.popup).toBeNull();
  });
});

describe("without MN's client key", () => {
  const bare = setupApp(
    {
      PLATFORM_PAYMENT_PROVIDER: "midtrans",
      PLATFORM_MIDTRANS_SERVER_KEY: "SB-Mid-server-MN",
      PLATFORM_MIDTRANS_SIGNATURE_KEY: "sig",
    },
    { gateways: { midtrans: gateway } }
  );

  it("keeps the hosted page", async () => {
    await seedShop(bare().db, SHOP_A);
    const [inv] = await bare()
      .db.insert(platformInvoices)
      .values({
        shopId: SHOP_A,
        period: "2026-12",
        number: "OMZ/A/2612",
        status: "issued",
        total: 1000,
        paymentUrl: snapUrl("live"),
        paymentExpiresAt: new Date(Date.now() + DAY),
      })
      .returning();
    const res = await bare().app.inject({
      url: `/v1/shop/billing/invoices/${inv!.id}`,
      headers: await bare().as(SELLER, { orgId: SHOP_A }),
    });
    expect(res.json().data.popup).toBeNull();
  });
});

describe("without MN's gateway keys", () => {
  const bare = setupApp();

  it("answers 503", async () => {
    await seedShop(bare().db, SHOP_A);
    const [inv] = await bare()
      .db.insert(platformInvoices)
      .values({
        shopId: SHOP_A,
        period: "2026-12",
        number: "OMZ/A/1",
        status: "issued",
        total: 1000,
      })
      .returning();
    const res = await bare().app.inject({
      method: "POST",
      url: `/v1/shop/billing/invoices/${inv!.id}/pay`,
      headers: await bare().as(SELLER, { orgId: SHOP_A }),
    });
    expect(res.statusCode).toBe(503);
  });
});
