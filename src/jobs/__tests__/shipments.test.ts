import { eq } from "drizzle-orm";
import { LIVE_KEY, PICKUP } from "../../__tests__/couriers.js";
import { createTestDb } from "../../__tests__/db.js";
import { seedOrder, seedShop } from "../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../__tests__/helpers.js";
import { shipmentOrders, shipments, shopShippingAccounts } from "../../db/schema/index.js";
import { recoverShipments } from "../shipments.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const HOURS = 60;
const accounts: Record<string, string> = {};

beforeEach(async () => {
  t = await createTestDb();
  for (const shop of [SHOP_A, SHOP_B]) {
    await seedShop(t.db, shop);
    const [row] = await t.db
      .insert(shopShippingAccounts)
      .values({
        shopId: shop,
        credentialsEnc: LIVE_KEY,
        webhookSecretEnc: "s",
        mode: "live",
        couriers: ["jne"],
        pickup: PICKUP,
      })
      .returning();
    accounts[shop] = row!.id;
  }
});
afterEach(() => t.close());

async function parcel(over: Partial<typeof shipments.$inferInsert>, shop = SHOP_A) {
  const order = await seedOrder(t.db, shop);
  const [row] = await t.db
    .insert(shipments)
    .values({
      operatorShopId: shop,
      providerKind: "aggregator",
      provider: "jne",
      service: "reg",
      shippingAccountId: accounts[shop],
      ...over,
    })
    .returning();
  await t.db
    .insert(shipmentOrders)
    .values({ shipmentId: row!.id, orderId: order.id, shopId: shop });
  return row!.id;
}

describe("recovering couriers the webhook missed", () => {
  it("picks exactly the due ones, oldest first, each with its own shop", async () => {
    const booking = await parcel({ status: "booking", updatedAt: ago(3) }, SHOP_B);
    await parcel({ status: "booking", updatedAt: ago(1) });
    // Refused as a duplicate: it exists and must never be sent again.
    await parcel({ status: "booking", failure: "duplicate", updatedAt: ago(30) });
    const due: string[] = [];
    for (const [i, status] of (
      ["pending", "picked_up", "in_transit", "returning"] as const
    ).entries()) {
      due.push(await parcel({ status, syncedAt: ago(6 * HOURS + 10 - i) }));
      await parcel({ status, syncedAt: ago(6 * HOURS - 1) });
    }
    for (const status of ["delivered", "returned", "failed"] as const)
      await parcel({ status, syncedAt: ago(48 * HOURS) });
    await parcel({
      status: "picked_up",
      providerKind: "seller_own",
      shippingAccountId: null,
      updatedAt: ago(48 * HOURS),
    });
    const asked: [string, string][] = [];
    const done = await recoverShipments(t.db, async (id, shop) => void asked.push([id, shop]), now);
    expect(done).toBe(5);
    expect(asked).toEqual([...due.map((id) => [id, SHOP_A]), [booking, SHOP_B]]);
  });

  it("goes on after a failure, and tries that parcel last next time", async () => {
    const bad = await parcel({ status: "in_transit", syncedAt: ago(20 * HOURS) });
    const good = await parcel({ status: "in_transit", syncedAt: ago(10 * HOURS) });
    const asked: string[] = [];
    const warn = vi.fn();
    const done = await recoverShipments(
      t.db,
      async (id) => {
        asked.push(id);
        if (id === bad) throw new Error("no answer");
      },
      now,
      { warn }
    );
    expect(asked).toEqual([bad, good]);
    expect(done).toBe(1);
    expect(warn).toHaveBeenCalledOnce();
    const [row] = await t.db.select().from(shipments).where(eq(shipments.id, bad));
    expect(row).toMatchObject({ status: "in_transit", syncedAt: now });
  });

  it("takes at most 20 a run", async () => {
    for (let i = 0; i < 22; i++) await parcel({ status: "pending", syncedAt: ago(7 * HOURS) });
    expect(await recoverShipments(t.db, async () => undefined, now)).toBe(20);
  });

  it("stops early when Biteship is slow, so the cron call does not time out", async () => {
    for (let i = 0; i < 3; i++) await parcel({ status: "pending", syncedAt: ago(7 * HOURS) });
    vi.useFakeTimers({ toFake: ["Date"], now });
    const done = await recoverShipments(
      t.db,
      async () => void vi.setSystemTime(Date.now() + 15_000),
      now
    );
    vi.useRealTimers();
    expect(done).toBe(2);
  });
});
