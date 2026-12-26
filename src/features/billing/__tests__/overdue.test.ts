import { eq } from "drizzle-orm";
import { SUSPENDED, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import type { Db } from "../../../db/client.js";
import {
  outbox,
  type PlatformInvoiceRow,
  platformInvoices,
  shopStatusEvents,
  shopSubscriptions,
  shops,
} from "../../../db/schema/index.js";
import { withSystem } from "../../../db/with-shop.js";
import { isMallEligible } from "../../plans/eligibility.js";
import { setShopStatus } from "../../shops/status.js";
import { applyOverdue, attentionOf } from "../overdue.js";

const h = setupApp();
const DAY = 24 * 3600_000;
const NOW = new Date("2027-01-20T03:00:00Z");

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
});

async function invoice(daysPastDue: number, status: PlatformInvoiceRow["status"] = "issued") {
  const [inv] = await h()
    .db.insert(platformInvoices)
    .values({
      shopId: SHOP_A,
      period: "2026-12",
      number: "OMZ/2612/0001",
      total: 549_000,
      status,
      issuedAt: new Date(NOW.getTime() - (daysPastDue + 14) * DAY),
      dueAt: new Date(NOW.getTime() - daysPastDue * DAY),
    })
    .returning();
  return inv!;
}
const subStatus = async (id: string) =>
  (await h().db.select().from(shopSubscriptions).where(eq(shopSubscriptions.id, id)))[0]!.status;
const shopStatus = async () =>
  (await h().db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]!.status;

const reopen = (tx: Db, now: Date) =>
  setShopStatus(tx, {
    shopId: SHOP_A,
    status: "active",
    reason: null,
    actorUserId: null,
    now,
  });
const shopRow = async () => (await h().db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]!;
const configEvents = () =>
  h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));

describe("applyOverdue", () => {
  it("suspends with reason overdue and records an event", async () => {
    await invoice(31);
    await applyOverdue(h().db, NOW, () => NOW);
    expect(await shopRow()).toMatchObject({ suspendedReason: "overdue", suspendedAt: NOW });
    expect(await h().db.select().from(shopStatusEvents)).toMatchObject([
      { shopId: SHOP_A, status: "suspended", reason: "overdue", at: NOW, actorUserId: null },
    ]);
    expect(await configEvents()).toMatchObject([{ shopId: SHOP_A, payload: { tags: ["config"] } }]);
  });

  it("leaves an operator-closed shop as it is, with no event", async () => {
    // system: test closes the shop the way an operator does.
    await withSystem(h().db, (tx) =>
      setShopStatus(tx, {
        shopId: SHOP_A,
        status: "suspended",
        reason: "operator",
        actorUserId: null,
        now: NOW,
      })
    );
    await invoice(31);
    expect(await applyOverdue(h().db, NOW)).toMatchObject({ suspended: 0 });
    expect(await shopRow()).toMatchObject({ suspendedReason: "operator" });
    expect(await h().db.select().from(shopStatusEvents)).toHaveLength(1);
    expect(await configEvents()).toHaveLength(1);
  });

  it("operator lift survives the next overdue run", async () => {
    await invoice(31);
    await applyOverdue(h().db, NOW);
    // system: test reopens the shop the way an operator does.
    await withSystem(h().db, (tx) => reopen(tx, NOW));
    expect(await applyOverdue(h().db, new Date(NOW.getTime() + DAY))).toMatchObject({
      suspended: 0,
    });
    expect(await shopStatus()).toBe("active");
  });

  it("leaves an invoice 6 days past due alone", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "active" });
    await invoice(6);
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 0, suspended: 0 });
    expect(await subStatus(sub.id)).toBe("active");
  });

  it("moves the subscription to past_due 8 days after the due date", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "active" });
    await invoice(8);
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 1, suspended: 0 });
    expect(await subStatus(sub.id)).toBe("past_due");
    expect(await shopStatus()).toBe("active");
  });

  it("suspends the shop at 31 days, off the mall; a second run changes nothing", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "trial" });
    await invoice(31);
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 1, suspended: 1 });
    expect(await subStatus(sub.id)).toBe("past_due");
    expect(await shopStatus()).toBe("suspended");
    // system: test reads eligibility across the RLS boundary.
    expect(await withSystem(h().db, (tx) => isMallEligible(tx, SHOP_A))).toBe(false);
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 0, suspended: 0 });
  });

  it("an operator lift sticks while the same invoice stays overdue", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "active" });
    await invoice(31);
    await applyOverdue(h().db, NOW);
    await h()
      .db.update(shopSubscriptions)
      .set({ status: "active" })
      .where(eq(shopSubscriptions.id, sub.id));
    // system: test reopens the shop the way an operator does.
    await withSystem(h().db, (tx) => reopen(tx, NOW));
    expect(await applyOverdue(h().db, new Date(NOW.getTime() + DAY))).toEqual({
      pastDue: 0,
      suspended: 0,
    });
    expect(await subStatus(sub.id)).toBe("active");
    expect(await shopStatus()).toBe("active");
  });

  it("past_due at 8 days, then suspension at 31 days of the same invoice", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "active" });
    await invoice(8);
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 1, suspended: 0 });
    expect(await applyOverdue(h().db, new Date(NOW.getTime() + 23 * DAY))).toEqual({
      pastDue: 0,
      suspended: 1,
    });
    expect(await subStatus(sub.id)).toBe("past_due");
  });

  it("never acts on a paid or void invoice", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "active" });
    await invoice(40, "paid");
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 0, suspended: 0 });
    expect(await subStatus(sub.id)).toBe("active");
    expect(await shopStatus()).toBe("active");
  });
});

