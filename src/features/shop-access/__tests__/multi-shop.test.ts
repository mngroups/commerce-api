import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import type { Db } from "../../../db/client.js";
import { orgWideMembers, shopAccess, shops } from "../../../db/schema/index.js";
import {
  assertMayHoldShop,
  MESSAGES_MULTI_SHOP,
  restrictedHoldersOfOtherShops,
} from "../multi-shop.js";

const ORG = "00000000-0000-4000-8000-0000000000f1";
const USER = "user-9";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: Db;
beforeEach(async () => {
  t = await createTestDb();
  db = t.db;
  for (const [id, slug] of [
    [SHOP_A, "toko-a"],
    [SHOP_B, "toko-b"],
  ] as const) {
    await seedShop(db, id, slug);
    await db.update(shops).set({ orgId: ORG }).where(eq(shops.id, id));
  }
});
afterEach(() => t.close());

const grant = (shopId: string, userId = USER) =>
  db.insert(shopAccess).values({ orgId: ORG, userId, shopId });
const check = (extra: { newPlan?: "mulai" | "tumbuh" | "multichannel" } = {}) =>
  assertMayHoldShop(db, { orgId: ORG, userId: USER, name: "Budi", shopId: SHOP_B, ...extra });
const refused = { code: 409, message: MESSAGES_MULTI_SHOP.needsMultichannel("Budi") };

describe("assertMayHoldShop", () => {
  it("allows one shop on any plan", async () => {
    await seedSubscription(db, SHOP_B, { plan: "mulai" });
    await expect(check()).resolves.toBeUndefined();
  });

  it("refuses a second shop unless both are multichannel", async () => {
    await grant(SHOP_A);
    await seedSubscription(db, SHOP_A, { plan: "mulai" });
    await seedSubscription(db, SHOP_B, { plan: "multichannel" });
    await expect(check()).rejects.toMatchObject(refused);

    await db.delete(shopAccess);
    await grant(SHOP_A);
    await db.delete((await import("../../../db/schema/index.js")).shopSubscriptions);
    await seedSubscription(db, SHOP_A, { plan: "multichannel" });
    await seedSubscription(db, SHOP_B, { plan: "multichannel" });
    await expect(check()).resolves.toBeUndefined();
  });

  it("uses newPlan for a shop not created yet", async () => {
    await grant(SHOP_A);
    await seedSubscription(db, SHOP_A, { plan: "multichannel" });
    await expect(check({ newPlan: "multichannel" })).resolves.toBeUndefined();
    await expect(check({ newPlan: "tumbuh" })).rejects.toMatchObject(refused);
  });

  it("ignores org-wide members", async () => {
    await db.insert(orgWideMembers).values({ orgId: ORG, userId: USER });
    await grant(SHOP_A);
    await seedSubscription(db, SHOP_A, { plan: "mulai" });
    await expect(check()).resolves.toBeUndefined();
  });

  it("treats a past_due multichannel shop as multichannel", async () => {
    await grant(SHOP_A);
    await seedSubscription(db, SHOP_A, { plan: "multichannel", status: "past_due" });
    await expect(check({ newPlan: "multichannel" })).resolves.toBeUndefined();
  });
});

describe("restrictedHoldersOfOtherShops", () => {
  it("returns only restricted members holding another shop", async () => {
    await grant(SHOP_A, "both");
    await grant(SHOP_B, "both");
    await grant(SHOP_B, "only-b");
    await grant(SHOP_A, "wide");
    await grant(SHOP_B, "wide");
    await db.insert(orgWideMembers).values({ orgId: ORG, userId: "wide" });
    expect(await restrictedHoldersOfOtherShops(db, SHOP_B)).toEqual(["both"]);
    expect(await restrictedHoldersOfOtherShops(db, SHOP_A)).toEqual(["both"]);
  });

  it("is empty for an unknown or empty shop", async () => {
    expect(await restrictedHoldersOfOtherShops(db, SHOP_A)).toEqual([]);
  });
});
