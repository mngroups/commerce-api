import { eq } from "drizzle-orm";
import { createTestDb } from "../../__tests__/db.js";
import { seedShop, seedSubscription } from "../../__tests__/fixtures.js";
import { SHOP_A } from "../../__tests__/helpers.js";
import {
  orgWideMembers,
  platformInvoices,
  shopSubscriptions,
  shops,
} from "../../db/schema/index.js";
import { billingRepository } from "../../features/billing/repository.js";
import { createConsoleSender } from "../../ports/notifications.js";
import { createJobs, runTick, shouldRun } from "../runner.js";

describe("shouldRun", () => {
  const HOUR = 3600_000;
  it("runs the first time, then at most once per interval", () => {
    expect(shouldRun(null, 1_000, HOUR)).toBe(true);
    expect(shouldRun(1_000, 1_000 + HOUR - 1, HOUR)).toBe(false);
    expect(shouldRun(1_000, 1_000 + HOUR, HOUR)).toBe(true);
  });
});

describe("the billing job", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  const DAY = 24 * 3600_000;

  beforeEach(async () => {
    t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    await t.db.update(shops).set({ createdAt: new Date("2026-01-01T00:00:00Z") });
    await seedSubscription(t.db, SHOP_A, { status: "active" });
    await t.db.insert(platformInvoices).values({
      shopId: SHOP_A,
      period: "2020-01",
      number: "OMZ/2001/0001",
      total: 1000,
      status: "issued",
      issuedAt: new Date(Date.now() - 30 * DAY),
      dueAt: new Date(Date.now() - 10 * DAY),
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await t.close();
  });

  const subStatus = async () =>
    (await t.db.select().from(shopSubscriptions).where(eq(shopSubscriptions.shopId, SHOP_A)))[0]!
      .status;

  it("logs a shop whose draft failed and still applies the overdue rules", async () => {
    vi.spyOn(billingRepository, "mallFeeNet").mockRejectedValueOnce(new Error("boom"));
    const log = { warn: vi.fn(), error: vi.fn() };
    const jobs = createJobs({
      db: t.db,
      notifier: createConsoleSender(),
      log,
      couriers: { sync: async () => undefined, cancelComing: async () => "none" as const },
    });
    await jobs.billing();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ shopId: SHOP_A }),
      "billing draft failed"
    );
    expect(await subStatus()).toBe("past_due");
  });

  it("applies the overdue rules even when drafting fails outright", async () => {
    vi.spyOn(billingRepository, "billable").mockRejectedValueOnce(new Error("down"));
    const log = { warn: vi.fn(), error: vi.fn() };
    const jobs = createJobs({
      db: t.db,
      notifier: createConsoleSender(),
      log,
      couriers: { sync: async () => undefined, cancelComing: async () => "none" as const },
    });
    await jobs.billing();
    expect(log.error).toHaveBeenCalledWith(expect.anything(), "billing drafts failed");
    expect(await subStatus()).toBe("past_due");
  });
});

describe("the shop access tidy job", () => {
  const couriers = { sync: async () => undefined, cancelComing: async () => "none" as const };
  const owner = {
    user_id: "user-1",
    name: "Budi",
    email: "budi@x.com",
    roles: [{ id: "r1", name: "Pemilik Toko" }],
    active: true,
    can_reset_password: true,
  };

  it("narrows an org-wide owner, logs who, and does nothing the next time", async () => {
    const t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    const info = vi.fn();
    const jobs = createJobs({
      db: t.db,
      notifier: createConsoleSender(),
      log: { info, warn: vi.fn(), error: vi.fn() },
      couriers,
      shopAccess: { auth: { listMembers: async () => [owner] } },
    });
    expect(await jobs.shopAccessTidy()).toBe(1);
    expect(info).toHaveBeenCalledWith(
      { narrowed: [{ orgId: SHOP_A, userId: "user-1" }], withoutShop: [] },
      "shop access tidy"
    );
    expect(await t.db.select().from(orgWideMembers)).toEqual([]);
    expect(await jobs.shopAccessTidy()).toBe(0);
    await t.close();
  });

  it("does nothing in a single-shop deployment, or when not configured", async () => {
    const t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    const listMembers = vi.fn(async () => [owner]);
    const base = { db: t.db, notifier: createConsoleSender(), couriers };
    const single = createJobs({
      ...base,
      shopAccess: { auth: { listMembers }, singleShopId: SHOP_A },
    });
    expect(await single.shopAccessTidy()).toBe(0);
    expect(await createJobs(base).shopAccessTidy()).toBe(0);
    expect(listMembers).not.toHaveBeenCalled();
    expect(await t.db.select().from(orgWideMembers)).toHaveLength(1);
    await t.close();
  });
});

describe("the 15-minute tick", () => {
  const parts = (order: string[]) => ({
    sweep: async () => order.push("sweep"),
    outbox: async () => order.push("outbox"),
    shipments: async () => order.push("shipments"),
  });

  it("sweeps first, so the refunds and mails it queues leave in the same run", async () => {
    const order: string[] = [];
    expect(await runTick(parts(order))).toBe(1 + 2 + 3);
    expect(order).toEqual(["sweep", "outbox", "shipments"]);
  });

  it("runs the other jobs when one fails, then reports the failure", async () => {
    const order: string[] = [];
    const log = { error: vi.fn() };
    const boom = new Error("boom");
    const run = runTick({ ...parts(order), sweep: () => Promise.reject(boom) }, log);
    await expect(run).rejects.toThrow("sweep");
    expect(order).toEqual(["outbox", "shipments"]);
    expect(log.error).toHaveBeenCalledWith({ err: boom, job: "sweep" }, "scheduled job failed");
  });
});
