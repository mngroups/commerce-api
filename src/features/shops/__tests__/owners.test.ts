import { eq, sql } from "drizzle-orm";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { orgWideMembers, outbox, shopAccess, shops } from "../../../db/schema/index.js";
import { type AuthService, AuthServiceError } from "../../../integrations/auth-service.js";
import { MESSAGES_MULTI_SHOP } from "../../shop-access/multi-shop.js";
import { backfillOrgWide } from "../access-backfill.js";

const auth = {
  listMembers: vi.fn<AuthService["listMembers"]>(),
  listRoles: vi.fn<AuthService["listRoles"]>(),
  addMember: vi.fn<AuthService["addMember"]>(),
  setMemberRoles: vi.fn<AuthService["setMemberRoles"]>(),
  setMemberLimit: vi.fn<AuthService["setMemberLimit"]>(),
  removeMember: vi.fn<AuthService["removeMember"]>(),
};
const h = setupApp(
  { AUTH_STAFF_LIMITS: "on", SHOP_ACCESS_ENFORCED: "true" },
  { authService: auth as unknown as AuthService }
);
const OPERATOR = ["platform:all"];
const ORG = "00000000-0000-4000-8000-0000000000a0";
const ROLE = "00000000-0000-4000-8000-0000000000c1";
const OTHER_ROLE = "00000000-0000-4000-8000-0000000000c2";
const OWNER_ROLE = {
  id: ROLE,
  name: "Pemilik Toko",
  description: "",
  permissions: ["shop.order:view"],
};
const person = (user_id: string, name = "Budi", roles: { id: string; name: string }[] = []) => ({
  user_id,
  name,
  email: `${user_id}@x.com`,
  roles,
  active: true,
  can_reset_password: true,
});
const OWNER_OF = [{ id: ROLE, name: "Pemilik Toko" }];
const BODY = { email: "Budi@X.com", name: "Budi" };

const call = async (
  method: "GET" | "POST" | "DELETE",
  path = "",
  payload?: object,
  shopId = SHOP_A,
  permissions = OPERATOR
) =>
  h().app.inject({
    method,
    url: `/v1/platform/shops/${shopId}/owners${path}`,
    payload,
    headers: await h().as(permissions),
  });
const held = async (userId: string) =>
  (await h().db.select().from(shopAccess).where(eq(shopAccess.userId, userId)))
    .map((a) => a.shopId)
    .sort();

beforeEach(async () => {
  for (const fn of Object.values(auth)) fn.mockReset();
  auth.listRoles.mockResolvedValue([OWNER_ROLE]);
  auth.listMembers.mockResolvedValue([]);
  auth.setMemberLimit.mockResolvedValue({ used: 0 });
  auth.setMemberRoles.mockImplementation(async (_o, _a, userId, roleIds) =>
    person(
      userId,
      "Budi",
      roleIds.map((id) => ({ id, name: id === ROLE ? "Pemilik Toko" : "Lain" }))
    )
  );
  for (const [id, slug] of [
    [SHOP_A, "toko-a"],
    [SHOP_B, "toko-b"],
  ] as const) {
    await seedShop(h().db, id, slug);
    await h().db.update(shops).set({ orgId: ORG }).where(eq(shops.id, id));
    await seedSubscription(h().db, id, { plan: "multichannel" });
  }
});

describe("GET /v1/platform/shops/:id/owners", () => {
  it("lists only restricted owner-role holders of this shop, with their shop count", async () => {
    auth.listMembers.mockResolvedValue([
      person("o1", "Satu", OWNER_OF),
      person("o2", "Dua", OWNER_OF),
      person("staf", "Staf"),
      person("wide", "Wide", OWNER_OF),
      person("b-only", "B", OWNER_OF),
    ]);
    await h()
      .db.insert(shopAccess)
      .values([
        { orgId: ORG, userId: "o1", shopId: SHOP_A },
        { orgId: ORG, userId: "o1", shopId: SHOP_B },
        { orgId: ORG, userId: "o2", shopId: SHOP_A },
        { orgId: ORG, userId: "staf", shopId: SHOP_A },
        { orgId: ORG, userId: "b-only", shopId: SHOP_B },
      ]);
    await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "wide" });
    const res = await call("GET");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.items).toEqual([
      { user_id: "o1", name: "Satu", email: "o1@x.com", active: true, shop_count: 2 },
      { user_id: "o2", name: "Dua", email: "o2@x.com", active: true, shop_count: 1 },
    ]);
  });

  it("answers 404 for a shop that does not exist", async () => {
    const res = await call("GET", "", undefined, "00000000-0000-4000-8000-0000000000ff");
    expect(res.statusCode).toBe(404);
  });
});

