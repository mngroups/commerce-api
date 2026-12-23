import { createHash, randomBytes } from "node:crypto";
import { REFUND_CONSENT_TEXT, REFUND_CONSENT_VERSION } from "@mono/commerce";
import { eq } from "drizzle-orm";
import {
  markTrial,
  seedConsent,
  seedOrder,
  seedShop,
  seedSubscription,
} from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { orderRefunds, orders, outbox, shopConsents, shops } from "../../../db/schema/index.js";
import { createHandlers } from "../../../jobs/handlers.js";
import { drainOutbox } from "../../../jobs/outbox.js";
import { createSecretBox } from "../../../lib/secret-box.js";
import { hashToken } from "../../../lib/tokens.js";
import type { Notification } from "../../../ports/notifications.js";
import type { PaymentGateway } from "../../../ports/payment.js";
import { confirmPaid } from "../../orders/confirm.js";
import { insertAccount, sealCredentials } from "../../payments/accounts.js";
import { cancelLateOrders } from "../../protection/deadline.js";
import { SUPERSEDED_REFUND_CONSENT_VERSIONS } from "../../protection/rules.js";
import { hasCurrentConsent } from "../service.js";

const KEY = randomBytes(32).toString("base64");
const box = createSecretBox(KEY);
const gateway = {
  method: "midtrans",
  refund: async (_c: unknown, p: { refundId: string }) => ({
    status: "succeeded",
    gatewayRef: p.refundId,
  }),
} as unknown as PaymentGateway;
const h = setupApp(
  { PAYMENT_CREDENTIALS_KEY: KEY, PLATFORM_HOST_SUFFIX: ".omza.mngroup.id" },
  { gateways: { midtrans: gateway } }
);
const MANAGE = ["shop.settings:manage"];
const URL = "/v1/shop/refund-consent";
const HOST = { "x-shop-host": "toko-a.omza.mngroup.id" };

const call = async (method: "GET" | "POST" | "DELETE", payload?: object, perms = MANAGE) =>
  h().app.inject({
    method,
    url: URL,
    headers: await h().as(perms),
    ...(payload ? { payload } : {}),
  });
const accept = (version = REFUND_CONSENT_VERSION) => call("POST", { version });
const storefront = async () => {
  const r = await h().app.inject({ url: "/store/v1/storefront", headers: HOST });
  return r.json().data;
};
const rows = () => h().db.select().from(shopConsents);
let accountId = "";

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedSubscription(h().db, SHOP_A);
  await markTrial(h().db);
  await h().db.update(shops).set({ billingEmail: "s@x.com" }).where(eq(shops.id, SHOP_A));
  accountId = (
    await insertAccount(h().db, {
      shopId: SHOP_A,
      provider: "midtrans",
      credentialsEnc: sealCredentials(box, { secretKey: "Mid-server-a", callbackToken: "cb" }),
      clientKey: "Mid-client-a",
    })
  ).id;
});

