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
import { createJobs, shouldRun } from "../runner.js";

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

describe("the shop access backfill job", () => {
  const couriers = { sync: async () => undefined, cancelComing: async () => "none" as const };
  const member = (user_id: string) => ({
    user_id,
    name: user_id,
    email: `${user_id}@x.com`,
    roles: [],
    active: true,
    can_reset_password: true,
  });

  it("marks members org-wide while enforcement is off, and logs the lines", async () => {
    const t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    const info = vi.fn();
    const log = { info, warn: vi.fn(), error: vi.fn() };
    const jobs = createJobs({
      db: t.db,
      notifier: createConsoleSender(),
      log,
      couriers,
      shopAccess: { enforced: false, auth: { listMembers: async () => [member("u1")] } },
    });
    expect(await jobs.shopAccessBackfill()).toBe(1);
    expect(await t.db.select().from(orgWideMembers)).toHaveLength(1);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ added: 1, already: 0 }),
      "shop access backfill"
    );
    expect(await jobs.shopAccessBackfill()).toBe(0);
  });

  it("does nothing once enforcement is on, or when not configured", async () => {
    const t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    const listMembers = vi.fn(async () => [member("u1")]);
    const on = createJobs({
      db: t.db,
      notifier: createConsoleSender(),
      couriers,
      shopAccess: { enforced: true, auth: { listMembers } },
    });
    expect(await on.shopAccessBackfill()).toBe(0);
    const unset = createJobs({ db: t.db, notifier: createConsoleSender(), couriers });
    expect(await unset.shopAccessBackfill()).toBe(0);
    expect(listMembers).not.toHaveBeenCalled();
    expect(await t.db.select().from(orgWideMembers)).toHaveLength(0);
  });
});
