import { eq } from "drizzle-orm";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { bearer, SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { platformInvoices, shopSubscriptions, shops } from "../../../db/schema/index.js";

const SECRET = "reports-test-secret-0123456789-0123456789";
const URL = "/internal/reports/platform";

describe("GET /internal/reports/platform", () => {
  const h = setupApp({ REPORTS_SECRET: SECRET });
  const report = (secret: string | null = SECRET) =>
    h().app.inject({ url: URL, headers: secret === null ? {} : bearer(secret) });

  async function seedInvoice(
    shopId: string,
    period: string,
    status: "draft" | "issued" | "paid" | "void",
    kind: "monthly" | "addon" | "upfront" = "monthly"
  ) {
    await h()
      .db.insert(platformInvoices)
      .values({
        shopId,
        period,
        kind,
        number: `OMZ/${shopId.slice(-1)}/${period}/${kind === "monthly" ? status : `${status.slice(0, 4)}/${kind[0]}`}`,
        status,
        total: 150_000,
        issuedAt: new Date("2026-12-01T03:00:00Z"),
        dueAt: new Date("2026-12-08T03:00:00Z"),
        paidAt: status === "paid" ? new Date("2026-12-05T03:00:00Z") : null,
      });
  }

  beforeEach(async () => {
    await seedShop(h().db, SHOP_A);
    await seedShop(h().db, SHOP_B);
  });

  it("401s without or with a wrong bearer, including the cron secret and an operator", async () => {
    expect((await report(null)).statusCode).toBe(401);
    expect((await report("wrong")).statusCode).toBe(401);
    expect((await report("test-cron-secret-0001")).statusCode).toBe(401);
    const operator = await h().as(["platform:all"]);
    expect((await h().app.inject({ url: URL, headers: operator })).statusCode).toBe(401);
  });

  it("leaves out demo shops and their invoices", async () => {
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_B));
    await seedInvoice(SHOP_A, "2026-11", "paid");
    await seedInvoice(SHOP_B, "2026-11", "paid");
    const res = await report();
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.schema_version).toBe(1);
    expect(data.shops.map((s: { id: string }) => s.id)).toEqual([SHOP_A]);
    expect(data.platform_invoices).toEqual([
      {
        id: expect.any(String),
        shop_id: SHOP_A,
        number: "OMZ/a/2026-11/paid",
        period: "2026-11",
        kind: "monthly",
        status: "paid",
        total: 150_000,
        issued_at: "2026-12-01T03:00:00.000Z",
        due_at: "2026-12-08T03:00:00.000Z",
        paid_at: "2026-12-05T03:00:00.000Z",
      },
    ]);
  });

  it("tags each invoice with its kind, so add-ons and setup can be told apart", async () => {
    await seedInvoice(SHOP_A, "2026-12", "issued");
    await seedInvoice(SHOP_A, "2026-12", "paid", "addon");
    await seedInvoice(SHOP_A, "2026-12", "paid", "upfront");
    const { data } = (await report()).json();
    expect(
      data.platform_invoices.map((i: { number: string; kind: string }) => [i.number, i.kind])
    ).toEqual([
      ["OMZ/a/2026-12/issued", "monthly"],
      ["OMZ/a/2026-12/paid/a", "addon"],
      ["OMZ/a/2026-12/paid/u", "upfront"],
    ]);
  });

  it("leaves out sandbox shops (mode uji) and their invoices", async () => {
    await h().db.update(shops).set({ isSandbox: true }).where(eq(shops.id, SHOP_B));
    await seedInvoice(SHOP_A, "2026-11", "paid");
    await seedInvoice(SHOP_B, "2026-11", "paid");
    const { data } = (await report()).json();
    expect(data.shops.map((s: { id: string }) => s.id)).toEqual([SHOP_A]);
    expect(data.platform_invoices.map((i: { shop_id: string }) => i.shop_id)).toEqual([SHOP_A]);
  });

  it("sends a sandbox shop's setup invoices, not the shop or its other invoices", async () => {
    await h().db.update(shops).set({ isSandbox: true }).where(eq(shops.id, SHOP_B));
    await seedInvoice(SHOP_B, "2026-10", "draft", "upfront");
    await seedInvoice(SHOP_B, "2026-10", "void", "upfront");
    await seedInvoice(SHOP_B, "2026-11", "issued", "upfront");
    await seedInvoice(SHOP_B, "2026-11", "paid", "upfront");
    await seedInvoice(SHOP_B, "2026-11", "paid", "addon");
    await seedInvoice(SHOP_B, "2026-11", "paid");
    const sent = async () => {
      const { data } = (await report()).json();
      expect(data.shops.map((s: { id: string }) => s.id)).toEqual([SHOP_A]);
      return data.platform_invoices.map((i: { number: string }) => i.number);
    };
    expect(await sent()).toEqual(["OMZ/b/2026-11/issu/u", "OMZ/b/2026-11/paid/u"]);
    // The demo shop stays out completely.
    await h().db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_B));
    expect(await sent()).toEqual([]);
  });

  it("leaves out draft and void invoices", async () => {
    await seedInvoice(SHOP_A, "2026-10", "void");
    await seedInvoice(SHOP_A, "2026-11", "issued");
    await seedInvoice(SHOP_A, "2026-12", "draft");
    const { data } = (await report()).json();
    expect(data.platform_invoices.map((i: { status: string }) => i.status)).toEqual(["issued"]);
  });

  it("a shop without a current subscription has subscription null", async () => {
    await seedSubscription(h().db, SHOP_A, { status: "cancelled" });
    const { data } = (await report()).json();
    expect(data.shops).toHaveLength(2);
    expect(data.shops[0].subscription).toBeNull();
  });

  it("reports a shop that is still being set up as such", async () => {
    await seedSubscription(h().db, SHOP_A, { status: "setup" });
    const { data } = (await report()).json();
    expect(data.shops[0].subscription).toMatchObject({ status: "setup", activated_at: null });
  });

  it("a never-activated past_due shop keeps activated_at null", async () => {
    await seedSubscription(h().db, SHOP_A, { status: "past_due" });
    const active = await seedSubscription(h().db, SHOP_B, { status: "active" });
    await h()
      .db.update(shopSubscriptions)
      .set({ activatedAt: new Date("2026-11-20T00:00:00Z") })
      .where(eq(shopSubscriptions.id, active.id));
    const { data } = (await report()).json();
    const byId = new Map(
      data.shops.map((s: { id: string; subscription: object }) => [s.id, s.subscription])
    );
    expect(byId.get(SHOP_A)).toEqual({
      plan_code: "tumbuh",
      status: "past_due",
      monthly_price: expect.any(Number),
      period_end: expect.any(String),
      activated_at: null,
    });
    expect(byId.get(SHOP_B)).toMatchObject({
      status: "active",
      activated_at: "2026-11-20T00:00:00.000Z",
    });
  });

  it("the platform report uses the agreed price", async () => {
    await seedSubscription(h().db, SHOP_A, { status: "active" });
    await h().db.update(shopSubscriptions).set({ agreedMonthlyPrice: 450_000 });
    const { data } = (await report()).json();
    expect(data.shops[0].subscription.monthly_price).toBe(450_000);
  });

  it("has no personal fields", async () => {
    await h()
      .db.update(shops)
      .set({
        billingEmail: "toko-rahasia@contoh.id",
        bankTransfer: { bank: "BCA", account_number: "998877", account_name: "Budi Rahasia" },
        storefrontRevalidateSecret: "revalidate-rahasia",
      })
      .where(eq(shops.id, SHOP_A));
    const { body, statusCode } = await report();
    expect(statusCode).toBe(200);
    for (const value of ["toko-rahasia", "998877", "Budi Rahasia", "revalidate-rahasia"]) {
      expect(body).not.toContain(value);
    }
  });
});

describe("without REPORTS_SECRET", () => {
  const h = setupApp();
  it("404s", async () => {
    const res = await h().app.inject({ url: URL, headers: bearer(SECRET) });
    expect(res.statusCode).toBe(404);
  });
});
