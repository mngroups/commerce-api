import { eq, sql } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { orgWideMembers, outbox, shops } from "../../../db/schema/index.js";
import { type AuthService, AuthServiceError } from "../../../integrations/auth-service.js";
import { createHandlers } from "../../../jobs/handlers.js";
import { createJobs } from "../../../jobs/runner.js";
import { createConsoleSender } from "../../../ports/notifications.js";
import { changeSubscription, createPlatformPlansService, startSubscription } from "../service.js";
import { deliverStaffLimit, orgStaffLimit, queueDailyStaffLimits } from "../staff-limit.js";

const HOUR = 3600_000;
const ORG = "00000000-0000-4000-8000-0000000000f1";
let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
});
afterEach(() => t.close());

const events = () => t.db.select().from(outbox).where(eq(outbox.topic, "staff_limit.changed"));
const start = (planCode: "mulai" | "tumbuh" | "multichannel", syncStaff = true) =>
  startSubscription(t.db, {
    shopId: SHOP_A,
    planCode,
    status: "active",
    override: null,
    actor: "test",
    now: new Date(),
    syncStaff,
  });
const change = (p: { status?: "active" | "cancelled"; override?: number }, syncStaff = true) =>
  changeSubscription(t.db, { shopId: SHOP_A, now: new Date(), syncStaff, ...p });

function fakeAuth(set: AuthService["setMemberLimit"] = async () => ({ used: 1 })) {
  const setMemberLimit = vi.fn(set);
  return { setMemberLimit } as unknown as AuthService & { setMemberLimit: typeof setMemberLimit };
}

describe("queueing a shop's staff limit", () => {
  it("queues once when a plan starts and once when it is cancelled, not for a fee", async () => {
    await start("mulai");
    expect(await events()).toMatchObject([{ shopId: SHOP_A, payload: { org_id: SHOP_A } }]);
    await change({ override: 50 });
    expect(await events()).toHaveLength(1);
    await change({ status: "cancelled" });
    expect(await events()).toHaveLength(2);
  });

  it("queues nothing when the sync is off", async () => {
    await start("mulai", false);
    await change({ status: "cancelled" }, false);
    expect(await events()).toHaveLength(0);
  });

  it("is what an operator's plan change does when the sync is on", async () => {
    const body = { plan_code: "tumbuh", status: "trial", mall_fee_bps_override: null } as const;
    await createPlatformPlansService(t.db, { syncStaff: false }).start(SHOP_A, body, "op");
    expect(await events()).toHaveLength(0);
    const on = createPlatformPlansService(t.db, { syncStaff: true });
    await on.start(SHOP_A, body, "op");
    await on.change(SHOP_A, { status: "active" });
    expect(await events()).toHaveLength(2);
  });
});

describe("delivering it", () => {
  const log = { warn: vi.fn(), error: vi.fn() };
  beforeEach(() => void log.warn.mockClear());
  const deliver = (auth: AuthService) => deliverStaffLimit({ db: t.db, auth, log }, SHOP_A);

  it("sends the limit as it is at delivery, with the plan that lifts it", async () => {
    const auth = fakeAuth();
    const sent = () => auth.setMemberLimit.mock.lastCall;
    await start("mulai");
    await start("tumbuh");
    await deliver(auth);
    expect(sent()).toEqual([
      SHOP_A,
      { max_members: 5, upgrade_hint: "Naik ke paket Omza Multi-channel untuk menambah staf." },
    ]);
    await start("multichannel");
    await deliver(auth);
    expect(sent()).toEqual([SHOP_A, { max_members: 15, upgrade_hint: null }]);
    await change({ status: "cancelled" });
    await deliver(auth);
    expect(sent()).toEqual([
      SHOP_A,
      { max_members: 1, upgrade_hint: "Naik ke paket Omza Tumbuh untuk menambah staf." },
    ]);
  });

  it("delivers an event queued with a shop id to that shop's org, and an org id as it is", async () => {
    await start("tumbuh");
    await t.db.update(shops).set({ orgId: ORG }).where(eq(shops.id, SHOP_A));
    const auth = fakeAuth();
    await deliverStaffLimit({ db: t.db, auth, log }, SHOP_A);
    await deliverStaffLimit({ db: t.db, auth, log }, ORG);
    expect(auth.setMemberLimit.mock.calls.map((c) => c[0])).toEqual([ORG, ORG]);
    await createHandlers({ db: t.db, notifier: createConsoleSender(), fetch, auth })[
      "staff_limit.changed"
    ]?.({ org_id: ORG }, { shopId: SHOP_A });
    expect(auth.setMemberLimit.mock.lastCall?.[0]).toBe(ORG);
  });

  it("lets go of a shop auth does not know, and retries any other failure", async () => {
    await seedSubscription(t.db, SHOP_A);
    const failing = (status?: number) =>
      fakeAuth(async () => {
        throw new AuthServiceError("refused", { status });
      });
    await expect(deliver(failing(404))).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith({ orgId: SHOP_A }, expect.any(String));
    await expect(deliver(failing(500))).rejects.toThrow();
    await expect(deliver(failing())).rejects.toThrow();
  });

  it("is wired to the outbox topic only when there is an auth service", async () => {
    const deps = { db: t.db, notifier: createConsoleSender(), fetch };
    expect(createHandlers(deps)["staff_limit.changed"]).toBeUndefined();
    const auth = fakeAuth();
    await createHandlers({ ...deps, auth })["staff_limit.changed"]?.({}, { shopId: SHOP_A });
    expect(auth.setMemberLimit).toHaveBeenCalledOnce();
    await createHandlers({ ...deps, auth })["staff_limit.changed"]?.({}, { shopId: null });
    expect(auth.setMemberLimit).toHaveBeenCalledOnce();
  });
});

