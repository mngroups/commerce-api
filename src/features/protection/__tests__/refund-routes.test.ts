import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { markTrial, seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  ledgerEntries,
  type OrderRefundRow,
  orderRefunds,
  orders,
  outbox,
} from "../../../db/schema/index.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { PaymentGateway, RefundResult } from "../../../ports/payment.js";
import { insertAccount } from "../../payments/accounts.js";
import { createRefundHandler } from "../../refunds/service.js";

const key = randomBytes(32).toString("base64");
const box = createSecretBox(key);
let sent: string[];
let answer: RefundResult;
const gateway = {
  method: "midtrans",
  refund: async (_c: unknown, p: { refundId: string }) => {
    sent.push(p.refundId);
    return answer;
  },
} as unknown as PaymentGateway;
const h = setupApp({ PAYMENT_CREDENTIALS_KEY: key }, { gateways: { midtrans: gateway } });
const NOW = new Date("2026-12-23T00:00:00Z");
const DAY = 24 * 3_600_000;

beforeEach(async () => {
  sent = [];
  answer = { status: "succeeded", gatewayRef: "g-1" };
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  await markTrial(h().db, SHOP_A);
});

let n = 0;
async function refundOf(
  status: OrderRefundRow["status"],
  over: { provider?: string; failure?: string | null; shopId?: string } = {}
): Promise<OrderRefundRow> {
  n += 1;
  const shopId = over.shopId ?? SHOP_A;
  const account =
    (await h().db.query.shopPaymentAccounts.findFirst({
      where: (a, { eq: is }) => is(a.shopId, shopId),
    })) ??
    (await insertAccount(h().db, {
      shopId,
      provider: "midtrans",
      credentialsEnc: box.seal(JSON.stringify({ server_key: "k" })),
    }));
  const base = await seedOrder(h().db, shopId, `OMZ-${n}`);
  await h()
    .db.update(orders)
    .set({
      status: "cancelled",
      total: 50000,
      paymentMethod: "midtrans",
      paymentAccountId: account.id,
      paymentRef: `OMZ-${n}`,
      buyerProtected: true,
    })
    .where(eq(orders.id, base.id));
  const [row] = await h()
    .db.insert(orderRefunds)
    .values({
      shopId,
      orderId: base.id,
      amount: 50000,
      provider: over.provider ?? "midtrans",
      status,
      failure: over.failure ?? (status === "failed" ? "balance" : null),
      gatewayRef: status === "failed" ? "old" : null,
    })
    .returning();
  return row!;
}
const call = async (
  method: "GET" | "POST",
  url: string,
  payload?: object,
  perms = ["platform:all"]
) => h().app.inject({ method, url, headers: await h().as(perms), payload });
const row = async (id: string) =>
  (await h().db.select().from(orderRefunds).where(eq(orderRefunds.id, id)))[0]!;
const ledger = async () =>
  (await h().db.select().from(ledgerEntries).where(eq(ledgerEntries.type, "refund"))).map(
    (e) => e.amount
  );
const refundJobs = async () =>
  (await h().db.select().from(outbox)).filter((o) => o.topic === "order.refund");
const runHandler = (id: string) =>
  createRefundHandler({ gateways: { midtrans: gateway }, box, now: () => NOW })(
    { refund_id: id },
    { shopId: SHOP_A, tx: h().db }
  );

