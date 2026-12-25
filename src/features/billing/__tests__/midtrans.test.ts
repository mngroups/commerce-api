import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { createMidtrans } from "../../../adapters/payment/midtrans.js";
import { paymentEvents, platformInvoiceLines, platformInvoices } from "../../../db/schema/index.js";
import { platformPayment } from "../issue.js";

const SERVER_KEY = "SB-Mid-server-MN";
const SIGNATURE_KEY = "sig-secret-mn";
const DAY = 24 * 3600_000;
const OPERATOR = ["platform:all"];

const snaps: { order_id: string; gross_amount: number }[] = [];
const fakeFetch = (async (_input: string | URL, init: RequestInit = {}) => {
  const body = JSON.parse(String(init.body ?? "{}"));
  snaps.push(body.transaction_details);
  return Response.json(
    { token: "t", redirect_url: `https://snap.test/${body.transaction_details.order_id}` },
    { status: 201 }
  );
}) as typeof fetch;

const h = setupApp(
  {
    PLATFORM_PAYMENT_PROVIDER: "midtrans",
    PLATFORM_MIDTRANS_SERVER_KEY: SERVER_KEY,
    PLATFORM_MIDTRANS_SIGNATURE_KEY: SIGNATURE_KEY,
  },
  { gateways: { midtrans: createMidtrans({ fetch: fakeFetch, baseUrl: "https://mt.test" }) } }
);

beforeEach(async () => {
  snaps.length = 0;
  await seedShop(h().db, SHOP_A);
});

async function draft(total = 549_000) {
  const [inv] = await h()
    .db.insert(platformInvoices)
    .values({ shopId: SHOP_A, period: "2026-12", number: "OMZ/2612/0001", total })
    .returning();
  await h().db.insert(platformInvoiceLines).values({
    invoiceId: inv!.id,
    shopId: SHOP_A,
    kind: "subscription",
    description: "Langganan",
    amount: total,
    createdBy: "system",
  });
  return inv!;
}

const notify = (orderId: string, path = "midtrans", key = SIGNATURE_KEY) => {
  const n = {
    order_id: orderId,
    status_code: "200",
    gross_amount: "549000.00",
    transaction_status: "settlement",
  };
  const signature_key = createHash("sha512")
    .update(`${n.order_id}${n.status_code}${n.gross_amount}${key}`)
    .digest("hex");
  return h().app.inject({
    method: "POST",
    url: `/v1/platform/billing/webhook/${path}`,
    payload: { ...n, signature_key },
  });
};

describe("Omza billing on MN's Midtrans account", () => {
  it("picks the configured provider and its keys", () => {
    const gateways = { midtrans: createMidtrans(), xendit: createMidtrans() };
    expect(
      platformPayment(
        { PLATFORM_PAYMENT_PROVIDER: "midtrans", PLATFORM_MIDTRANS_SERVER_KEY: "k" },
        gateways
      )
    ).toEqual({
      gateway: gateways.midtrans,
      credentials: { secretKey: "k", callbackToken: "" },
      clientKey: null,
    });
    expect(
      platformPayment(
        {
          PLATFORM_PAYMENT_PROVIDER: "midtrans",
          PLATFORM_MIDTRANS_SERVER_KEY: "SB-Mid-server-a",
          PLATFORM_MIDTRANS_CLIENT_KEY: "SB-Mid-client-a",
        },
        gateways
      ).clientKey
    ).toBe("SB-Mid-client-a");
    expect(
      platformPayment(
        { PLATFORM_PAYMENT_PROVIDER: "xendit", PLATFORM_MIDTRANS_CLIENT_KEY: "SB-Mid-client-a" },
        gateways
      ).clientKey
    ).toBeNull();
    expect(
      platformPayment(
        {
          PLATFORM_PAYMENT_PROVIDER: "midtrans",
          PLATFORM_MIDTRANS_SERVER_KEY: "k",
          PLATFORM_MIDTRANS_SIGNATURE_KEY: "s",
        },
        gateways
      ).credentials
    ).toEqual({ secretKey: "k", callbackToken: "s" });
    expect(platformPayment({ PLATFORM_PAYMENT_PROVIDER: "midtrans" }, gateways).credentials).toBe(
      null
    );
    expect(
      platformPayment(
        {
          PLATFORM_PAYMENT_PROVIDER: "xendit",
          PLATFORM_XENDIT_SECRET_KEY: "x",
          PLATFORM_XENDIT_CALLBACK_TOKEN: "t",
        },
        gateways
      ).credentials
    ).toEqual({ secretKey: "x", callbackToken: "t" });
  });

  it("issues a Snap link that dies after 7 days, and a signed notification pays the invoice", async () => {
    const inv = await draft();
    const before = Date.now();
    const res = await h().app.inject({
      method: "POST",
      url: `/v1/platform/billing/invoices/${inv.id}/issue`,
      headers: await h().as(OPERATOR),
    });
    expect(res.statusCode).toBe(200);
    const [snap] = snaps;
    expect(snap?.gross_amount).toBe(549_000);
    const [row] = await h().db.select().from(platformInvoices);
    expect(row?.paymentRef).toBe(snap?.order_id);
    expect(row?.paymentUrl).toBe(`https://snap.test/${snap?.order_id}`);
    const lives = (row?.paymentExpiresAt?.getTime() ?? 0) - before;
    expect(lives).toBeGreaterThan(7 * DAY - 60_000);
    expect(lives).toBeLessThanOrEqual(7 * DAY + 60_000);

    expect((await notify(String(snap?.order_id), "xendit")).statusCode).toBe(401);
    expect((await notify(String(snap?.order_id), "midtrans", SERVER_KEY)).statusCode).toBe(401);
    const ok = await notify(String(snap?.order_id));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({ duplicate: false, ignored: false });
    const [paid] = await h()
      .db.select()
      .from(platformInvoices)
      .where(eq(platformInvoices.id, inv.id));
    expect(paid?.status).toBe("paid");
    const [event] = await h().db.select().from(paymentEvents);
    expect(event?.provider).toBe("midtrans");
  });
});
