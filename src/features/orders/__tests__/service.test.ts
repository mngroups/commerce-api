import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedOrder, seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import {
  ledgerEntries,
  orderStatusHistory,
  orders,
  outbox,
  shops,
  stockMovements,
  variants,
} from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { nextOrderNumber } from "../numbering.js";
import { createOrderFromChannel, transitionOrder } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let channels: Awaited<ReturnType<typeof seedShop>>;
beforeEach(async () => {
  t = await createTestDb();
  channels = await seedShop(t.db, SHOP_A);
});
afterEach(() => t.close());

describe("nextOrderNumber", () => {
  it("counts per shop per WITA day", async () => {
    const day = new Date("2026-12-09T10:00:00+08:00");
    const n1 = await withShop(t.db, SHOP_A, (tx) => nextOrderNumber(tx, SHOP_A, day));
    expect(n1).toBe("INV/261209/0001");
    await seedOrder(t.db, SHOP_A, n1);
    expect(await withShop(t.db, SHOP_A, (tx) => nextOrderNumber(tx, SHOP_A, day))).toBe(
      "INV/261209/0002"
    );
    const next = new Date("2026-12-10T00:30:00+08:00");
    expect(await withShop(t.db, SHOP_A, (tx) => nextOrderNumber(tx, SHOP_A, next))).toBe(
      "INV/261210/0001"
    );
  });

  it("follows the shop's own zone", async () => {
    await t.db.update(shops).set({ timezone: "Asia/Jakarta" }).where(eq(shops.id, SHOP_A));
    // 23:30 WIB is already 10 Dec in WITA, still 9 Dec for a WIB shop.
    const late = new Date("2026-12-09T23:30:00+07:00");
    expect(await withShop(t.db, SHOP_A, (tx) => nextOrderNumber(tx, SHOP_A, late))).toBe(
      "INV/261209/0001"
    );
  });
});

describe("transitionOrder", () => {
  it("writes history and mails the buyer on paid", async () => {
    const order = await seedOrder(t.db, SHOP_A);
    const row = await withShop(t.db, SHOP_A, (tx) =>
      transitionOrder(tx, { order, to: "paid", source: "seller", actor: "owner" })
    );
    expect(row.status).toBe("paid");
    expect(row.paidAt).not.toBeNull();
    const history = await t.db.select().from(orderStatusHistory);
    expect(history[0]).toMatchObject({
      fromStatus: "pending_payment",
      toStatus: "paid",
      source: "seller",
    });
    const topics = (await t.db.select().from(outbox)).map((r) => r.topic).sort();
    expect(topics).toEqual(["notification.send", "order.status_changed"]);
  });

  it("tells the buyer how to follow a shipped parcel", async () => {
    const seeded = await seedOrder(t.db, SHOP_A);
    const [order] = await t.db
      .update(orders)
      .set({ status: "processing", trackingNumber: "WYB-1", trackingUrl: "https://track.test/1" })
      .where(eq(orders.id, seeded.id))
      .returning();
    await withShop(t.db, SHOP_A, (tx) =>
      transitionOrder(tx, { order: order!, to: "shipped", source: "seller", actor: "owner" })
    );
    const [mail] = await t.db.select().from(outbox).where(eq(outbox.topic, "notification.send"));
    expect(mail?.payload.content).toMatchObject({
      title: "Pesanan dikirim",
      rows: expect.arrayContaining([{ label: "Nomor resi", value: "WYB-1" }]),
      action: { label: "Lacak paket", url: "https://track.test/1" },
    });
  });

  it("refuses a transition the table does not list", async () => {
    const order = await seedOrder(t.db, SHOP_A);
    await expect(
      withShop(t.db, SHOP_A, (tx) =>
        transitionOrder(tx, { order, to: "completed", source: "seller", actor: "owner" })
      )
    ).rejects.toMatchObject({ code: 422, message: "Status pesanan tidak bisa diubah" });
  });

  it("refuses a stale order row", async () => {
    const order = await seedOrder(t.db, SHOP_A);
    await t.db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, order.id));
    await expect(
      withShop(t.db, SHOP_A, (tx) =>
        transitionOrder(tx, { order, to: "paid", source: "seller", actor: "owner" })
      )
    ).rejects.toMatchObject({ code: 422 });
  });
});

describe("createOrderFromChannel", () => {
  it("is idempotent on the external id and sells straight from stock", async () => {
    const { variant } = await seedProduct(t.db, SHOP_A, { onHand: 10, price: 50000 });
    const input = {
      shopId: SHOP_A,
      channelId: channels.mall.id,
      externalOrderId: "EXT-1",
      buyerSnapshot: { name: "Pembeli" },
      lines: [{ variantId: variant.id, qty: 2, unitPrice: 48000 }],
      status: "paid" as const,
      marketplaceFee: 5000,
      occurredAt: new Date(),
    };
    const first = await withShop(t.db, SHOP_A, (tx) => createOrderFromChannel(tx, input));
    const second = await withShop(t.db, SHOP_A, (tx) => createOrderFromChannel(tx, input));
    expect(second.id).toBe(first.id);
    expect(first).toMatchObject({ buyerId: null, subtotal: 96000, total: 96000, status: "paid" });
    expect(await t.db.select().from(stockMovements)).toHaveLength(1);
    const ledger = await t.db.select().from(ledgerEntries);
    expect(ledger.map((e) => [e.type, e.amount])).toEqual([
      ["sale", 96000],
      ["marketplace_fee", -5000],
    ]);
    const [v] = await t.db.select().from(variants);
    expect(v).toMatchObject({ onHand: 8, reserved: 0 });
    const [history] = await t.db.select().from(orderStatusHistory);
    expect(history).toMatchObject({ fromStatus: null, toStatus: "paid", source: "channel" });
  });

  it("holds no stock for an unpaid channel order", async () => {
    const { variant } = await seedProduct(t.db, SHOP_A, { onHand: 10 });
    await withShop(t.db, SHOP_A, (tx) =>
      createOrderFromChannel(tx, {
        shopId: SHOP_A,
        channelId: channels.mall.id,
        externalOrderId: "EXT-2",
        buyerSnapshot: {},
        lines: [{ variantId: variant.id, qty: 1, unitPrice: 1000 }],
        status: "pending_payment",
        occurredAt: new Date(),
      })
    );
    expect(await t.db.select().from(stockMovements)).toHaveLength(0);
    expect(await t.db.select().from(ledgerEntries)).toHaveLength(0);
  });
});