describe("POST /v1/platform/shops/:id/owners", () => {
  it("adds a new person as owner: 201 with the temporary password", async () => {
    auth.addMember.mockResolvedValue({
      member: person("user-9", "Budi", OWNER_OF),
      created: true,
      temporary_password: "Rahasia-1",
    });
    const res = await call("POST", "", BODY);
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toEqual({
      owner: {
        user_id: "user-9",
        name: "Budi",
        email: "user-9@x.com",
        active: true,
        shop_count: 1,
      },
      temporary_password: "Rahasia-1",
    });
    expect(auth.addMember).toHaveBeenCalledWith(ORG, "user-1", {
      email: "budi@x.com",
      name: "Budi",
      role_ids: [ROLE],
    });
    expect(await held("user-9")).toEqual([SHOP_A]);
  });

  it("the same email again is a 200 no-op: no password, one grant", async () => {
    auth.addMember.mockResolvedValue({
      member: person("user-9", "Budi", OWNER_OF),
      created: true,
      temporary_password: "Rahasia-1",
    });
    await call("POST", "", BODY);
    auth.addMember.mockReset();
    auth.listMembers.mockResolvedValue([
      { ...person("user-9", "Budi", OWNER_OF), email: "budi@x.com" },
    ]);
    const res = await call("POST", "", BODY);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.temporary_password).toBeUndefined();
    expect(res.json().data.owner.user_id).toBe("user-9");
    expect(auth.addMember).not.toHaveBeenCalled();
    expect(auth.setMemberRoles).not.toHaveBeenCalled();
    expect(await h().db.select().from(shopAccess)).toHaveLength(1);
  });

  it("a restricted member of another shop gains the role and this shop", async () => {
    auth.listMembers.mockResolvedValue([
      { ...person("user-7", "Budi", [{ id: OTHER_ROLE, name: "Kasir" }]), email: "budi@x.com" },
    ]);
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "user-7", shopId: SHOP_B });
    const res = await call("POST", "", BODY);
    expect(res.statusCode).toBe(200);
    expect(auth.setMemberRoles).toHaveBeenCalledWith(ORG, "user-1", "user-7", [OTHER_ROLE, ROLE]);
    expect(res.json().data.owner.shop_count).toBe(2);
    expect(await held("user-7")).toEqual([SHOP_A, SHOP_B].sort());
  });

  it("an org-wide member becomes a restricted owner of only this shop", async () => {
    auth.listMembers.mockResolvedValue([{ ...person("wide"), email: "budi@x.com" }]);
    await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "wide" });
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "wide", shopId: SHOP_B });
    const res = await call("POST", "", BODY);
    expect(res.statusCode).toBe(200);
    expect(
      await h().db.select().from(orgWideMembers).where(eq(orgWideMembers.userId, "wide"))
    ).toHaveLength(0);
    expect(await held("wide")).toEqual([SHOP_A]);
    expect(auth.setMemberRoles).toHaveBeenCalledWith(ORG, "user-1", "wide", [ROLE]);
    const queued = await h().db.select().from(outbox);
    expect(queued.map((row) => row.topic)).toContain("staff_limit.changed");
  });

  it("answers 409 with the staff-limit copy when the shop's plan is full", async () => {
    await h().db.execute(
      sql`update shop_subscriptions set plan_code = 'mulai' where shop_id = ${SHOP_A}`
    );
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "penuh", shopId: SHOP_A });
    const res = await call("POST", "", BODY);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("Batas 1 staf");
    expect(auth.addMember).not.toHaveBeenCalled();
  });

  it("refuses 409 for an org-wide member when the shop is full, narrowing nothing", async () => {
    await h().db.execute(
      sql`update shop_subscriptions set plan_code = 'mulai' where shop_id = ${SHOP_A}`
    );
    auth.listMembers.mockResolvedValue([{ ...person("wide"), email: "budi@x.com" }]);
    await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "wide" });
    await h()
      .db.insert(shopAccess)
      .values([
        { orgId: ORG, userId: "penuh", shopId: SHOP_A },
        { orgId: ORG, userId: "wide", shopId: SHOP_B },
      ]);
    const wideRows = () =>
      h().db.select().from(orgWideMembers).where(eq(orgWideMembers.userId, "wide"));
    const before = await wideRows();
    const res = await call("POST", "", BODY);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("Batas 1 staf");
    expect(await wideRows()).toEqual(before);
    expect(before).toHaveLength(1);
    expect(await held("wide")).toEqual([SHOP_B]);
    expect(auth.setMemberRoles).not.toHaveBeenCalled();
  });

  it("refuses 409 needsMultichannel for an owner of a mulai shop, writing nothing", async () => {
    await h().db.execute(
      sql`update shop_subscriptions set plan_code = 'mulai' where shop_id = ${SHOP_B}`
    );
    auth.listMembers.mockResolvedValue([{ ...person("user-7"), email: "budi@x.com" }]);
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "user-7", shopId: SHOP_B });
    const res = await call("POST", "", BODY);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_MULTI_SHOP.needsMultichannel("Budi"));
    expect(auth.setMemberRoles).not.toHaveBeenCalled();
    expect(await held("user-7")).toEqual([SHOP_B]);
  });

  it("answers 422 when auth has no Pemilik Toko role", async () => {
    auth.listRoles.mockResolvedValue([]);
    expect((await call("POST", "", BODY)).statusCode).toBe(422);
  });

  it("answers 404 for a shop that does not exist", async () => {
    const res = await call("POST", "", BODY, "00000000-0000-4000-8000-0000000000ff");
    expect(res.statusCode).toBe(404);
  });

  it("answers 503 when auth cannot list members", async () => {
    auth.listMembers.mockRejectedValue(new AuthServiceError("down"));
    expect((await call("POST", "", BODY)).statusCode).toBe(503);
  });

  it("passes on auth's refusal to add the person", async () => {
    auth.addMember.mockRejectedValue(
      new AuthServiceError("refused", { status: 422, publicMessage: "Email tidak valid" })
    );
    const res = await call("POST", "", BODY);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Email tidak valid");
  });

  it("answers 503 when auth fails otherwise while adding", async () => {
    auth.addMember.mockRejectedValue(new AuthServiceError("down"));
    expect((await call("POST", "", BODY)).statusCode).toBe(503);
    expect(await h().db.select().from(shopAccess)).toHaveLength(0);
  });
});