describe("operator refund routes", () => {
  it("need platform.shop:manage and 404 for unknown shops and refunds", async () => {
    const r = await refundOf("failed");
    const denied = ["shop.settings:manage"];
    expect(
      (await call("GET", `/v1/platform/shops/${SHOP_A}/refunds`, undefined, denied)).statusCode
    ).toBe(403);
    expect(
      (await call("POST", `/v1/platform/refunds/${r.id}/retry`, undefined, denied)).statusCode
    ).toBe(403);
    expect(
      (await call("POST", `/v1/platform/refunds/${r.id}/settle`, { note: "x" }, denied)).statusCode
    ).toBe(403);
    const ghost = "00000000-0000-4000-8000-000000000000";
    expect((await call("GET", `/v1/platform/shops/${ghost}/refunds`)).statusCode).toBe(404);
    expect((await call("POST", `/v1/platform/refunds/${ghost}/retry`)).statusCode).toBe(404);
    expect(
      (await call("POST", `/v1/platform/refunds/${ghost}/settle`, { note: "x" })).statusCode
    ).toBe(404);
    expect(
      (await call("POST", `/v1/platform/refunds/${r.id}/settle`, { note: "" })).statusCode
    ).toBe(422);
  });

  it("lists a shop's refunds newest first, paged", async () => {
    const first = await refundOf("succeeded");
    const second = await refundOf("failed");
    await refundOf("manual", { shopId: SHOP_B });
    const res = (await call("GET", `/v1/platform/shops/${SHOP_A}/refunds`)).json().data;
    expect(res.total).toBe(2);
    expect(res.items.map((i: { id: string }) => i.id)).toEqual([second.id, first.id]);
    expect(res.items[0]).toMatchObject({
      order_number: expect.stringMatching(/^OMZ-\d+$/),
      amount: 50000,
      status: "failed",
      provider: "midtrans",
      failure: "balance",
      settled_at: null,
      settle_note: null,
    });
    const page = (
      await call("GET", `/v1/platform/shops/${SHOP_A}/refunds?page=2&page_size=1`)
    ).json().data;
    expect(page.items.map((i: { id: string }) => i.id)).toEqual([first.id]);
    expect(page.total).toBe(2);
  });

  it("operators retry a failed refund and it succeeds once", async () => {
    const r = await refundOf("failed");
    const res = await call("POST", `/v1/platform/refunds/${r.id}/retry`);
    expect(res.statusCode).toBe(200);
    expect(await row(r.id)).toMatchObject({
      status: "requested",
      gatewayRef: null,
      failure: null,
    });
    expect(await refundJobs()).toHaveLength(1);
    await runHandler(r.id);
    await runHandler(r.id);
    expect(sent).toEqual([r.id]);
    expect(await row(r.id)).toMatchObject({ id: r.id, status: "succeeded" });
    expect(await ledger()).toEqual([-50000]);
  });

  it("a retry after the gateway already refunded still ends with one ledger entry", async () => {
    const r = await refundOf("manual");
    await h().db.update(orderRefunds).set({ status: "failed" });
    // The gateway answers the repeated refund key with "already refunded".
    answer = { status: "succeeded", gatewayRef: "already-refunded" };
    await call("POST", `/v1/platform/refunds/${r.id}/retry`);
    await runHandler(r.id);
    expect(await row(r.id)).toMatchObject({ status: "succeeded", gatewayRef: "already-refunded" });
    expect(await ledger()).toEqual([-50000]);
    expect((await call("POST", `/v1/platform/refunds/${r.id}/retry`)).statusCode).toBe(409);
  });

  it("refuses a retry unless failed or manual with a refund gateway", async () => {
    const requested = await refundOf("requested");
    const done = await refundOf("succeeded");
    const xendit = await refundOf("manual", { provider: "xendit" });
    for (const r of [requested, done, xendit]) {
      const res = await call("POST", `/v1/platform/refunds/${r.id}/retry`);
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toEqual(expect.any(String));
    }
    expect(await refundJobs()).toHaveLength(0);
  });

  it("operators mark a manual refund settled; ledger posted once; retry then 409", async () => {
    const r = await refundOf("manual");
    const res = await call("POST", `/v1/platform/refunds/${r.id}/settle`, {
      note: "transfer manual",
    });
    expect(res.statusCode).toBe(200);
    expect(await row(r.id)).toMatchObject({
      status: "succeeded",
      settledBy: expect.any(String),
      settleNote: "transfer manual",
    });
    const listed = (await call("GET", `/v1/platform/shops/${SHOP_A}/refunds`)).json().data;
    expect(listed.items[0].settle_note).toBe("transfer manual");
    expect((await row(r.id)).settledAt).not.toBeNull();
    expect(await ledger()).toEqual([-50000]);
    const mails = (await h().db.select().from(outbox)).filter(
      (o) => o.topic === "notification.send"
    );
    expect(mails).toHaveLength(0);
    expect((await call("POST", `/v1/platform/refunds/${r.id}/retry`)).statusCode).toBe(409);
    expect(
      (await call("POST", `/v1/platform/refunds/${r.id}/settle`, { note: "lagi" })).statusCode
    ).toBe(409);
    expect(await ledger()).toEqual([-50000]);
  });

  it("refuses to settle a refund that is still requested", async () => {
    const r = await refundOf("requested");
    expect(
      (await call("POST", `/v1/platform/refunds/${r.id}/settle`, { note: "x" })).statusCode
    ).toBe(409);
    expect(await ledger()).toEqual([]);
  });

  it("counts missed deadlines and refunds by status", async () => {
    await refundOf("succeeded");
    const late = await refundOf("failed");
    await h()
      .db.update(orders)
      .set({ deadlineMiss: "missed", deadlineMissedAt: new Date(Date.now() - DAY) })
      .where(eq(orders.id, late.orderId));
    const empty = (await call("GET", `/v1/platform/shops/${SHOP_B}/protection`)).json().data;
    expect(empty).toMatchObject({
      missed_deadlines_30d: 0,
      refunds: { requested: 0, succeeded: 0, failed: 0, manual: 0 },
    });
    const view = (await call("GET", `/v1/platform/shops/${SHOP_A}/protection`)).json().data;
    expect(view).toMatchObject({
      missed_deadlines_30d: 1,
      refunds: { requested: 0, succeeded: 1, failed: 1, manual: 0 },
    });
  });
});
