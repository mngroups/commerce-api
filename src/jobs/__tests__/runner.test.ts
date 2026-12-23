import { eq } from "drizzle-orm";
import { createTestDb } from "../../__tests__/db.js";
import { seedShop, seedSubscription } from "../../__tests__/fixtures.js";
import { SHOP_A } from "../../__tests__/helpers.js";
import { platformInvoices, shopSubscriptions, shops } from "../../db/schema/index.js";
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
