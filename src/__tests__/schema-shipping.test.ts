import {
  carts,
  shipmentOrders,
  shipments,
  shippingQuotes,
  shopShippingAccounts,
} from "../db/schema/index.js";
import { withShop } from "../db/with-shop.js";
import { createTestDb } from "./db.js";
import { seedOrder, seedShop } from "./fixtures.js";
import { SHOP_A, SHOP_B } from "./helpers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
});
afterEach(() => t.close());

const shipment = (extra: object = {}) =>
  t.db
    .insert(shipments)
    .values({
      operatorShopId: SHOP_A,
      providerKind: "seller_own",
      provider: "JNE",
      service: "REG",
      ...extra,
    })
    .returning();

describe("shipments schema", () => {
  it("one shipment carries several orders", async () => {
    const [s] = await shipment();
    const o1 = await seedOrder(t.db, SHOP_A);
    const o2 = await seedOrder(t.db, SHOP_A);
    await t.db.insert(shipmentOrders).values([
      { shipmentId: s!.id, orderId: o1.id, shopId: SHOP_A },
      { shipmentId: s!.id, orderId: o2.id, shopId: SHOP_A },
    ]);
    expect(s).toMatchObject({ status: "pending", cost: 0, codAmount: 0, courierRef: null });
    expect(await t.db.select().from(shipmentOrders)).toHaveLength(2);
    await expect(
      t.db.insert(shipmentOrders).values({ shipmentId: s!.id, orderId: o1.id, shopId: SHOP_A })
    ).rejects.toThrow();
  });

  it("refuses an unknown status or provider kind", async () => {
    await expect(shipment({ status: "lost" })).rejects.toThrow();
    await expect(shipment({ providerKind: "drone" })).rejects.toThrow();
    await expect(shipment({ cost: -1 })).rejects.toThrow();
    await expect(shipment({ provider: "" })).rejects.toThrow();
  });

  it("hides another shop's shipments and links under RLS", async () => {
    const [s] = await shipment();
    const o = await seedOrder(t.db, SHOP_A);
    await t.db.insert(shipmentOrders).values({ shipmentId: s!.id, orderId: o.id, shopId: SHOP_A });
    const seen = await withShop(t.db, SHOP_B, async (tx) => [
      ...(await tx.select().from(shipments)),
      ...(await tx.select().from(shipmentOrders)),
    ]);
    expect(seen).toHaveLength(0);
    const own = await withShop(t.db, SHOP_A, (tx) => tx.select().from(shipmentOrders));
    expect(own).toHaveLength(1);
  });
});

describe("shipping accounts and quotes", () => {
  const account = (shopId: string, extra: object = {}) => ({
    shopId,
    credentialsEnc: "v1:x",
    webhookSecretEnc: "v1:y",
    mode: "live" as const,
    couriers: ["jne"],
    pickup: { name: "Toko", phone: "0811", address: "Jl. A", postal_code: "90231" },
    ...extra,
  });

  it("allows one active account per shop", async () => {
    await t.db.insert(shopShippingAccounts).values(account(SHOP_A, { status: "disconnected" }));
    await t.db.insert(shopShippingAccounts).values(account(SHOP_A));
    await t.db.insert(shopShippingAccounts).values(account(SHOP_B));
    await expect(t.db.insert(shopShippingAccounts).values(account(SHOP_A))).rejects.toThrow();
  });

  it("hides both from another shop under RLS, and quotes go with their cart", async () => {
    await t.db.insert(shopShippingAccounts).values(account(SHOP_A));
    const [cart] = await t.db
      .insert(carts)
      .values({ tokenHash: "c".repeat(64) })
      .returning();
    await t.db.insert(shippingQuotes).values({
      shopId: SHOP_A,
      cartId: cart!.id,
      fingerprint: "f".repeat(64),
      courierCode: "jne",
      courierName: "JNE",
      serviceCode: "reg",
      serviceName: "Reguler",
      cost: 18500,
      etdDays: "1-2",
      expiresAt: new Date(),
    });
    const seen = (shop: string) =>
      withShop(t.db, shop, async (tx) => [
        (await tx.select().from(shopShippingAccounts)).length,
        (await tx.select().from(shippingQuotes)).length,
      ]);
    expect(await seen(SHOP_A)).toEqual([1, 1]);
    expect(await seen(SHOP_B)).toEqual([0, 0]);
    await t.db.delete(carts);
    expect(await t.db.select().from(shippingQuotes)).toEqual([]);
  });
});
