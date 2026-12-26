import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import type { Db } from "../../../db/client.js";
import { orgWideMembers, shopAccess, shops } from "../../../db/schema/index.js";
import {
  assertStaffRoom,
  forgetMember,
  grantShop,
  memberAccessIn,
  revokeShop,
  setOrgWide,
  shopIdsOf,
} from "../grants.js";

const ORG = "00000000-0000-4000-8000-0000000000f1";
const OTHER_ORG = "00000000-0000-4000-8000-0000000000f2";
const SHOP_C = "00000000-0000-4000-8000-00000000000c";
const USER = "user-9";
const BY = "boss";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: Db;
beforeEach(async () => {
  t = await createTestDb();
  db = t.db;
  for (const [id, slug, orgId] of [
    [SHOP_A, "toko-a", ORG],
    [SHOP_B, "toko-b", ORG],
    [SHOP_C, "toko-c", OTHER_ORG],
  ] as const) {
    await seedShop(db, id, slug);
    await db.update(shops).set({ orgId }).where(eq(shops.id, id));
  }
});
afterEach(() => t.close());

const accessOf = async (orgId: string, userId: string) =>
  (await memberAccessIn(db, orgId)).get(userId) ?? { orgWide: false, shopIds: [] };
const rows = () => db.select().from(shopAccess).where(eq(shopAccess.userId, USER));

describe("shop grants", () => {
  it("grants a shop with the shop's org and the actor, once", async () => {
    await grantShop(db, { shopId: SHOP_B, userId: USER, by: BY });
    await grantShop(db, { shopId: SHOP_B, userId: USER, by: "again" });
    expect(await rows()).toMatchObject([
      { orgId: ORG, userId: USER, shopId: SHOP_B, createdBy: BY },
    ]);
    expect(await accessOf(ORG, USER)).toEqual({ orgWide: false, shopIds: [SHOP_B] });
    expect(await shopIdsOf(db, ORG, USER)).toEqual([SHOP_B]);
  });

  it("refuses to grant a shop that does not exist", async () => {
    const missing = "00000000-0000-4000-8000-0000000000ee";
    await expect(grantShop(db, { shopId: missing, userId: USER, by: BY })).rejects.toThrow();
  });

  it("revokes one shop and keeps the others", async () => {
    await grantShop(db, { shopId: SHOP_A, userId: USER, by: BY });
    await grantShop(db, { shopId: SHOP_B, userId: USER, by: BY });
    await revokeShop(db, { shopId: SHOP_A, userId: USER });
    expect(await rows()).toMatchObject([{ shopId: SHOP_B }]);
  });

  it("refuses to revoke the last shop of a restricted member", async () => {
    await grantShop(db, { shopId: SHOP_A, userId: USER, by: BY });
    await expect(revokeShop(db, { shopId: SHOP_A, userId: USER })).rejects.toMatchObject({
      code: 409,
      message: "Akses orang ini baru saja berubah. Muat ulang, lalu coba lagi.",
    });
    expect(await rows()).toMatchObject([{ shopId: SHOP_A }]);
  });

  it("revokes the last shop where access does not depend on grants", async () => {
    await grantShop(db, { shopId: SHOP_A, userId: USER, by: BY });
    await revokeShop(db, { shopId: SHOP_A, userId: USER, singleShop: true });
    expect(await rows()).toEqual([]);
    await grantShop(db, { shopId: SHOP_A, userId: USER, by: BY });
    await setOrgWide(db, { orgId: ORG, userId: USER, shopId: SHOP_A, by: BY, orgWide: true });
    await revokeShop(db, { shopId: SHOP_A, userId: USER });
    expect(await rows()).toEqual([]);
  });

  it("makes a member org-wide, then restricts them to the given shop only", async () => {
    await grantShop(db, { shopId: SHOP_A, userId: USER, by: BY });
    const p = { orgId: ORG, userId: USER, shopId: SHOP_B, by: BY };
    await setOrgWide(db, { ...p, orgWide: true });
    expect(await accessOf(ORG, USER)).toEqual({ orgWide: true, shopIds: [SHOP_A] });
    expect(await shopIdsOf(db, ORG, USER)).toEqual([SHOP_A, SHOP_B]);

    await setOrgWide(db, { ...p, orgWide: false });
    expect(await accessOf(ORG, USER)).toEqual({ orgWide: false, shopIds: [SHOP_B] });
  });

  it("will not restrict a member to another org's shop", async () => {
    await setOrgWide(db, { orgId: ORG, userId: USER, shopId: SHOP_A, by: BY, orgWide: true });
    const p = { orgId: ORG, userId: USER, shopId: SHOP_C, by: BY, orgWide: false };
    await expect(setOrgWide(db, p)).rejects.toThrow();
    // Nothing changed: the whole change is one transaction.
    expect(await accessOf(ORG, USER)).toEqual({ orgWide: true, shopIds: [] });
  });

  it("maps each member's access in one org only, and forgets a member", async () => {
    await grantShop(db, { shopId: SHOP_A, userId: USER, by: BY });
    await grantShop(db, { shopId: SHOP_C, userId: USER, by: BY });
    await db.insert(orgWideMembers).values({ orgId: ORG, userId: "wide" });
    const map = await memberAccessIn(db, ORG);
    expect(Object.fromEntries(map)).toEqual({
      [USER]: { orgWide: false, shopIds: [SHOP_A] },
      wide: { orgWide: true, shopIds: [] },
    });
    expect(await accessOf(ORG, "nobody")).toEqual({ orgWide: false, shopIds: [] });

    await forgetMember(db, ORG, USER);
    await forgetMember(db, ORG, "wide");
    expect(await rows()).toMatchObject([{ shopId: SHOP_C }]);
    expect(await memberAccessIn(db, ORG)).toEqual(new Map());
  });
});

