import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import type { Db } from "../../../db/client.js";
import { orgWideMembers, outbox, shopAccess, shops } from "../../../db/schema/index.js";
import { AuthServiceError } from "../../../integrations/auth-service.js";
import { narrowOwners, TIDY_ACTOR } from "../owner-tidy.js";
import { resolveShop } from "../resolve.js";

const ORG = SHOP_A;
const person = (user_id: string, role: string) => ({
  user_id,
  name: user_id,
  email: `${user_id}@x.com`,
  roles: [{ id: role, name: role }],
  active: true,
  can_reset_password: true,
});
const owner = (id: string) => person(id, "Pemilik Toko");

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: Db;
beforeEach(async () => {
  t = await createTestDb();
  db = t.db;
  await seedShop(db, SHOP_A);
  await db.delete(orgWideMembers);
});
afterEach(() => t.close());

const wide = (...ids: string[]) =>
  db.insert(orgWideMembers).values(ids.map((userId) => ({ orgId: ORG, userId })));
const wideIds = async () => (await db.select().from(orgWideMembers)).map((r) => r.userId);
const secondShop = async () => {
  await seedShop(db, SHOP_B);
  await db.delete(orgWideMembers);
  await db.update(shops).set({ orgId: ORG }).where(eq(shops.id, SHOP_B));
};

describe("narrowOwners", () => {
  it("gives an org-wide owner the org's only shop, and leaves partner staff org-wide", async () => {
    await wide("o1", "staff");
    const auth = { listMembers: async () => [owner("o1"), person("staff", "Admin")] };
    expect(await narrowOwners(db, { auth, limitStaff: true })).toEqual({
      narrowed: [{ orgId: ORG, userId: "o1" }],
      withoutShop: [],
    });
    expect(await wideIds()).toEqual(["staff"]);
    expect(await db.select().from(shopAccess)).toMatchObject([
      { orgId: ORG, userId: "o1", shopId: SHOP_A, createdBy: TIDY_ACTOR },
    ]);
    expect((await db.select().from(outbox)).map((e) => e.topic)).toEqual(["staff_limit.changed"]);
    expect(await narrowOwners(db, { auth })).toEqual({ narrowed: [], withoutShop: [] });
  });

  it("keeps an owner's granted shop only: the org's other shop is refused", async () => {
    await secondShop();
    await wide("o1");
    await db.insert(shopAccess).values({ orgId: ORG, userId: "o1", shopId: SHOP_B });
    await narrowOwners(db, { auth: { listMembers: async () => [owner("o1")] } });
    const p = { orgId: ORG, userId: "o1" };
    expect(await resolveShop(db, p)).toEqual({ shopId: SHOP_B, orgWide: false });
    await expect(resolveShop(db, { ...p, requested: SHOP_A })).rejects.toMatchObject({ code: 403 });
  });

  it("guesses no shop among several: the owner is reported and has none", async () => {
    await secondShop();
    await wide("o1");
    const result = await narrowOwners(db, { auth: { listMembers: async () => [owner("o1")] } });
    expect(result.withoutShop).toEqual([{ orgId: ORG, userId: "o1" }]);
    expect(await db.select().from(shopAccess)).toEqual([]);
    expect(await wideIds()).toEqual([]);
  });

  it("skips an org auth does not know and aborts on other errors", async () => {
    await wide("o1");
    const failing = (status: number) => ({
      listMembers: async () => {
        throw new AuthServiceError("x", { status });
      },
    });
    expect((await narrowOwners(db, { auth: failing(404) })).narrowed).toEqual([]);
    await expect(narrowOwners(db, { auth: failing(500) })).rejects.toThrow("x");
    expect(await wideIds()).toEqual(["o1"]);
  });
});
