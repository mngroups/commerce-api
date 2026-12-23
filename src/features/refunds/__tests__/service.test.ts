import { randomBytes } from "node:crypto";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { markTrial, seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { createMidtrans } from "../../../adapters/payment/midtrans.js";
import {
  ledgerEntries,
  type OrderRow,
  orderRefunds,
  orders,
  outbox,
  shopPaymentAccounts,
  shops,
} from "../../../db/schema/index.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { PaymentGateway, RefundResult } from "../../../ports/payment.js";
import { insertAccount } from "../../payments/accounts.js";
import { createRefundHandler, requestRefund, settleRefund } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
const box = createSecretBox(randomBytes(32).toString("base64"));
const now = new Date("2026-12-23T00:00:00Z");

type Call = { refundId: string; externalRef: string; amount: number };
let calls: Call[];
let answers: (RefundResult | "502")[];
const gateway = {
  method: "midtrans",
  refund: async (_c: unknown, p: Call) => {
    calls.push(p);
    const a = answers.shift() ?? { status: "succeeded", gatewayRef: p.refundId };
    if (a === "502") throw new AppError(502, "down");
    return a;
  },
} as unknown as PaymentGateway;
const handler = () => createRefundHandler({ gateways: { midtrans: gateway }, box, now: () => now });

beforeEach(async () => {
  calls = [];
  answers = [];
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await markTrial(t.db, SHOP_A);
});
afterEach(() => t.close());

async function protectedOrder(over: Partial<OrderRow> = {}, enc?: string): Promise<OrderRow> {
  const account = await insertAccount(t.db, {
    shopId: SHOP_A,
    provider: "midtrans",
    credentialsEnc: enc ?? box.seal(JSON.stringify({ server_key: "k" })),
  });
  const base = await seedOrder(t.db, SHOP_A, "OMZ-1");
  const [o] = await t.db
    .update(orders)
    .set({
      status: "paid",
      total: 50000,
      subtotal: 50000,
      paymentMethod: "midtrans",
      paymentChannel: "gopay",
      paymentAccountId: account.id,
      paymentRef: "OMZ-1",
      buyerProtected: true,
      ...over,
    })
    .where(eq(orders.id, base.id))
    .returning();
  return o!;
}
const refunds = () => t.db.select().from(orderRefunds);
const refund = async () => (await refunds())[0]!;
const topics = async () => (await t.db.select().from(outbox)).map((r) => r.topic);
const shop = async () => (await t.db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]!;
const ledger = async () =>
  (await t.db.select().from(ledgerEntries).where(eq(ledgerEntries.type, "refund"))).map(
    (e) => e.amount
  );
const subjects = async () =>
  (await t.db.select().from(outbox))
    .filter((r) => r.topic === "notification.send")
    .map((r) => (r.payload as { subject: string }).subject);

describe("requestRefund", () => {
  it("requests a refund once: a second request does nothing", async () => {
    const order = await protectedOrder();
    expect((await requestRefund(t.db, order, now))?.status).toBe("requested");
    expect(await requestRefund(t.db, order, now)).toBeNull();
    expect(await topics()).toEqual(["order.refund"]);
  });

  it("a non-refundable channel goes to manual and freezes the shop", async () => {
    const order = await protectedOrder({ paymentChannel: "va" });
    const r = await requestRefund(t.db, order, now);
    expect(r?.status).toBe("manual");
    expect((await shop()).ordersFrozenReason).toBe("refund_failed");
    expect(await subjects()).toContain("Pengembalian dana pesanan OMZ-1");
    const alerts = (await t.db.select().from(outbox)).filter((r) => r.topic === "operator.alert");
    expect(alerts.map((a) => (a.payload as { kind: string }).kind).sort()).toEqual([
      "frozen",
      "refund_failed",
    ]);
  });

  it("xendit has no refund API yet: manual", async () => {
    const order = await protectedOrder({ paymentMethod: "xendit", paymentChannel: "ewallet" });
    expect((await requestRefund(t.db, order, now))?.status).toBe("manual");
  });

  it("a disconnected or purged account goes to manual", async () => {
    const purged = await protectedOrder({}, "");
    expect((await requestRefund(t.db, purged, now))?.status).toBe("manual");
    await t.db.delete(orderRefunds);
    await t.db.update(shopPaymentAccounts).set({ status: "disconnected" });
    await t.db.update(shopPaymentAccounts).set({ credentialsEnc: "x" });
    expect((await requestRefund(t.db, purged, now))?.status).toBe("manual");
  });
});

describe("the order.refund handler", () => {
  it("success posts one ledger refund and mails the buyer", async () => {
    const order = await protectedOrder();
    const r = (await requestRefund(t.db, order, now))!;
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    expect(await ledger()).toEqual([-50000]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.refundId).toBe(r.id);
    expect((await refund()).status).toBe("succeeded");
    expect(await subjects()).toContain("Dana dikembalikan — OMZ-1");
  });

  it("a refused refund fails, freezes the shop and alerts operators", async () => {
    const order = await protectedOrder();
    const r = (await requestRefund(t.db, order, now))!;
    answers = [{ status: "refused", reason: "balance", providerCode: "x" }];
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    expect((await refund()).status).toBe("failed");
    expect((await refund()).failure).toBe("balance");
    expect((await shop()).ordersFrozenAt).not.toBeNull();
    expect(await ledger()).toEqual([]);
    expect(await subjects()).toContain("Pengembalian dana pesanan OMZ-1");
  });

  it("pending keeps the refund requested and is not sent again", async () => {
    const order = await protectedOrder();
    const r = (await requestRefund(t.db, order, now))!;
    answers = [{ status: "pending", gatewayRef: "g-1" }];
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    expect(calls).toHaveLength(1);
    expect(await refund()).toMatchObject({ status: "requested", gatewayRef: "g-1" });
  });

  it("unopenable keys fail the refund as keys", async () => {
    const order = await protectedOrder();
    const r = (await requestRefund(t.db, order, now))!;
    await t.db.update(shopPaymentAccounts).set({ credentialsEnc: "garbage" });
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    expect(await refund()).toMatchObject({ status: "failed", failure: "keys" });
    expect(calls).toHaveLength(0);
  });

  it("a missing secret box or a gateway without refund throws so the outbox retries", async () => {
    const order = await protectedOrder();
    const r = (await requestRefund(t.db, order, now))!;
    const ctx = { shopId: SHOP_A, tx: t.db };
    await expect(
      createRefundHandler({ gateways: { midtrans: gateway }, box: null })({ refund_id: r.id }, ctx)
    ).rejects.toThrow(/PAYMENT_CREDENTIALS_KEY/);
    await expect(
      createRefundHandler({ gateways: {}, box })({ refund_id: r.id }, ctx)
    ).rejects.toThrow(/no refund gateway/);
    expect((await refund()).status).toBe("requested");
    expect((await shop()).ordersFrozenAt).toBeNull();
  });

  it("a purged seller key fails the refund as keys", async () => {
    const order = await protectedOrder();
    const r = (await requestRefund(t.db, order, now))!;
    await t.db.update(shopPaymentAccounts).set({ credentialsEnc: "" });
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    expect(await refund()).toMatchObject({ status: "failed", failure: "keys" });
  });

  it("a failed refund of a graduated shop alerts and mails but does not freeze", async () => {
    const order = await protectedOrder();
    const r = (await requestRefund(t.db, order, now))!;
    await markTrial(t.db, SHOP_A, false);
    answers = [{ status: "refused", reason: "balance", providerCode: "x" }];
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    expect((await refund()).status).toBe("failed");
    expect((await shop()).ordersFrozenAt).toBeNull();
    expect(await topics()).toContain("operator.alert");
    expect(await subjects()).toContain("Pengembalian dana pesanan OMZ-1");
  });

  it("a manual refund of a graduated shop alerts and mails but does not freeze", async () => {
    await markTrial(t.db, SHOP_A, false);
    const order = await protectedOrder({ paymentChannel: "va" });
    expect((await requestRefund(t.db, order, now))?.status).toBe("manual");
    expect((await shop()).ordersFrozenAt).toBeNull();
    expect(await topics()).toContain("operator.alert");
    expect(await subjects()).toContain("Pengembalian dana pesanan OMZ-1");
  });

  it("an unreachable gateway throws; the retry sends the same refund id once", async () => {
    const order = await protectedOrder();
    const r = (await requestRefund(t.db, order, now))!;
    answers = ["502"];
    await expect(handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db })).rejects.toThrow();
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    expect(calls.map((c) => c.refundId)).toEqual([r.id, r.id]);
    expect(await ledger()).toEqual([-50000]);
  });

  it("a card still in capture (412 then status capture) stays requested and unfrozen; a later retry succeeds", async () => {
    const order = await protectedOrder(
      {},
      box.seal(JSON.stringify({ secretKey: "SB-Mid-server-k", callbackToken: "" }))
    );
    const r = (await requestRefund(t.db, order, now))!;
    let settled = false;
    const fetchFake = (async (input: string | URL, init: RequestInit = {}) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/refund"))
        return Response.json(
          settled ? { status_code: "200", transaction_status: "refund" } : { status_code: "412" }
        );
      if (path.endsWith("/status") && init.method === "GET")
        return Response.json({ status_code: "200", transaction_status: "capture" });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const real = createRefundHandler({
      gateways: { midtrans: createMidtrans({ fetch: fetchFake }) },
      box,
      now: () => now,
    });
    const ctx = { shopId: SHOP_A, tx: t.db };
    await expect(real({ refund_id: r.id }, ctx)).rejects.toMatchObject({ code: 502 });
    expect((await refund()).status).toBe("requested");
    expect((await shop()).ordersFrozenAt).toBeNull();
    settled = true;
    await real({ refund_id: r.id }, ctx);
    expect((await refund()).status).toBe("succeeded");
  });

  it("refunds against the paid transaction's ref, falling back to the payment ref", async () => {
    const order = await protectedOrder({ paidRef: "SNAP-PAID-1" });
    const r = (await requestRefund(t.db, order, now))!;
    await handler()({ refund_id: r.id }, { shopId: SHOP_A, tx: t.db });
    expect(calls[0]?.externalRef).toBe("SNAP-PAID-1");
    await t.db.delete(orderRefunds);
    await t.db.update(orders).set({ paidRef: null });
    const again = (await requestRefund(t.db, { ...order, paidRef: null }, now))!;
    await handler()({ refund_id: again.id }, { shopId: SHOP_A, tx: t.db });
    expect(calls[1]?.externalRef).toBe("OMZ-1");
  });

  it("ignores a missing refund, a missing tx and a bad payload", async () => {
    await handler()({}, { shopId: null, tx: t.db });
    await handler()(
      { refund_id: "00000000-0000-0000-0000-000000000000" },
      { shopId: null, tx: t.db }
    );
    expect(calls).toHaveLength(0);
  });
});

describe("settleRefund", () => {
  it("acts only while requested", async () => {
    const order = await protectedOrder({ paymentChannel: "va" });
    const r = (await requestRefund(t.db, order, now))!;
    await settleRefund(
      t.db,
      r.id,
      { status: "succeeded", gatewayRef: "g" },
      { actor: "system", now }
    );
    await settleRefund(
      t.db,
      "00000000-0000-0000-0000-000000000000",
      { status: "failed", failure: "x" },
      { actor: "system", now }
    );
    expect((await refund()).status).toBe("manual");
    expect(await ledger()).toEqual([]);
  });

  it("a buyer without an email gets no mail", async () => {
    const order = await protectedOrder({
      buyerSnapshot: { name: "A", phone: "0812" } as OrderRow["buyerSnapshot"],
    });
    const r = (await requestRefund(t.db, order, now))!;
    await settleRefund(
      t.db,
      r.id,
      { status: "succeeded", gatewayRef: "g" },
      { actor: "system", now }
    );
    expect(await subjects()).toEqual([]);
    await t.db.delete(orderRefunds);
    await requestRefund(t.db, { ...order, paymentChannel: "va" }, now);
    expect(await subjects()).toEqual([]);
  });
});
