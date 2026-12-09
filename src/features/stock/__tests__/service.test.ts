import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import type { Db } from "../../../db/client.js";
import {
  outbox,
  salesChannels,
  stockMovements,
  stockReservations,
  variants,
} from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { convertReservation, recordMovement, releaseReservation, reserve } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let variantId: string;
let channelId: string;
const ORDER_1 = "00000000-0000-4000-8000-0000000000c1";
const ORDER_2 = "00000000-0000-4000-8000-0000000000c2";
const later = () => new Date(Date.now() + 3_600_000);

beforeEach(async () => {
  t = await createTestDb();
  channelId = (await seedShop(t.db, SHOP_A)).ownStore.id;
  variantId = (await seedProduct(t.db, SHOP_A)).variant.id;
});
afterEach(() => t.close());

const inShop = <T>(fn: (tx: Db) => Promise<T>) => withShop(t.db, SHOP_A, fn);
const stock = async () => {
  const [v] = await t.db.select().from(variants).where(eq(variants.id, variantId));
  return { onHand: v?.onHand, reserved: v?.reserved };
};
const move = (type: "receive" | "adjust" | "return", qty: number) =>
  inShop((tx) => recordMovement(tx, { shopId: SHOP_A, variantId, type, qty, actor: "test" }));
const hold = (orderId: string, qty: number, expiresAt = later()) =>
  inShop((tx) =>
    reserve(tx, {
      shopId: SHOP_A,
      orderId,
      lines: [{ variantId, qty }],
      channelId,
      expiresAt,
      actor: "test",
    })
  );
async function errCode(p: Promise<unknown>) {
  try {
    await p;
    return 0;
  } catch (e) {
    return (e as { code: number }).code;
  }
}

describe("stock movements", () => {
  it("receives stock and records the movement", async () => {
    await move("receive", 5);
    expect(await stock()).toEqual({ onHand: 5, reserved: 0 });
    const rows = await t.db.select().from(stockMovements);
    expect(rows).toMatchObject([{ type: "receive", qty: 5, actor: "test" }]);
  });

  it("refuses an adjustment below zero and changes nothing", async () => {
    await move("receive", 5);
    expect(await errCode(move("adjust", -6))).toBe(409);
    expect(await stock()).toEqual({ onHand: 5, reserved: 0 });
    expect(await t.db.select().from(stockMovements)).toHaveLength(1);
  });

  it("enqueues stock.changed for every movement", async () => {
    await move("receive", 1);
    const events = await t.db.select().from(outbox);
    expect(events).toMatchObject([
      { topic: "stock.changed", shopId: SHOP_A, payload: { variant_ids: [variantId] } },
    ]);
  });
});

describe("reservations", () => {
  beforeEach(() => move("receive", 5));

  it("holds stock and refuses more than is available", async () => {
    await hold(ORDER_1, 3);
    expect(await stock()).toEqual({ onHand: 5, reserved: 3 });
    expect(await errCode(hold(ORDER_2, 3))).toBe(409);
    expect(await t.db.select().from(stockReservations)).toHaveLength(1);
  });

  it("treats an expired, unswept reservation as released", async () => {
    await hold(ORDER_1, 3, new Date(Date.now() - 1000));
    await hold(ORDER_2, 3);
    expect(await stock()).toEqual({ onHand: 5, reserved: 3 });
    const [first] = await t.db
      .select()
      .from(stockReservations)
      .where(eq(stockReservations.orderId, ORDER_1));
    expect(first?.status).toBe("released");
  });

  it("converts a reservation into a sale", async () => {
    await hold(ORDER_1, 3);
    await inShop((tx) => convertReservation(tx, ORDER_1, "test"));
    expect(await stock()).toEqual({ onHand: 2, reserved: 0 });
    const sale = await t.db.select().from(stockMovements).where(eq(stockMovements.type, "sale"));
    expect(sale).toMatchObject([{ qty: -3, refType: "order", refId: ORDER_1 }]);
  });

  it("releases idempotently", async () => {
    await hold(ORDER_1, 3);
    expect(await inShop((tx) => releaseReservation(tx, ORDER_1, "test"))).toBe(1);
    expect(await inShop((tx) => releaseReservation(tx, ORDER_1, "test"))).toBe(0);
    expect(await stock()).toEqual({ onHand: 5, reserved: 0 });
  });

  it("subtracts the channel's buffer from what can be reserved", async () => {
    await t.db.update(salesChannels).set({ stockBuffer: 2 }).where(eq(salesChannels.id, channelId));
    await move("adjust", -2); // on hand 3
    expect(await errCode(hold(ORDER_1, 2))).toBe(409);
    await hold(ORDER_1, 1);
  });

  it("never blocks a variant that does not track stock", async () => {
    await t.db.update(variants).set({ trackStock: false }).where(eq(variants.id, variantId));
    await hold(ORDER_1, 50);
    expect(await stock()).toEqual({ onHand: 5, reserved: 0 });
    expect(await t.db.select().from(stockReservations)).toHaveLength(0);
  });

  it("refuses a variant of another shop as not found", async () => {
    const other = "00000000-0000-4000-8000-0000000000dd";
    const res = errCode(
      inShop((tx) =>
        reserve(tx, {
          shopId: SHOP_A,
          orderId: ORDER_1,
          lines: [{ variantId: other, qty: 1 }],
          channelId,
          expiresAt: later(),
          actor: "t",
        })
      )
    );
    expect(await res).toBe(404);
  });
});
