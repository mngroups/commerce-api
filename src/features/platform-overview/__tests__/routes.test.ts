import { eq } from "drizzle-orm";
import { SUSPENDED, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import {
  orgWideMembers,
  type PlanCode,
  platformInvoices,
  type SubscriptionStatus,
  shopAccess,
  shopSubscriptions,
  shops,
} from "../../../db/schema/index.js";
import { type AuthService, AuthServiceError } from "../../../integrations/auth-service.js";
import { createPlatformOverviewService } from "../service.js";

const auth = { listMembers: vi.fn<AuthService["listMembers"]>() };
const h = setupApp({}, { authService: auth as unknown as AuthService });

/** 15 December 2026, 10.00 WIB. */
const NOW = new Date("2026-12-15T03:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const id = (n: string) => `00000000-0000-4000-8000-0000000000${n}`;
const ORG = id("f0");
const OWNER_OF = [{ id: id("c1"), name: "Pemilik Toko" }];
const person = (user_id: string, roles: { id: string; name: string }[] = []) => ({
  user_id,
  name: user_id,
  email: `${user_id}@x.com`,
  roles,
  active: true,
  can_reset_password: true,
});

async function shop(
  n: string,
  opts: {
    org?: string;
    createdAt?: string;
    plan?: PlanCode;
    status?: SubscriptionStatus;
    endsInDays?: number;
  } = {}
) {
  await seedShop(h().db, id(n), `toko-${n}`);
  await h()
    .db.update(shops)
    .set({
      orgId: opts.org ?? ORG,
      createdAt: new Date(opts.createdAt ?? "2026-10-01T00:00:00Z"),
    })
    .where(eq(shops.id, id(n)));
  if (!opts.plan) return;
  await seedSubscription(h().db, id(n), { plan: opts.plan, status: opts.status ?? "active" });
  if (opts.endsInDays !== undefined) {
    await h()
      .db.update(shopSubscriptions)
      .set({ currentPeriodEnd: new Date(NOW.getTime() + opts.endsInDays * DAY) })
      .where(eq(shopSubscriptions.shopId, id(n)));
  }
}

async function invoice(
  shopId: string,
  number: string,
  total: number,
  dueAt: string,
  status: "draft" | "issued" | "paid" = "issued"
) {
  await h()
    .db.insert(platformInvoices)
    .values({ shopId, period: "2026-11", number, status, total, dueAt: new Date(dueAt) });
}

const get = async (permissions = ["platform.shop:manage"]) =>
  h().app.inject({
    method: "GET",
    url: "/v1/platform/overview",
    headers: await h().as(permissions),
  });
const data = async () => {
  const res = await get();
  expect(res.statusCode).toBe(200);
  return res.json().data;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  auth.listMembers.mockReset();
  auth.listMembers.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("GET /v1/platform/overview", () => {
  it("answers zeros with no shops", async () => {
    expect(await data()).toEqual({
      total_shops: 0,
      shops_by_plan: [],
      new_shops_this_month: 0,
      trials_ending: [],
      overdue_invoices: { count: 0, total: 0 },
      shops_without_owner: [],
    });
    expect(auth.listMembers).not.toHaveBeenCalled();
  });

  it("counts shops per current plan and status", async () => {
    await shop("01", { plan: "mulai" });
    await shop("02", { plan: "mulai" });
    await shop("03", { plan: "mulai", status: "past_due" });
    await shop("04", { plan: "multichannel", status: "trial" });
    await shop("05", { plan: "tumbuh", status: "cancelled" });
    await shop("06");
    const body = await data();
    expect(body.total_shops).toBe(6);
    expect(body.shops_by_plan).toEqual([
      { plan_code: "mulai", status: "active", count: 2 },
      { plan_code: "mulai", status: "past_due", count: 1 },
      { plan_code: "multichannel", status: "trial", count: 1 },
    ]);
  });

  it("counts shops created in the current Asia/Jakarta month", async () => {
    await shop("01", { createdAt: "2026-11-30T17:30:00Z" });
    await shop("02", { createdAt: "2026-11-30T16:30:00Z" });
    await shop("03", { createdAt: "2026-12-14T00:00:00Z" });
    expect((await data()).new_shops_this_month).toBe(2);
  });

  it("lists trials ending within 7 days, soonest first", async () => {
    await shop("01", { plan: "tumbuh", status: "trial", endsInDays: 7 });
    await shop("02", { plan: "mulai", status: "trial", endsInDays: 2 });
    await shop("03", { plan: "mulai", status: "trial", endsInDays: 8 });
    await shop("04", { plan: "mulai", status: "active", endsInDays: 2 });
    await shop("05", { plan: "mulai", status: "trial", endsInDays: -1 });
    expect((await data()).trials_ending).toEqual([
      {
        id: id("02"),
        name: "Toko toko-02",
        plan_code: "mulai",
        period_end: "2026-12-17T03:00:00.000Z",
      },
      {
        id: id("01"),
        name: "Toko toko-01",
        plan_code: "tumbuh",
        period_end: "2026-12-22T03:00:00.000Z",
      },
    ]);
  });

  it("sums the overdue invoices in rupiah", async () => {
    await shop("01");
    await shop("02");
    await shop("03");
    await invoice(id("01"), "OMZ/2611/0001", 149_000, "2026-12-01T00:00:00Z");
    await invoice(id("02"), "OMZ/2611/0002", 299_500, "2026-12-14T00:00:00Z");
    await invoice(id("03"), "OMZ/2611/0003", 1_000, "2026-12-20T00:00:00Z");
    await shop("04");
    await invoice(id("04"), "OMZ/2611/0004", 5_000, "2026-12-01T00:00:00Z", "paid");
    expect((await data()).overdue_invoices).toEqual({ count: 2, total: 448_500 });
  });

  it("lists shops with no restricted Pemilik Toko holder", async () => {
    await shop("01");
    await shop("02");
    await shop("03");
    await shop("04");
    auth.listMembers.mockResolvedValue([
      person("owner", OWNER_OF),
      person("staf"),
      person("wide", OWNER_OF),
    ]);
    await h()
      .db.insert(shopAccess)
      .values([
        { orgId: ORG, userId: "owner", shopId: id("01") },
        { orgId: ORG, userId: "staf", shopId: id("02") },
        { orgId: ORG, userId: "wide", shopId: id("03") },
      ]);
    await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "wide" });
    expect((await data()).shops_without_owner).toEqual([
      { id: id("02"), name: "Toko toko-02" },
      { id: id("03"), name: "Toko toko-03" },
      { id: id("04"), name: "Toko toko-04" },
    ]);
    expect(auth.listMembers).toHaveBeenCalledTimes(1);
    expect(auth.listMembers).toHaveBeenCalledWith(ORG);
  });

  it("leaves a shop an operator closed out of the work to do, not one closed as overdue", async () => {
    const trial = { plan: "mulai", status: "trial", endsInDays: 2 } as const;
    await shop("01", trial);
    await shop("02", trial);
    const close = (n: string, suspendedReason: "operator" | "overdue") =>
      h()
        .db.update(shops)
        .set({ ...SUSPENDED, suspendedReason })
        .where(eq(shops.id, id(n)));
    await close("01", "operator");
    await close("02", "overdue");
    const body = await data();
    expect(body.trials_ending.map((t: { id: string }) => t.id)).toEqual([id("02")]);
    expect(body.shops_without_owner).toEqual([{ id: id("02"), name: "Toko toko-02" }]);
    expect(body.shops_by_plan).toEqual([{ plan_code: "mulai", status: "trial", count: 2 }]);
    expect(body.total_shops).toBe(2);
  });

  it("skips the shops of an org auth does not know", async () => {
    await shop("01", { org: id("e0") });
    await shop("02");
    auth.listMembers.mockImplementation(async (orgId) => {
      if (orgId === id("e0")) throw new AuthServiceError("unknown org", { status: 404 });
      return [];
    });
    expect((await data()).shops_without_owner).toEqual([{ id: id("02"), name: "Toko toko-02" }]);
  });

  it("answers null owners, and everything else, when auth is down", async () => {
    await shop("01", { org: id("e0"), plan: "mulai" });
    await shop("02");
    auth.listMembers.mockImplementation(async (orgId) => {
      if (orgId === ORG) throw new AuthServiceError("boom", { status: 503 });
      return [];
    });
    const body = await data();
    expect(body.shops_without_owner).toBeNull();
    expect(body.total_shops).toBe(2);
    expect(body.shops_by_plan).toEqual([{ plan_code: "mulai", status: "active", count: 1 }]);
  });

  it("answers null owners when no auth is configured", async () => {
    await shop("01");
    const overview = await createPlatformOverviewService(h().db).get();
    expect(overview.shops_without_owner).toBeNull();
    expect(overview.total_shops).toBe(1);
  });

  it("refuses a caller without platform.shop:manage", async () => {
    const res = await get(["shop.order:view"]);
    expect(res.statusCode).toBe(403);
    expect(auth.listMembers).not.toHaveBeenCalled();
  });
});