describe("the org's limit", () => {
  const share = async (...shopIds: string[]) => {
    for (const id of shopIds) await t.db.update(shops).set({ orgId: ORG }).where(eq(shops.id, id));
  };
  const wide = (n: number) =>
    t.db
      .insert(orgWideMembers)
      .values(Array.from({ length: n }, (_, i) => ({ orgId: ORG, userId: `wide-${i}` })));
  const limit = () => t.db.transaction((tx) => orgStaffLimit(tx as never, ORG));

  it("is the sum of every shop's max_staff plus the org-wide members", async () => {
    await seedShop(t.db, SHOP_B);
    await share(SHOP_A, SHOP_B);
    await seedSubscription(t.db, SHOP_A, { plan: "mulai" }); // 1 staff
    await seedSubscription(t.db, SHOP_B, { plan: "tumbuh" }); // 5 staff
    await wide(2);
    expect(await limit()).toBe(8);
    const auth = fakeAuth();
    await deliverStaffLimit({ db: t.db, auth }, ORG);
    expect(auth.setMemberLimit.mock.lastCall?.[1].max_members).toBe(8);
  });

  it("is unlimited when any shop is", async () => {
    await seedShop(t.db, SHOP_B);
    await share(SHOP_A, SHOP_B);
    await seedSubscription(t.db, SHOP_A, { plan: "mulai" });
    await seedSubscription(t.db, SHOP_B, { plan: "multichannel" });
    await t.db.execute(
      sql`update plans set limits = jsonb_set(limits, '{max_staff}', 'null') where code = 'multichannel'`
    );
    expect(await limit()).toBeNull();
  });

  it("is the shop's own max_staff for a single-shop org, org-wide members included", async () => {
    await share(SHOP_A);
    await seedSubscription(t.db, SHOP_A, { plan: "tumbuh" });
    await wide(3);
    expect(await limit()).toBe(5);
  });
});

describe("the daily resend", () => {
  it("queues one event for an org of several shops, filed under one of them", async () => {
    await seedShop(t.db, SHOP_B);
    await t.db.update(shops).set({ orgId: ORG });
    expect(await queueDailyStaffLimits(t.db, new Date())).toBe(1);
    expect(await events()).toMatchObject([{ shopId: SHOP_A, payload: { org_id: ORG } }]);
  });

  it("queues every shop once a day, but not one still waiting", async () => {
    await seedShop(t.db, SHOP_B);
    const now = new Date();
    expect(await queueDailyStaffLimits(t.db, now)).toBe(2);
    expect(await queueDailyStaffLimits(t.db, now)).toBe(0);
    const later = new Date(now.getTime() + 21 * HOUR);
    expect(await queueDailyStaffLimits(t.db, later)).toBe(0);
    await t.db.update(outbox).set({ doneAt: now }).where(eq(outbox.shopId, SHOP_A));
    expect(await queueDailyStaffLimits(t.db, new Date(now.getTime() + 19 * HOUR))).toBe(0);
    expect(await queueDailyStaffLimits(t.db, later)).toBe(1);
  });

  it("runs with the billing job when there is an auth service", async () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const couriers = { sync: async () => undefined, cancelComing: async () => "none" as const };
    const deps = { db: t.db, notifier: createConsoleSender(), log, couriers };
    await createJobs(deps).billing();
    expect(await events()).toHaveLength(0);
    const jobs = createJobs({ ...deps, auth: fakeAuth() });
    await jobs.billing();
    expect(await events()).toHaveLength(1);
  });
});