describe("refund consent", () => {
  it("a trial shop with a gateway but no consent offers COD only", async () => {
    expect((await storefront()).payment_methods).toEqual([]);
    expect((await call("GET")).json().data).toMatchObject({
      required: true,
      consent: null,
      current: false,
      version: REFUND_CONSENT_VERSION,
    });
  });

  it("accepting the current version turns online payment on", async () => {
    const res = await accept();
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({
      current: true,
      consent: { accepted_by_name: expect.any(String) },
    });
    expect((await storefront()).payment_methods).toEqual(["midtrans"]);
  });

  it("refuses a stale version and a second acceptance of the current one", async () => {
    expect((await accept("2000-01-01")).statusCode).toBe(409);
    expect((await accept()).statusCode).toBe(201);
    expect((await accept()).statusCode).toBe(409);
    expect(await rows()).toHaveLength(1);
  });

  it("stores the text hash, the user and the time, and never edits an accepted row", async () => {
    await accept();
    const [row] = await rows();
    expect(row?.textSha256).toBe(createHash("sha256").update(REFUND_CONSENT_TEXT).digest("hex"));
    expect(row?.acceptedByUserId).toBeTruthy();
    expect(row?.acceptedByName).toBeTruthy();
    expect(row?.acceptedAt).toBeInstanceOf(Date);
    expect((await call("DELETE")).statusCode).toBe(204);
    const [after] = await rows();
    expect(after).toMatchObject({
      id: row?.id,
      version: row?.version,
      textSha256: row?.textSha256,
      acceptedAt: row?.acceptedAt,
      acceptedByName: row?.acceptedByName,
    });
    expect(after?.withdrawnAt).toBeInstanceOf(Date);
    expect(after?.withdrawnByName).toBeTruthy();
    expect((await call("DELETE")).statusCode).toBe(409);
    expect((await storefront()).payment_methods).toEqual([]);
  });

  it("accepting again after a withdrawal adds a row", async () => {
    await accept();
    await call("DELETE");
    expect((await accept()).statusCode).toBe(201);
    expect(await rows()).toHaveLength(2);
  });

  it("an older-version consent stays current; accepting the new text inserts a row", async () => {
    await seedConsent(h().db, SHOP_A, { version: "2020-01-01" });
    expect(await hasCurrentConsent(h().db, SHOP_A)).toBe(true);
    expect((await call("GET")).json().data).toMatchObject({
      current: false,
      consent: { version: "2020-01-01" },
    });
    expect((await storefront()).payment_methods).toEqual(["midtrans"]);
    expect((await accept()).statusCode).toBe(201);
    expect(await rows()).toHaveLength(2);
  });

  it("a superseded version is no longer current", async () => {
    await seedConsent(h().db, SHOP_A, { version: "2020-01-01" });
    SUPERSEDED_REFUND_CONSENT_VERSIONS satisfies readonly string[];
    (SUPERSEDED_REFUND_CONSENT_VERSIONS as string[]).push("2020-01-01");
    try {
      expect(await hasCurrentConsent(h().db, SHOP_A)).toBe(false);
      expect((await call("DELETE")).statusCode).toBe(409);
    } finally {
      (SUPERSEDED_REFUND_CONSENT_VERSIONS as string[]).pop();
    }
  });

  it("a graduated shop is not asked and keeps its payments; a re-trialled shop keeps its consent", async () => {
    await markTrial(h().db, SHOP_A, false);
    expect((await call("GET")).json().data.required).toBe(false);
    expect((await storefront()).payment_methods).toEqual(["midtrans"]);
    await seedConsent(h().db);
    await markTrial(h().db);
    expect((await call("GET")).json().data).toMatchObject({ required: true, current: true });
  });

  it("staff without shop.settings:manage cannot read, accept or withdraw", async () => {
    for (const m of ["GET", "POST", "DELETE"] as const) {
      const res = await call(m, m === "POST" ? { version: REFUND_CONSENT_VERSION } : undefined, [
        "shop.order:view",
      ]);
      expect(res.statusCode).toBe(403);
    }
    expect(await rows()).toHaveLength(0);
  });

  it("after a withdrawal, an order paid earlier is still refunded at its deadline", async () => {
    await accept();
    const T0 = new Date("2026-12-23T00:00:00Z");
    const base = await seedOrder(h().db, SHOP_A, "OMZ-1");
    await h()
      .db.update(orders)
      .set({
        status: "paid",
        total: 50000,
        subtotal: 50000,
        paymentMethod: "midtrans",
        paymentChannel: "gopay",
        paymentAccountId: accountId,
        paymentRef: "OMZ-1",
        buyerProtected: true,
        paidAt: T0,
        shipDeadlineAt: new Date(T0.getTime() + 72 * 3_600_000),
      })
      .where(eq(orders.id, base.id));
    await call("DELETE");
    const deps = { couriers: { cancelComing: async () => "none" as const } };
    const res = await cancelLateOrders(h().db, deps, new Date(T0.getTime() + 73 * 3_600_000));
    expect(res.cancelled).toBe(1);
    const [o] = await h().db.select().from(orders).where(eq(orders.id, base.id));
    expect(o?.status).toBe("cancelled");
    const queued = await h().db.select().from(outbox).where(eq(outbox.topic, "order.refund"));
    expect(queued).toHaveLength(1);
  });

  it("mails billing_email with the full text, version, name and time on accept and withdraw", async () => {
    await accept();
    await call("DELETE");
    const sent: Notification[] = [];
    const handlers = createHandlers({
      db: h().db,
      notifier: { send: async (m) => void sent.push(m) },
      fetch,
    });
    await drainOutbox(h().db, { "shop.consent_changed": handlers["shop.consent_changed"]! });
    expect(sent).toHaveLength(2);
    for (const m of sent) {
      expect(m.to).toBe("s@x.com");
      expect(m.text).toContain(REFUND_CONSENT_VERSION);
      expect(m.text).toContain("Saya dapat menarik persetujuan ini kapan saja");
      expect(m.text).toMatch(/WITA|WIB|WIT/);
    }
    expect(sent[0]?.subject).toContain("disimpan");
    expect(sent[1]?.subject).toContain("ditarik");
  });

  it("without a billing email the event is a no-op", async () => {
    await h().db.update(shops).set({ billingEmail: null }).where(eq(shops.id, SHOP_A));
    await accept();
    const sent: Notification[] = [];
    const handlers = createHandlers({
      db: h().db,
      notifier: { send: async (m) => void sent.push(m) },
      fetch,
    });
    await drainOutbox(h().db, { "shop.consent_changed": handlers["shop.consent_changed"]! });
    expect(sent).toHaveLength(0);
  });

  it("the operator protection view carries the consent state and history", async () => {
    await accept();
    await call("DELETE");
    const res = await h().app.inject({
      url: `/v1/platform/shops/${SHOP_A}/protection`,
      headers: await h().as(["platform:all"]),
    });
    const c = res.json().data.consent;
    expect(c.current).toBe(false);
    expect(c.history).toHaveLength(1);
    expect(c.history[0]).toMatchObject({ version: REFUND_CONSENT_VERSION });
    expect(c.history[0].withdrawn_at).toBeTruthy();
  });

  describe("after a withdrawal", () => {
    const pending = async (over: Partial<typeof orders.$inferInsert> = {}) => {
      const o = await seedOrder(h().db, SHOP_A, "OMZ-9");
      await h()
        .db.update(orders)
        .set({
          statusTokenHash: hashToken("tok"),
          paymentMethod: "midtrans",
          paymentAccountId: accountId,
          total: 50000,
          subtotal: 50000,
          ...over,
        })
        .where(eq(orders.id, o.id));
      return o.id;
    };
    const row = async (id: string) =>
      (await h().db.select().from(orders).where(eq(orders.id, id)))[0]!;

    it("pay now creates no payment link", async () => {
      await accept();
      const id = await pending();
      await call("DELETE");
      const res = await h().app.inject({
        method: "POST",
        url: "/store/v1/orders/tok/pay",
        headers: HOST,
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().message).toBe("Toko ini hanya menerima bayar di tempat (COD)");
      expect((await row(id)).paymentUrl).toBeNull();
    });

    it("an order whose link predates the withdrawal is unprotected but keeps its deadline when paid", async () => {
      await accept();
      const id = await pending({ paymentUrl: "https://pay.test/x" });
      await call("DELETE");
      await confirmPaid(h().db, id, {
        source: "seller",
        actor: "u1",
        now: new Date("2026-12-23T03:00:00Z"),
      });
      const o = await row(id);
      expect(o.status).toBe("paid");
      expect(o.buyerProtected).toBe(false);
      expect(o.shipDeadlineAt).not.toBeNull();
      // Past the deadline the sweep leaves it alone: no cancel, no refund.
      const deps = { couriers: { cancelComing: async () => "none" as const } };
      const late = new Date(o.shipDeadlineAt!.getTime() + 3_600_000);
      expect((await cancelLateOrders(h().db, deps, late)).cancelled).toBe(0);
      expect((await row(id)).status).toBe("paid");
      expect(await h().db.select().from(orderRefunds)).toHaveLength(0);
    });

    it("an order paid while the consent stands is protected with a deadline", async () => {
      await accept();
      const id = await pending({ paymentUrl: "https://pay.test/x" });
      await confirmPaid(h().db, id, {
        source: "seller",
        actor: "u1",
        now: new Date("2026-12-23T03:00:00Z"),
      });
      const o = await row(id);
      expect(o.buyerProtected).toBe(true);
      expect(o.shipDeadlineAt).not.toBeNull();
    });
  });
});
