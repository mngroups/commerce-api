import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import type { Db } from "../../../db/client.js";
import { orgWideMembers, shopAccess, shops } from "../../../db/schema/index.js";
import { MESSAGES_SHOP_ACCESS, resolveShop } from "../resolve.js";

const ORG = "00000000-0000-4000-8000-0000000000f1";
const OTHER_ORG = "00000000-0000-4000-8000-0000000000f2";
const SHOP_C = "00000000-0000-4000-8000-00000000000c";
const UNKNOWN = "00000000-0000-4000-8000-0000000000ee";
const USER = "user-1";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: Db;
beforeEach(async () => {
  t = await createTestDb();
  db = t.db;
});
afterEach(() => t.close());

async function shopIn(id: string, slug: string, orgId: string) {
  await seedShop(db, id, slug);
  await db.update(shops).set({ orgId }).where(eq(shops.id, id));
}

const grant = (shopId: string, orgId = ORG, userId = USER) =>
  db.insert(shopAccess).values({ orgId, userId, shopId });
const orgWide = (orgId = ORG, userId = USER) => db.insert(orgWideMembers).values({ orgId, userId });

async function rejection(p: Parameters<typeof resolveShop>[1]) {
  const err = await resolveShop(db, p).then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: { code: number; message: string; details?: unknown }) => e
  );
  return { code: err.code, message: err.message, details: err.details };
}

describe("resolveShop (enforced)", () => {
  const base = { orgId: ORG, userId: USER, enforced: true };

  it("without a header, uses the only accessible shop", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    await shopIn(SHOP_B, "toko-b", ORG);
    await grant(SHOP_B);
    expect(await resolveShop(db, base)).toEqual({ shopId: SHOP_B, orgWide: false });
  });

  it("without a header and several shops, asks to pick one (400)", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    await shopIn(SHOP_B, "toko-b", ORG);
    await grant(SHOP_A);
    await grant(SHOP_B);
    expect(await rejection(base)).toMatchObject({
      code: 400,
      message: "Pilih toko terlebih dahulu",
    });
    expect(MESSAGES_SHOP_ACCESS.pickShop).toBe("Pilih toko terlebih dahulu");
  });

  it("answers another org's shop and an unknown id the same 403", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    await shopIn(SHOP_C, "toko-c", OTHER_ORG);
    await orgWide();
    const otherOrg = await rejection({ ...base, requested: SHOP_C });
    const unknown = await rejection({ ...base, requested: UNKNOWN });
    const garbage = await rejection({ ...base, requested: "not-a-uuid" });
    expect(otherOrg).toMatchObject({ code: 403, message: "Anda tidak punya akses ke toko ini" });
    expect(unknown).toEqual(otherOrg);
    expect(garbage).toEqual(otherOrg);
  });

  it("refuses a shop of the org the restricted member was not granted", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    await shopIn(SHOP_B, "toko-b", ORG);
    await grant(SHOP_A);
    expect(await rejection({ ...base, requested: SHOP_B })).toMatchObject({
      code: 403,
      message: MESSAGES_SHOP_ACCESS.noAccess,
    });
    expect(await resolveShop(db, { ...base, requested: SHOP_A })).toEqual({
      shopId: SHOP_A,
      orgWide: false,
    });
  });

  it("ignores a grant whose shop moved to another org", async () => {
    await shopIn(SHOP_C, "toko-c", OTHER_ORG);
    await grant(SHOP_C, ORG);
    expect(await rejection({ ...base, requested: SHOP_C })).toMatchObject({ code: 403 });
  });

  it("a restricted member with no shop gets 403 'Belum ada toko untuk akun ini'", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    expect(await rejection(base)).toMatchObject({
      code: 403,
      message: "Belum ada toko untuk akun ini",
    });
  });

  it("an org-wide member who also holds a grant is org-wide and sees every shop", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    await shopIn(SHOP_B, "toko-b", ORG);
    await orgWide();
    await grant(SHOP_A);
    expect(await resolveShop(db, { ...base, requested: SHOP_B })).toEqual({
      shopId: SHOP_B,
      orgWide: true,
    });
  });

  it("org-wide membership of another org grants nothing here", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    await orgWide(OTHER_ORG);
    expect(await rejection(base)).toMatchObject({
      code: 403,
      message: MESSAGES_SHOP_ACCESS.noShop,
    });
  });
});

describe("resolveShop (not enforced: today's rule)", () => {
  const base = { orgId: ORG, userId: USER, enforced: false };

  it("a member with no rows acts in the org's one shop, org-wide", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    expect(await resolveShop(db, base)).toEqual({ shopId: SHOP_A, orgWide: true });
  });

  it("still asks to pick among several and refuses other orgs' shops", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    await shopIn(SHOP_B, "toko-b", ORG);
    await shopIn(SHOP_C, "toko-c", OTHER_ORG);
    expect(await rejection(base)).toMatchObject({ code: 400 });
    expect(await rejection({ ...base, requested: SHOP_C })).toMatchObject({ code: 403 });
    expect(await resolveShop(db, { ...base, requested: SHOP_B })).toEqual({
      shopId: SHOP_B,
      orgWide: true,
    });
  });

  it("an org without a shop gets 403 'Belum ada toko untuk akun ini'", async () => {
    expect(await rejection(base)).toMatchObject({
      code: 403,
      message: MESSAGES_SHOP_ACCESS.noShop,
    });
  });
});

describe("resolveShop (single shop)", () => {
  it("uses the pinned shop without a header, even when enforced and ungranted", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    await shopIn(SHOP_B, "toko-b", ORG);
    expect(
      await resolveShop(db, { orgId: ORG, userId: USER, enforced: true, singleShopId: SHOP_A })
    ).toEqual({ shopId: SHOP_A, orgWide: true });
  });

  it("refuses a header naming another shop, or a token of another org", async () => {
    await shopIn(SHOP_A, "toko-a", ORG);
    await shopIn(SHOP_B, "toko-b", ORG);
    const p = { orgId: ORG, userId: USER, enforced: true, singleShopId: SHOP_A };
    expect(await rejection({ ...p, requested: SHOP_B })).toMatchObject({ code: 403 });
    expect(await rejection({ ...p, orgId: OTHER_ORG })).toMatchObject({
      code: 403,
      message: MESSAGES_SHOP_ACCESS.noAccess,
    });
  });
});
