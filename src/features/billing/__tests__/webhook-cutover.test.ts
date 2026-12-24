import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { platformInvoices } from "../../../db/schema/index.js";

const XENDIT_TOKEN = "platform-cb-token";
const SIGNATURE_KEY = "sig-secret-mn";
const MIDTRANS = {
  PLATFORM_PAYMENT_PROVIDER: "midtrans",
  PLATFORM_MIDTRANS_SERVER_KEY: "SB-Mid-server-MN",
  PLATFORM_MIDTRANS_SIGNATURE_KEY: SIGNATURE_KEY,
};
const XENDIT = {
  PLATFORM_XENDIT_SECRET_KEY: "xnd_platform",
  PLATFORM_XENDIT_CALLBACK_TOKEN: XENDIT_TOKEN,
};

let seq = 0;
async function issued(app: ReturnType<typeof setupApp>) {
  seq += 1;
  const [inv] = await app()
    .db.insert(platformInvoices)
    .values({
      shopId: SHOP_A,
      period: `2026-${String(seq).padStart(2, "0")}`,
      number: `OMZ/C/${seq}`,
      total: 549_000,
      status: "issued",
      issuedAt: new Date(),
      dueAt: new Date(Date.now() + 14 * 24 * 3600_000),
      paymentRef: `inv_${seq}`,
    })
    .returning();
  return inv!;
}

const xenditPaid = (
  app: ReturnType<typeof setupApp>,
  inv: { id: string; paymentRef: string | null }
) =>
  app().app.inject({
    method: "POST",
    url: "/v1/platform/billing/webhook/xendit",
    headers: { "x-callback-token": XENDIT_TOKEN },
    payload: { id: inv.paymentRef, external_id: inv.id, status: "PAID", paid_amount: 549_000 },
  });

function midtransPaid(app: ReturnType<typeof setupApp>, orderId: string) {
  const n = {
    order_id: orderId,
    status_code: "200",
    gross_amount: "549000.00",
    transaction_status: "settlement",
  };
  const signature_key = createHash("sha512")
    .update(`${n.order_id}${n.status_code}${n.gross_amount}${SIGNATURE_KEY}`)
    .digest("hex");
  return app().app.inject({
    method: "POST",
    url: "/v1/platform/billing/webhook/midtrans",
    payload: { ...n, signature_key },
  });
}

const statusOf = async (app: ReturnType<typeof setupApp>, id: string) =>
  (await app().db.select().from(platformInvoices).where(eq(platformInvoices.id, id)))[0]!.status;

describe("billing webhooks during the Midtrans cutover", () => {
  const both = setupApp({ ...MIDTRANS, ...XENDIT });
  beforeEach(() => seedShop(both().db, SHOP_A));

  it("the Xendit path still marks an invoice issued on Xendit paid", async () => {
    const inv = await issued(both);
    expect((await xenditPaid(both, inv)).statusCode).toBe(200);
    expect(await statusOf(both, inv.id)).toBe("paid");
  });

  it("the Midtrans path marks paid", async () => {
    const inv = await issued(both);
    expect((await midtransPaid(both, inv.id)).statusCode).toBe(200);
    expect(await statusOf(both, inv.id)).toBe("paid");
  });
});

describe("billing webhooks after the Xendit keys are removed", () => {
  const only = setupApp(MIDTRANS);
  beforeEach(() => seedShop(only().db, SHOP_A));

  it("the Xendit path answers 401", async () => {
    const inv = await issued(only);
    expect((await xenditPaid(only, inv)).statusCode).toBe(401);
    expect(await statusOf(only, inv.id)).toBe("issued");
  });
});
