import { eq } from "drizzle-orm";
import { startFakeBiteship } from "../../../../scripts/fake-biteship-lib.js";
import { courierClient, courierEnv } from "../../../__tests__/couriers.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { shipments, shopShippingAccounts, shops } from "../../../db/schema/index.js";

const fake = await startFakeBiteship();
afterAll(() => fake.close());
const h = setupApp(courierEnv(fake));
const couriers = courierClient(h);

beforeEach(async () => {
  fake.reset();
  await seedShop(h().db, SHOP_A);
  await couriers.connect();
});

const accountId = async () =>
  (
    await h().db.select().from(shopShippingAccounts).where(eq(shopShippingAccounts.shopId, SHOP_A))
  )[0]!.id;

let seq = 0;
async function book(n: number, createdAt?: Date, over: object = {}) {
  const shippingAccountId = await accountId();
  await h()
    .db.insert(shipments)
    .values(
      Array.from({ length: n }, () => ({
        operatorShopId: SHOP_A,
        providerKind: "aggregator" as const,
        provider: "jne",
        service: "reg",
        shippingAccountId,
        externalId: `ext-${++seq}`,
        ...(createdAt && { createdAt }),
        ...over,
      }))
    );
}
const quota = async () => (await couriers.get()).json().data.account.quota;

describe("Biteship plan and monthly usage", () => {
  it("warns at 80 of 100 bookings on Starter", async () => {
    await book(79);
    expect(await quota()).toMatchObject({ plan: "starter", used: 79, warn: false });
    await book(1);
    expect(await quota()).toMatchObject({ used: 80, limit: 100, warn: true });
  });

  it("counts the shop's calendar month in its timezone", async () => {
    await h().db.update(shops).set({ timezone: "Asia/Jakarta" }).where(eq(shops.id, SHOP_A));
    const now = new Date();
    const local = new Date(now.getTime() + 7 * 3600_000);
    // 23:30 WIB on the last day of last month, and 00:30 WIB on the 1st of this month.
    const lastMonth = new Date(
      Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1, 0, 0) - 30 * 60_000 - 7 * 3600_000
    );
    const thisMonth = new Date(
      Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1, 0, 30) - 7 * 3600_000
    );
    await book(2, lastMonth);
    await book(3, thisMonth);
    expect((await quota()).used).toBe(3);
  });

  it("counts cancelled bookings, but not failed attempts without an external id", async () => {
    await book(2, undefined, { status: "failed", failure: "cancelled" });
    await book(1, undefined, { externalId: null });
    await book(1, undefined, { providerKind: "seller_own", externalId: null });
    expect((await quota()).used).toBe(2);
  });

  it("never warns on Enterprise", async () => {
    const res = await couriers.call("PATCH", "", { biteship_plan: "enterprise" });
    expect(res.statusCode).toBe(200);
    await book(5000);
    expect(await quota()).toMatchObject({
      plan: "enterprise",
      limit: null,
      used: 5000,
      warn: false,
    });
  });

  it("takes the plan from PATCH and refuses an unknown one", async () => {
    const res = await couriers.call("PATCH", "", { biteship_plan: "grow" });
    expect(res.json().data.account.quota).toMatchObject({ plan: "grow", limit: 2000 });
    expect((await couriers.call("PATCH", "", { biteship_plan: "gold" })).statusCode).toBe(422);
  });

  it("has no quota on an account that is not Biteship", async () => {
    await h()
      .db.update(shopShippingAccounts)
      .set({ provider: "other" })
      .where(eq(shopShippingAccounts.shopId, SHOP_A));
    expect((await couriers.get()).json().data.account.quota).toBeNull();
  });
});
