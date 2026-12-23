import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import type { Db } from "../../../db/client.js";
import { outbox } from "../../../db/schema/index.js";
import { billingRepository } from "../../billing/repository.js";
import { createShopsRepository } from "../../shops/repository.js";
import { createShopsService } from "../../shops/service.js";
import { changeSubscription, createPlatformPlansService, startSubscription } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
});
afterEach(() => t.close());

const refreshes = () => t.db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));
const start = (
  planCode: "mulai" | "tumbuh" | "multichannel",
  status: "trial" | "active" = "active",
  db: Db = t.db
) =>
  startSubscription(db, {
    shopId: SHOP_A,
    planCode,
    status,
    override: null,
    actor: "test",
    now: new Date(),
    syncStaff: false,
  });
const change = (p: { status?: "active" | "cancelled"; override?: number }, db: Db = t.db) =>
  changeSubscription(db, { shopId: SHOP_A, now: new Date(), syncStaff: false, ...p });

describe("a plan change refreshes the storefront", () => {
  it("queues one refresh of the shop view and products on an upgrade and a downgrade", async () => {
    await start("tumbuh");
    expect(await refreshes()).toMatchObject([
      { shopId: SHOP_A, payload: { tags: ["config", "products"] } },
    ]);
    await start("multichannel");
    expect(await refreshes()).toHaveLength(2);
    await start("tumbuh");
    expect(await refreshes()).toHaveLength(3);
  });

  it("queues nothing when the plan in force stays the same", async () => {
    // No subscription is held to the cheapest plan already.
    await start("mulai", "trial");
    expect(await refreshes()).toHaveLength(0);
    await start("mulai");
    await change({ override: 50 });
    expect(await refreshes()).toHaveLength(0);
  });

  it("queues one when a cancel drops the shop to the cheapest plan, none when it is on it", async () => {
    await start("tumbuh");
    await change({ status: "cancelled" });
    expect(await refreshes()).toHaveLength(2);
    await start("mulai");
    await change({ status: "cancelled" });
    expect(await refreshes()).toHaveLength(2);
  });

  it("queues nothing when a trial is activated or billing moves it past due and back", async () => {
    await start("tumbuh", "trial");
    await change({ status: "active" });
    expect(await refreshes()).toHaveLength(1);
    expect(await billingRepository.markPastDue(t.db, [SHOP_A])).toBe(1);
    expect(await billingRepository.liftPastDue(t.db, SHOP_A)).toBe(1);
    expect(await refreshes()).toHaveLength(1);
  });

  it("is written in the change's transaction", async () => {
    await expect(
      t.db.transaction(async (tx) => {
        await start("tumbuh", "active", tx as unknown as Db);
        throw new Error("rolled back");
      })
    ).rejects.toThrow("rolled back");
    expect(await refreshes()).toHaveLength(0);
  });

  it("is what an operator's start and cancel do", async () => {
    const ops = createPlatformPlansService(t.db, { syncStaff: false });
    const body = {
      plan_code: "multichannel",
      status: "active",
      mall_fee_bps_override: null,
    } as const;
    await ops.start(SHOP_A, body, "op");
    await ops.change(SHOP_A, { status: "cancelled" });
    expect(await refreshes()).toHaveLength(2);
  });

  it("is queued once for a new shop on a paid plan, not for one on the cheapest", async () => {
    const OP = { id: "op", name: "op" };
    const shops = createShopsService(t.db, createShopsRepository(), {});
    const body = (id: string, slug: string, plan_code: "mulai" | "tumbuh") => ({
      org_id: id,
      slug,
      name: slug,
      timezone: "Asia/Jakarta" as const,
      plan_code,
    });
    await shops.create(body("00000000-0000-4000-8000-0000000000c1", "baru-mulai", "mulai"), OP, {
      shopId: "00000000-0000-4000-8000-0000000000c1",
    });
    await shops.create(body("00000000-0000-4000-8000-0000000000c2", "baru-tumbuh", "tumbuh"), OP, {
      shopId: "00000000-0000-4000-8000-0000000000c2",
    });
    expect(await refreshes()).toMatchObject([{ shopId: "00000000-0000-4000-8000-0000000000c2" }]);
  });
});
