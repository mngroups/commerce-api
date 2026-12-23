import { randomBytes } from "node:crypto";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { markTrial, seedOrder, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  ledgerEntries,
  type OrderRow,
  orderRefunds,
  orders,
  shopPaymentAccounts,
  shops,
} from "../../../db/schema/index.js";
import { purgeDisconnectedKeys } from "../../../jobs/sweep.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { PaymentGateway, RefundResult } from "../../../ports/payment.js";
import { insertAccount } from "../../payments/accounts.js";
import { requestRefund, retryRefund, settleStaleRefunds } from "../service.js";

const H = 3_600_000;
let t: Awaited<ReturnType<typeof createTestDb>>;
const box = createSecretBox(randomBytes(32).toString("base64"));
const t0 = new Date("2026-12-20T00:00:00Z");
const at = (hours: number) => new Date(t0.getTime() + hours * H);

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
const sweep = (now: Date) =>
  settleStaleRefunds(t.db, { gateways: { midtrans: gateway }, box }, now);

beforeEach(async () => {
  calls = [];
  answers = [];
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await markTrial(t.db, SHOP_A);
});
afterEach(() => t.close());

async function requestedRefund(): Promise<OrderRow> {
  const account = await insertAccount(t.db, {
    shopId: SHOP_A,
    provider: "midtrans",
    credentialsEnc: box.seal(JSON.stringify({ server_key: "k" })),
  });
  const base = await seedOrder(t.db, SHOP_A, "OMZ-1");
  const [order] = await t.db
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
    })
    .where(eq(orders.id, base.id))
    .returning();
  await requestRefund(t.db, order!, t0);
  await t.db.update(orderRefunds).set({ createdAt: t0, updatedAt: t0 });
  return order!;
}
const refund = async () => (await t.db.select().from(orderRefunds))[0]!;
const ledger = async () =>
  (await t.db.select().from(ledgerEntries).where(eq(ledgerEntries.type, "refund"))).length;
const shop = async () => (await t.db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]!;

describe("settleStaleRefunds", () => {
  it("re-sends a dead-lettered refund with the same id and settles it once", async () => {
    await requestedRefund();
    expect(await sweep(at(25))).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ refundId: (await refund()).id, amount: 50000 });
    expect((await refund()).status).toBe("succeeded");
    expect(await ledger()).toBe(1);
    expect(await sweep(at(26))).toBe(0);
    expect(calls).toHaveLength(1);
    expect(await ledger()).toBe(1);
  });

  it("a refused re-send fails the refund and freezes a trial shop", async () => {
    await requestedRefund();
    answers = [{ status: "refused", reason: "balance", providerCode: "x" }];
    expect(await sweep(at(25))).toBe(1);
    expect(await refund()).toMatchObject({ status: "failed", failure: "balance" });
    expect((await shop()).ordersFrozenReason).toBe("refund_failed");
    expect(await ledger()).toBe(0);
  });

  it("a pending re-send is failed as unanswered", async () => {
    await requestedRefund();
    answers = [{ status: "pending", gatewayRef: "g" }];
    expect(await sweep(at(25))).toBe(1);
    expect(await refund()).toMatchObject({ status: "failed", failure: "unanswered" });
  });

  it("a throwing gateway is skipped under 72h and failed unanswered after", async () => {
    await requestedRefund();
    answers = ["502"];
    expect(await sweep(at(30))).toBe(0);
    expect((await refund()).status).toBe("requested");
    answers = ["502"];
    expect(await sweep(at(73))).toBe(1);
    expect(await refund()).toMatchObject({ status: "failed", failure: "unanswered" });
  });

  /** A refund created 5 days ago, failed, then retried by an operator at t0. */
  async function retriedOld(): Promise<void> {
    await requestedRefund();
    const id = (await refund()).id;
    await t.db
      .update(orderRefunds)
      .set({ status: "failed", failure: "balance", createdAt: at(-120) })
      .where(eq(orderRefunds.id, id));
    await t.db.transaction((tx) => retryRefund(tx, id, { midtrans: gateway }));
    await t.db.update(orderRefunds).set({ updatedAt: t0 });
  }

  it("a retried old refund gets a fresh window: neither re-sent nor failed", async () => {
    await retriedOld();
    answers = ["502"];
    expect(await sweep(at(1))).toBe(0);
    expect(await sweep(at(23))).toBe(0);
    expect(calls).toHaveLength(0);
    expect(await refund()).toMatchObject({ status: "requested", failure: null });
  });

  it("a retried refund is picked up once 24h pass from the retry", async () => {
    await retriedOld();
    expect(await sweep(at(25))).toBe(1);
    expect(calls).toHaveLength(1);
    expect((await refund()).status).toBe("succeeded");
    expect(await ledger()).toBe(1);
  });

  it("leaves refunds younger than 24h alone", async () => {
    await requestedRefund();
    expect(await sweep(at(23))).toBe(0);
    expect(calls).toHaveLength(0);
    expect((await refund()).status).toBe("requested");
  });

  it("unopenable keys fail the refund; a missing box or gateway skips it", async () => {
    await requestedRefund();
    const errors: object[] = [];
    const noBox = {
      gateways: { midtrans: gateway },
      box: null,
      log: { error: (o: object) => void errors.push(o) },
    };
    expect(await settleStaleRefunds(t.db, noBox, at(25))).toBe(0);
    expect(errors).toHaveLength(1);
    expect(await settleStaleRefunds(t.db, { gateways: {}, box }, at(25))).toBe(0);
    await t.db.update(shopPaymentAccounts).set({ credentialsEnc: "garbage" });
    expect(await sweep(at(25))).toBe(1);
    expect(await refund()).toMatchObject({ status: "failed", failure: "keys" });
  });

  it("asks fetchRefund when the refund already has a gateway ref", async () => {
    await requestedRefund();
    await t.db.update(orderRefunds).set({ gatewayRef: "g1", updatedAt: t0 });
    const fetched: string[] = [];
    const fetching = {
      ...gateway,
      fetchRefund: async (_c: unknown, ref: string) => {
        fetched.push(ref);
        return { status: "succeeded", gatewayRef: ref } as RefundResult;
      },
    } as unknown as PaymentGateway;
    const n = await settleStaleRefunds(t.db, { gateways: { midtrans: fetching }, box }, at(25));
    expect(n).toBe(1);
    expect(fetched).toEqual(["g1"]);
    expect(calls).toHaveLength(0);
    expect((await refund()).status).toBe("succeeded");
  });

  it("logs a thrown error and carries on", async () => {
    await requestedRefund();
    answers = ["502"];
    const errors: object[] = [];
    const n = await settleStaleRefunds(
      t.db,
      { gateways: { midtrans: gateway }, box, log: { error: (o) => errors.push(o) } },
      at(30)
    );
    expect(n).toBe(0);
    expect(errors).toHaveLength(1);
  });
});

describe("purgeDisconnectedKeys", () => {
  it("keeps a disconnected account's keys while its refund is requested", async () => {
    await requestedRefund();
    await t.db.update(shopPaymentAccounts).set({ status: "disconnected" });
    await t.db.update(orders).set({ status: "cancelled", paymentExpiresAt: t0 });
    expect(await purgeDisconnectedKeys(t.db, at(8 * 24))).toBe(0);
    expect(await sweep(at(8 * 24))).toBe(1);
    expect(await purgeDisconnectedKeys(t.db, at(8 * 24))).toBe(1);
  });
});
