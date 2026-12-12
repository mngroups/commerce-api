import { eq } from "drizzle-orm";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  type PlatformInvoiceRow,
  paymentEvents,
  platformInvoices,
  shopSubscriptions,
} from "../../../db/schema/index.js";

const TOKEN = "platform-cb-token";
const h = setupApp({
  PLATFORM_XENDIT_SECRET_KEY: "xnd_platform",
  PLATFORM_XENDIT_CALLBACK_TOKEN: TOKEN,
});
const URL = "/v1/platform/billing/webhook/xendit";
const DAY = 24 * 3600_000;

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
});

let seq = 0;
async function issued(
  opts: { total?: number; status?: PlatformInvoiceRow["status"]; dueAt?: Date } = {}
) {
  seq += 1;
  const [inv] = await h()
    .db.insert(platformInvoices)
    .values({
      shopId: SHOP_A,
      period: `2026-${String(seq).padStart(2, "0")}`,
      number: `OMZ/26${String(seq).padStart(2, "0")}/0001`,
      total: opts.total ?? 549_000,
      status: opts.status ?? "issued",
      issuedAt: new Date(),
      dueAt: opts.dueAt ?? new Date(Date.now() + 14 * DAY),
      paymentRef: `inv_${seq}`,
    })
    .returning();
  return inv!;
}

function deliver(body: object, token = TOKEN) {
  return h().app.inject({
    method: "POST",
    url: URL,
    headers: { "x-callback-token": token },
    payload: body,
  });
}

const paid = (inv: PlatformInvoiceRow, amount = inv.total) => ({
  id: inv.paymentRef,
  external_id: inv.id,
  status: "PAID",
  paid_amount: amount,
});

const invoiceRow = async (id: string) =>
  (await h().db.select().from(platformInvoices).where(eq(platformInvoices.id, id)))[0]!;
const eventCount = async () => (await h().db.select().from(paymentEvents)).length;

describe("the billing webhook", () => {
  it("marks a paid invoice paid; the same event again is a duplicate", async () => {
    const inv = await issued();
    const res = await deliver(paid(inv));
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ duplicate: false, ignored: false });
    const row = await invoiceRow(inv.id);
    expect(row.status).toBe("paid");
    expect(row.paidAt).toBeInstanceOf(Date);

    const again = await deliver(paid(inv));
    expect(again.json().data).toEqual({ duplicate: true, ignored: false });
    expect(await eventCount()).toBe(1);
  });

  it("answers 401 to a wrong token and writes nothing", async () => {
    const inv = await issued();
    const res = await deliver(paid(inv), "wrong-token-of-same-size");
    expect(res.statusCode).toBe(401);
    expect(res.json().message).toBe("Webhook tidak valid");
    expect(await eventCount()).toBe(0);
    expect((await invoiceRow(inv.id)).status).toBe("issued");
  });

  it("keeps a payment on a void invoice on record for a refund", async () => {
    const inv = await issued({ status: "void" });
    expect((await deliver(paid(inv))).json().data).toEqual({ duplicate: false, ignored: true });
    expect((await invoiceRow(inv.id)).status).toBe("void");
    expect(await eventCount()).toBe(1);
  });

  it("ignores a non-UUID external id without a record", async () => {
    const inv = await issued();
    const odd = await deliver({ ...paid(inv), external_id: "ORD-123" });
    expect(odd.json().data).toEqual({ duplicate: false, ignored: true });
    expect(await eventCount()).toBe(0);
  });

  it("ignores a mismatched amount and keeps the invoice issued", async () => {
    const inv = await issued();
    const res = await deliver(paid(inv, inv.total - 1));
    expect(res.json().data).toEqual({ duplicate: false, ignored: true });
    expect((await invoiceRow(inv.id)).status).toBe("issued");
  });

  it("lifts past_due when the only overdue invoice is paid", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "past_due" });
    await h()
      .db.update(shopSubscriptions)
      .set({ activatedAt: new Date(Date.now() - 90 * DAY) })
      .where(eq(shopSubscriptions.id, sub.id));
    const inv = await issued({ dueAt: new Date(Date.now() - 10 * DAY) });
    await deliver(paid(inv));
    const [row] = await h()
      .db.select()
      .from(shopSubscriptions)
      .where(eq(shopSubscriptions.id, sub.id));
    expect(row!.status).toBe("active");
  });

  it("an overdue trial goes back to trial, not active, when paid", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "past_due" });
    const inv = await issued({ dueAt: new Date(Date.now() - 10 * DAY) });
    await deliver(paid(inv));
    const [row] = await h()
      .db.select()
      .from(shopSubscriptions)
      .where(eq(shopSubscriptions.id, sub.id));
    expect(row!.status).toBe("trial");
  });

  it("keeps past_due while another invoice is still overdue", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "past_due" });
    const inv = await issued({ dueAt: new Date(Date.now() - 10 * DAY) });
    await issued({ dueAt: new Date(Date.now() - 9 * DAY) });
    await deliver(paid(inv));
    const [row] = await h()
      .db.select()
      .from(shopSubscriptions)
      .where(eq(shopSubscriptions.id, sub.id));
    expect(row!.status).toBe("past_due");
  });
});
