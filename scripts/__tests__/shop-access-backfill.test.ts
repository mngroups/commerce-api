import { randomUUID } from "node:crypto";
import { createTestDb } from "../../src/__tests__/db.js";
import { seedShop } from "../../src/__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../src/__tests__/helpers.js";
import { orgWideMembers, shopAccess, shops } from "../../src/db/schema/index.js";
import { backfillOrgWide } from "../../src/features/shops/access-backfill.js";
import { AuthServiceError } from "../../src/integrations/auth-service.js";

const member = (user_id: string) => ({
  user_id,
  name: user_id,
  email: `${user_id}@x.com`,
  roles: [],
  active: true,
  can_reset_password: true,
});

describe("backfillOrgWide", () => {
  it("marks every member of every org org-wide, and a second run adds nothing", async () => {
    const t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    await seedShop(t.db, SHOP_B);
    // A second shop in org A must not make org A count twice.
    await t.db.insert(shops).values({
      id: randomUUID(),
      orgId: SHOP_A,
      slug: "toko-a2",
      name: "A2",
    });
    const members: Record<string, string[]> = { [SHOP_A]: ["u1", "u2"], [SHOP_B]: ["u3"] };
    const auth = { listMembers: async (org: string) => (members[org] ?? []).map(member) };

    const first = await backfillOrgWide(t.db, auth);
    expect(first).toMatchObject({ added: 3, already: 0 });
    expect(first.lines).toContain(`org ${SHOP_A}: 2 added, 0 already`);
    expect(first.lines).toContain(`org ${SHOP_B}: 1 added, 0 already`);
    expect(first.lines.at(-1)).toBe("total: 3 added, 0 already, 2 orgs");
    const rows = await t.db.select().from(orgWideMembers);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.createdBy))).toEqual(new Set(["backfill"]));

    members[SHOP_A] = ["u1", "u2", "u4"];
    const second = await backfillOrgWide(t.db, auth);
    expect(second).toMatchObject({ added: 1, already: 3 });
    expect(second.lines).toContain(`org ${SHOP_A}: 1 added, 2 already`);
    expect(await t.db.select().from(orgWideMembers)).toHaveLength(4);
    await t.close();
  });

  it("leaves a member holding any shop access row restricted, across runs", async () => {
    const t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    const [shop] = await t.db.select().from(shops);
    await t.db.insert(shopAccess).values({ orgId: SHOP_A, userId: "client", shopId: shop!.id });
    const auth = { listMembers: async () => ["owner", "client"].map(member) };

    const first = await backfillOrgWide(t.db, auth);
    expect(first).toMatchObject({ added: 1, already: 0 });
    expect(first.lines).toContain(`org ${SHOP_A}: 1 added, 0 already, 1 restricted`);
    const second = await backfillOrgWide(t.db, auth);
    expect(second).toMatchObject({ added: 0, already: 1 });
    const wide = await t.db.select().from(orgWideMembers);
    expect(wide.map((r) => r.userId)).toEqual(["owner"]);
    await t.close();
  });

  it("skips an org auth does not know and still aborts on other errors", async () => {
    const t = await createTestDb();
    await seedShop(t.db, SHOP_A);
    await seedShop(t.db, SHOP_B);
    const unknown = async (org: string) => {
      if (org === SHOP_A) throw new AuthServiceError("auth service answered 404", { status: 404 });
      return [member("u3")];
    };
    const result = await backfillOrgWide(t.db, { listMembers: unknown });
    expect(result).toMatchObject({ added: 1, already: 0 });
    expect(result.lines).toContain(`org ${SHOP_A}: skipped (unknown to auth)`);
    expect(result.lines).toContain(`org ${SHOP_B}: 1 added, 0 already`);

    const broken = async () => {
      throw new AuthServiceError("auth service answered 500", { status: 500 });
    };
    await expect(backfillOrgWide(t.db, { listMembers: broken })).rejects.toThrow("500");
    await t.close();
  });
});
