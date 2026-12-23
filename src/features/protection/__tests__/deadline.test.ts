import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  markTrial,
  seedOrder,
  seedProduct,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  ledgerEntries,
  orderLines,
  orderRefunds,
  orders,
  outbox,
  shipmentOrders,
  shipments,
  shops,
  variants,
} from "../../../db/schema/index.js";
import { drainOutbox } from "../../../jobs/outbox.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import type { PaymentGateway } from "../../../ports/payment.js";
import { insertAccount } from "../../payments/accounts.js";
import { createRefundHandler } from "../../refunds/service.js";
import { cancelLateOrders, remindShipDeadlines } from "../deadline.js";

const KEY = randomBytes(32).toString("base64");
const box = createSecretBox(KEY);
const refundCalls: { refundId: string }[] = [];
const gateway = {
  method: "midtrans",
  refund: async (_c: unknown, p: { refundId: string }) => {
    refundCalls.push(p);
    return { status: "succeeded", gatewayRef: p.refundId };
  },
} as unknown as PaymentGateway;
const h = setupApp({ PAYMENT_CREDENTIALS_KEY: KEY }, { gateways: { midtrans: gateway } });
const MANAGE = ["shop.order:view", "shop.order:manage"];

const H = 3_600_000;
const T0 = new Date("2026-12-23T00:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
let cancelled: string[] = [];
let courierAnswer: "cancelled" | "none" | "picked" = "cancelled";
const deps = {
  couriers: {
    cancelComing: async (_s: string, id: string) => {
      cancelled.push(id);
      return courierAnswer;
    },
  },
};
let variantId = "";
let accountId = "";

beforeEach(async () => {
  cancelled = [];
  courierAnswer = "cancelled";
  refundCalls.length = 0;
  await seedShop(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_A);
  await markTrial(h().db, SHOP_A);
  await h().db.update(shops).set({ billingEmail: "s@x.com" }).where(eq(shops.id, SHOP_A));
  variantId = (await seedProduct(h().db, SHOP_A, { onHand: 5, price: 50000 })).variant.id;
  accountId = (
    await insertAccount(h().db, {
      shopId: SHOP_A,
      provider: "midtrans",
      credentialsEnc: box.seal(JSON.stringify({ server_key: "k" })),
    })
  ).id;
});

let n = 0;
async function paid(over: Partial<typeof orders.$inferInsert> = {}) {
  n += 1;
  const base = await seedOrder(h().db, SHOP_A, `OMZ-${n}`);
  await h().db.insert(orderLines).values({
    orderId: base.id,
    shopId: SHOP_A,
    variantId,
    productName: "Kaos",
    variantLabel: "M",
    sku: "kaos-m",
    unitPrice: 50000,
    qty: 1,
    weightGrams: 200,
    lineTotal: 50000,
  });
  await h()
    .db.update(orders)
    .set({
      status: "paid",
      total: 50000,
      subtotal: 50000,
      paymentMethod: "midtrans",
      paymentChannel: "gopay",
      paymentAccountId: accountId,
      paymentRef: `OMZ-${n}`,
      buyerProtected: true,
      paidAt: T0,
      shipDeadlineAt: at(72 * H),
      ...over,
    })
    .where(eq(orders.id, base.id));
  return base.id;
}
async function book(orderId: string, status: "pending" | "picked_up" = "pending") {
  const [s] = await h()
    .db.insert(shipments)
    .values({
      operatorShopId: SHOP_A,
      providerKind: "aggregator",
      provider: "jne",
      service: "reg",
      status,
    })
    .returning();
  await h().db.insert(shipmentOrders).values({ shipmentId: s!.id, orderId, shopId: SHOP_A });
}
const order = async (id: string) =>
  (await h().db.select().from(orders).where(eq(orders.id, id)))[0]!;
const shop = async () => (await h().db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]!;
const refundRows = () => h().db.select().from(orderRefunds);
const ledger = async () =>
  (await h().db.select().from(ledgerEntries).where(eq(ledgerEntries.type, "refund"))).length;
const drain = async () => {
  const handlers = {
    "order.refund": createRefundHandler({ gateways: { midtrans: gateway }, box }),
  };
  await drainOutbox(h().db, handlers);
  await drainOutbox(h().db, handlers);
};

it("an order with a courier already moving is never cancelled", async () => {
  const id = await paid({ status: "shipped" });
  await book(id, "picked_up");
  expect((await cancelLateOrders(h().db, deps, at(73 * H))).cancelled).toBe(0);
  expect((await order(id)).status).toBe("shipped");
});

it("a late courier webhook cannot revive a cancelled order", async () => {
  const id = await paid();
  await cancelLateOrders(h().db, deps, at(73 * H));
  expect((await order(id)).status).toBe("cancelled");
  expect((await cancelLateOrders(h().db, deps, at(74 * H))).cancelled).toBe(0);
  expect((await order(id)).status).toBe("cancelled");
});

it("a pending courier extends once by 48 hours, then is cancelled with the order", async () => {
  const id = await paid();
  await book(id);
  expect((await cancelLateOrders(h().db, deps, at(73 * H))).extended).toBe(1);
  expect((await order(id)).shipDeadlineAt).toEqual(at(120 * H));
  expect((await cancelLateOrders(h().db, deps, at(100 * H))).cancelled).toBe(0);
  courierAnswer = "cancelled";
  // the cancelled courier leaves the shipment failed
  await h().db.update(shipments).set({ status: "failed" });
  expect((await cancelLateOrders(h().db, deps, at(121 * H))).cancelled).toBe(1);
});

it("calls the courier cancel after the extension is spent, and skips when picked", async () => {
  const id = await paid({ shipDeadlineExtendedAt: at(73 * H), shipDeadlineAt: at(120 * H) });
  await book(id);
  courierAnswer = "picked";
  expect(await cancelLateOrders(h().db, deps, at(121 * H))).toEqual({
    cancelled: 0,
    extended: 0,
    listed: 0,
  });
  expect(cancelled).toEqual([id]);
  expect((await order(id)).status).toBe("paid");
});

it("does not cancel when a courier is still coming after the cancel attempt", async () => {
  const id = await paid({ shipDeadlineExtendedAt: at(73 * H), shipDeadlineAt: at(120 * H) });
  await book(id);
  courierAnswer = "none";
  expect((await cancelLateOrders(h().db, deps, at(121 * H))).cancelled).toBe(0);
  expect((await order(id)).status).toBe("paid");
});

it("two sweeps refund once", async () => {
  await paid();
  await Promise.all([
    cancelLateOrders(h().db, deps, at(73 * H)),
    cancelLateOrders(h().db, deps, at(73 * H)),
  ]);
  await drain();
  expect(await refundRows()).toHaveLength(1);
  expect(refundCalls).toHaveLength(1);
  expect(await ledger()).toBe(1);
});

it("a sweep racing the seller's own cancel refunds once", async () => {
  const id = await paid();
  await Promise.allSettled([
    cancelLateOrders(h().db, deps, at(73 * H)),
    h().app.inject({
      method: "POST",
      url: `/v1/orders/${id}/cancel`,
      headers: await h().as(MANAGE),
      payload: { refunded: true, reason: "x" },
    }),
  ]);
  await drain();
  expect(await refundRows()).toHaveLength(1);
  expect(refundCalls).toHaveLength(1);
  expect(await ledger()).toBe(1);
});

it("returns the stock", async () => {
  await paid();
  await h().db.update(variants).set({ onHand: 4 }).where(eq(variants.id, variantId));
  await cancelLateOrders(h().db, deps, at(73 * H));
  const [v] = await h().db.select().from(variants).where(eq(variants.id, variantId));
  expect(v?.onHand).toBe(5);
});

it("an unprotected order is only listed, never cancelled or counted", async () => {
  const id = await paid({ buyerProtected: false });
  await markTrial(h().db, SHOP_A, false);
  expect(await cancelLateOrders(h().db, deps, at(80 * H))).toEqual({
    cancelled: 0,
    extended: 0,
    listed: 1,
  });
  expect((await order(id)).status).toBe("paid");
  expect((await order(id)).deadlineMiss).toBe("missed");
  expect((await shop()).ordersFrozenAt).toBeNull();
});

it("an order paid in trial stays protected after the shop graduates, without freezing it", async () => {
  const a = await paid();
  const b = await paid();
  await markTrial(h().db, SHOP_A, false);
  expect((await cancelLateOrders(h().db, deps, at(80 * H))).cancelled).toBe(2);
  expect((await order(a)).status).toBe("cancelled");
  expect((await order(b)).status).toBe("cancelled");
  expect((await shop()).ordersFrozenAt).toBeNull();
});

it("the second missed deadline in 30 days freezes a trial shop; the first does not", async () => {
  await paid();
  await cancelLateOrders(h().db, deps, at(73 * H));
  expect((await shop()).ordersFrozenAt).toBeNull();
  await paid();
  await cancelLateOrders(h().db, deps, at(74 * H));
  expect((await shop()).ordersFrozenReason).toBe("missed_deadlines");
});

it("mails the buyer and the seller on the automatic cancel", async () => {
  await paid();
  await cancelLateOrders(h().db, deps, at(73 * H));
  const rows = JSON.stringify(await h().db.select().from(outbox));
  expect(rows).toContain("dibatalkan otomatis");
  expect(rows).toContain("Toko tidak mengirim pesananmu dalam 3 hari");
});

it("reminds the seller once, 24 hours before the deadline", async () => {
  await paid();
  expect(await remindShipDeadlines(h().db, at(40 * H))).toBe(0);
  expect(await remindShipDeadlines(h().db, at(49 * H))).toBe(1);
  expect(await remindShipDeadlines(h().db, at(50 * H))).toBe(0);
  expect(JSON.stringify(await h().db.select().from(outbox))).toContain("Pengingat: kirim pesanan");
});