describe("DELETE /v1/platform/shops/:id/owners/:userId", () => {
  it("revokes this shop only and keeps the others", async () => {
    auth.listMembers.mockResolvedValue([person("o1", "Satu", OWNER_OF)]);
    await h()
      .db.insert(shopAccess)
      .values([
        { orgId: ORG, userId: "o1", shopId: SHOP_A },
        { orgId: ORG, userId: "o1", shopId: SHOP_B },
      ]);
    const res = await call("DELETE", "/o1");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ user_id: "o1" });
    expect(await held("o1")).toEqual([SHOP_B]);
    expect(auth.removeMember).not.toHaveBeenCalled();
  });

  it("removes an owner from the org with their last shop, so the backfill cannot widen them", async () => {
    let members = [person("o1", "Satu", OWNER_OF)];
    auth.listMembers.mockImplementation(async () => members);
    auth.removeMember.mockImplementation(async (_o, _a, userId) => {
      members = members.filter((m) => m.user_id !== userId);
    });
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "o1", shopId: SHOP_A });
    const res = await call("DELETE", "/o1");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ user_id: "o1" });
    expect(auth.removeMember).toHaveBeenCalledWith(ORG, "user-1", "o1");
    expect(await held("o1")).toEqual([]);
    await backfillOrgWide(h().db, auth);
    expect(await h().db.select().from(orgWideMembers)).toEqual([]);
  });

  it("keeps the grant when auth cannot remove the owner from the org", async () => {
    auth.listMembers.mockResolvedValue([person("o1", "Satu", OWNER_OF)]);
    auth.removeMember.mockRejectedValue(new AuthServiceError("down"));
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "o1", shopId: SHOP_A });
    expect((await call("DELETE", "/o1")).statusCode).toBe(503);
    expect(await held("o1")).toEqual([SHOP_A]);
  });

  it("answers 404 for someone who is not an owner of this shop", async () => {
    auth.listMembers.mockResolvedValue([person("staf", "Staf")]);
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "staf", shopId: SHOP_A });
    const res = await call("DELETE", "/staf");
    expect(res.statusCode).toBe(404);
    expect(await held("staf")).toEqual([SHOP_A]);
    const missing = await call("DELETE", "/ghost");
    expect(missing.statusCode).toBe(404);
  });

  it("answers 404 for an owner of another shop only", async () => {
    auth.listMembers.mockResolvedValue([person("o1", "Satu", OWNER_OF)]);
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "o1", shopId: SHOP_B });
    expect((await call("DELETE", "/o1")).statusCode).toBe(404);
    expect(await h().db.select().from(shopAccess).where(eq(shopAccess.userId, "o1"))).toHaveLength(
      1
    );
  });
});

describe("permission", () => {
  it("answers 403 without platform.shop:manage", async () => {
    const own = ["shop.order:view"];
    expect((await call("GET", "", undefined, SHOP_A, own)).statusCode).toBe(403);
    expect((await call("POST", "", BODY, SHOP_A, own)).statusCode).toBe(403);
    expect((await call("DELETE", "/o1", undefined, SHOP_A, own)).statusCode).toBe(403);
  });
});