describe("GET /v1/platform/billing/attention", () => {
  it("lists ended trials and overdue invoices with days overdue", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "trial" });
    const ended = new Date(Date.now() - 2 * DAY);
    await h()
      .db.update(shopSubscriptions)
      .set({ currentPeriodEnd: ended })
      .where(eq(shopSubscriptions.id, sub.id));
    const [inv] = await h()
      .db.insert(platformInvoices)
      .values({
        shopId: SHOP_A,
        period: "2026-11",
        number: "OMZ/2611/0001",
        total: 549_000,
        status: "issued",
        issuedAt: new Date(Date.now() - 20 * DAY),
        dueAt: new Date(Date.now() - 3 * DAY - 3600_000),
      })
      .returning();

    const res = await h().app.inject({
      url: "/v1/platform/billing/attention",
      headers: await h().as(["platform.billing:manage"]),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.trials_ended).toEqual([
      {
        shop_id: SHOP_A,
        shop_name: "Toko toko-a",
        plan_code: "tumbuh",
        trial_ended_at: ended.toISOString(),
      },
    ]);
    expect(data.overdue).toEqual([
      {
        invoice_id: inv!.id,
        kind: "monthly",
        number: "OMZ/2611/0001",
        shop_id: SHOP_A,
        shop_name: "Toko toko-a",
        total: 549_000,
        due_at: inv!.dueAt!.toISOString(),
        days_overdue: 3,
      },
    ]);
  });

  it("lists the ended trial of an overdue shop, not of one an operator closed", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "trial" });
    await h()
      .db.update(shopSubscriptions)
      .set({ currentPeriodEnd: new Date(Date.now() - DAY) })
      .where(eq(shopSubscriptions.id, sub.id));
    const endedWhen = async (suspendedReason: "operator" | "overdue") => {
      await h()
        .db.update(shops)
        .set({ ...SUSPENDED, suspendedReason });
      return (await attentionOf(h().db, new Date())).trials_ended.map((t) => t.shop_id);
    };
    expect(await endedWhen("overdue")).toEqual([SHOP_A]);
    expect(await endedWhen("operator")).toEqual([]);
  });

  it("needs platform.billing:manage", async () => {
    const res = await h().app.inject({
      url: "/v1/platform/billing/attention",
      headers: await h().as(["shop.billing:view"]),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("add-on invoices and the overdue rules", () => {
  async function addonInvoice(daysPastDue: number, base = NOW) {
    const [inv] = await h()
      .db.insert(platformInvoices)
      .values({
        shopId: SHOP_A,
        period: "2026-12",
        number: "OMZ/2612/0050",
        kind: "addon",
        total: 750_000,
        status: "issued",
        issuedAt: new Date(base.getTime() - (daysPastDue + 7) * DAY),
        dueAt: new Date(base.getTime() - daysPastDue * DAY),
      })
      .returning();
    return inv!;
  }

  it("an add-on invoice 40 days past due marks nothing past_due or suspended", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "active" });
    await addonInvoice(40);
    expect(await applyOverdue(h().db, NOW)).toEqual({ pastDue: 0, suspended: 0 });
    expect(await subStatus(sub.id)).toBe("active");
    expect(await shopStatus()).toBe("active");
  });

  it("the attention list leaves add-on invoices out", async () => {
    // The route reads the clock itself.
    await addonInvoice(10, new Date());
    const res = await h().app.inject({
      url: "/v1/platform/billing/attention",
      headers: await h().as(["platform:all"]),
    });
    expect(res.json().data.overdue).toEqual([]);
  });

  it("paying the overdue monthly invoice lifts past_due though an add-on invoice is unpaid", async () => {
    const sub = await seedSubscription(h().db, SHOP_A, { status: "active" });
    const monthly = await invoice(8);
    await addonInvoice(20);
    await applyOverdue(h().db, NOW);
    expect(await subStatus(sub.id)).toBe("past_due");
    const { applyBillingEvent } = await import("../paid.js");
    await applyBillingEvent(
      h().db,
      { payableId: monthly.id, externalRef: "x1", status: "paid", amount: 549_000 },
      {},
      NOW,
      { provider: "xendit" }
    );
    // Lifted back to trial: this subscription was never activated.
    expect(await subStatus(sub.id)).not.toBe("past_due");
  });
});
