import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import type { Db } from "../../../db/client.js";
import { outbox, shopStatusEvents, shops } from "../../../db/schema/index.js";
import { withSystem } from "../../../db/with-shop.js";
import { billingRepository } from "../../billing/repository.js";
import { setShopStatus, statusEventsFor } from "../status.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
});
afterEach(() => t.close());

const day = (d: number) => new Date(Date.UTC(2026, 10, d));
const ACTOR = "00000000-0000-4000-8000-0000000000aa";

const suspend = (reason: "overdue" | "operator", now: Date, shopId = SHOP_A) =>
  // system: test changes a shop as an operator does.
  withSystem(t.db, (tx) =>
    setShopStatus(tx, { shopId, status: "suspended", reason, actorUserId: ACTOR, now })
  );
const activate = (now: Date) =>
  // system: test changes a shop as an operator does.
  withSystem(t.db, (tx) =>
    setShopStatus(tx, {
      shopId: SHOP_A,
      status: "active",
      reason: null,
      actorUserId: ACTOR,
      now,
    })
  );
const shop = async () => (await t.db.select().from(shops).where(eq(shops.id, SHOP_A)))[0]!;
const events = () => t.db.select().from(shopStatusEvents).orderBy(shopStatusEvents.at);
const queued = () => t.db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));

describe("setShopStatus", () => {
  it("suspends an active shop: columns, one event, one storefront refresh", async () => {
    expect(await suspend("operator", day(1))).toBe(true);
    expect(await shop()).toMatchObject({
      status: "suspended",
      suspendedReason: "operator",
      suspendedAt: day(1),
    });
    expect(await events()).toMatchObject([
      { status: "suspended", reason: "operator", at: day(1), actorUserId: ACTOR },
    ]);
    expect(await queued()).toMatchObject([{ shopId: SHOP_A, payload: { tags: ["config"] } }]);
  });

  it("suspending again with the same reason changes and queues nothing", async () => {
    await suspend("operator", day(1));
    expect(await suspend("operator", day(2))).toBe(false);
    expect((await shop()).suspendedAt).toEqual(day(1));
    expect(await events()).toHaveLength(1);
    expect(await queued()).toHaveLength(1);
  });

  it("overdue to operator changes the reason and records it", async () => {
    await suspend("overdue", day(1));
    expect(await suspend("operator", day(2))).toBe(true);
    expect(await shop()).toMatchObject({ suspendedReason: "operator", suspendedAt: day(2) });
    expect(await events()).toHaveLength(2);
  });

  it("activating clears both columns and records it; activating again is a no-op", async () => {
    await suspend("operator", day(1));
    expect(await activate(day(2))).toBe(true);
    expect(await shop()).toMatchObject({
      status: "active",
      suspendedReason: null,
      suspendedAt: null,
    });
    expect((await events())[1]).toMatchObject({ status: "active", reason: null });
    expect(await activate(day(3))).toBe(false);
    expect(await events()).toHaveLength(2);
    expect(await queued()).toHaveLength(2);
  });
});

describe("the time of a change", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The clock moves on while the first query (the one that locks the shop) runs. */
  const slowLock = (tx: Db): Db =>
    new Proxy(tx, {
      get(target, key) {
        if (key === "select") vi.setSystemTime(day(5));
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  it("is read once the shop is locked, for an operator and for the overdue job", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: day(1) });
    // system: test changes a shop as an operator does.
    await withSystem(t.db, (tx) =>
      setShopStatus(slowLock(tx), {
        shopId: SHOP_A,
        status: "suspended",
        reason: "operator",
        actorUserId: ACTOR,
      })
    );
    expect((await events()).map((e) => e.at)).toEqual([day(5)]);

    await seedShop(t.db, SHOP_B);
    vi.setSystemTime(day(1));
    // system: test closes a shop as the overdue job does.
    await withSystem(t.db, (tx) =>
      billingRepository.suspendShops(slowLock(tx), [SHOP_B], () => new Date())
    );
    expect((await events()).map((e) => e.at)).toEqual([day(5), day(5)]);
  });
});

describe("statusEventsFor", () => {
  it("returns the last event before the range and those inside it, in order", async () => {
    await seedShop(t.db, SHOP_B);
    await suspend("operator", day(1));
    await activate(day(3));
    await suspend("overdue", day(10));
    await activate(day(15));
    await suspend("operator", day(20));
    await suspend("operator", day(12), SHOP_B);
    // system: test reads the shop's history.
    const found = await withSystem(t.db, (tx) =>
      statusEventsFor(tx, SHOP_A, { start: day(5), end: day(20) })
    );
    expect(found).toEqual([
      { at: day(3), status: "active", reason: null },
      { at: day(10), status: "suspended", reason: "overdue" },
      { at: day(15), status: "active", reason: null },
    ]);
  });
});

describe("shops_suspension_check", () => {
  const set = (values: Partial<typeof shops.$inferInsert>) =>
    t.db.update(shops).set(values).where(eq(shops.id, SHOP_A));

  it("refuses a reason on an active shop and a suspension without one", async () => {
    await expect(set({ suspendedReason: "operator", suspendedAt: day(1) })).rejects.toThrow();
    await expect(set({ status: "suspended" })).rejects.toThrow();
    await expect(set({ status: "suspended", suspendedReason: "operator" })).rejects.toThrow();
    await expect(
      set({ status: "suspended", suspendedReason: "other" as never, suspendedAt: day(1) })
    ).rejects.toThrow();
  });
});