describe("staff room per shop", () => {
  const check = (p: {
    shopId?: string;
    orgId?: string;
    adding?: "new" | "existing";
    exempt?: boolean;
    members?: number;
  }) =>
    assertStaffRoom(db, {
      shopId: p.shopId ?? SHOP_A,
      orgId: p.orgId ?? ORG,
      adding: p.adding ?? "new",
      exempt: p.exempt ?? false,
      memberCount: async () => p.members ?? 0,
    });
  const restricted = (shopId: string, n: number, orgId = ORG) =>
    db
      .insert(shopAccess)
      .values(Array.from({ length: n }, (_, i) => ({ orgId, userId: `r-${shopId}-${i}`, shopId })));

  beforeEach(async () => {
    await seedSubscription(db, SHOP_A, { plan: "tumbuh" }); // 5 staff
    await seedSubscription(db, SHOP_B, { plan: "mulai" }); // 1 staff
    await seedSubscription(db, SHOP_C, { plan: "tumbuh" });
  });

  it("refuses a restricted member on a full shop, with the upgrade hint", async () => {
    await restricted(SHOP_B, 1);
    await expect(check({ shopId: SHOP_B })).rejects.toMatchObject({
      code: 409,
      message: expect.stringContaining("Naik ke paket Omza Tumbuh"),
    });
    await expect(check({ shopId: SHOP_B, adding: "existing" })).rejects.toMatchObject({
      code: 409,
    });
    await expect(check({ shopId: SHOP_A })).resolves.toBeUndefined();
  });

  it("does not count org-wide members, even with a row on the shop", async () => {
    await restricted(SHOP_B, 1);
    await db.insert(orgWideMembers).values({ orgId: ORG, userId: `r-${SHOP_B}-0` });
    await db.insert(orgWideMembers).values({ orgId: ORG, userId: "w1" });
    await expect(check({ shopId: SHOP_B })).resolves.toBeUndefined();
  });

  it("lets an org-wide or already-granted person through a full shop", async () => {
    await restricted(SHOP_B, 1);
    await expect(check({ shopId: SHOP_B, exempt: true })).resolves.toBeUndefined();
  });

  it("counts every member of a single-shop org, org-wide ones included", async () => {
    await expect(check({ shopId: SHOP_C, orgId: OTHER_ORG, members: 4 })).resolves.toBeUndefined();
    await expect(check({ shopId: SHOP_C, orgId: OTHER_ORG, members: 5 })).rejects.toMatchObject({
      code: 409,
    });
    // Giving an existing member the shop adds nobody.
    await expect(
      check({ shopId: SHOP_C, orgId: OTHER_ORG, members: 5, adding: "existing" })
    ).resolves.toBeUndefined();
  });
});
