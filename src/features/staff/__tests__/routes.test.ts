import { and, eq } from "drizzle-orm";
import { seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { orgWideMembers, shopAccess, shops } from "../../../db/schema/index.js";
import { type AuthService, AuthServiceError } from "../../../integrations/auth-service.js";
import { MESSAGES_STAFF } from "../service.js";

const ID = "00000000-0000-4000-8000-0000000000b1";
const ROLE = "00000000-0000-4000-8000-0000000000c1";
const ME = "user-1";
const member = (user_id: string, name = "Budi") => ({
  user_id,
  name,
  email: `${name.toLowerCase()}@x.com`,
  roles: [{ id: ROLE, name: "Kasir" }],
  active: true,
  can_reset_password: true,
});

const auth = {
  listMembers: vi.fn<AuthService["listMembers"]>(),
  listRoles: vi.fn<AuthService["listRoles"]>(),
  listOrgs: vi.fn<AuthService["listOrgs"]>(),
  addMember: vi.fn<AuthService["addMember"]>(),
  setMemberLimit: vi.fn<AuthService["setMemberLimit"]>(),
  setMemberRoles: vi.fn<AuthService["setMemberRoles"]>(),
  setMemberActive: vi.fn<AuthService["setMemberActive"]>(),
  removeMember: vi.fn<AuthService["removeMember"]>(),
  resetMemberPassword: vi.fn<AuthService["resetMemberPassword"]>(),
};
const MANAGE = ["shop.staff:manage"];
const KASIR = { id: ROLE, name: "Kasir", description: "", permissions: ["shop.order:view"] };

function resetAuth(members: ReturnType<typeof member>[]) {
  for (const fn of Object.values(auth)) fn.mockReset();
  auth.listMembers.mockResolvedValue(members);
  auth.listRoles.mockResolvedValue([KASIR]);
  auth.addMember.mockResolvedValue({
    member: member(ID),
    created: true,
    temporary_password: "Rahasia-1",
  });
  auth.setMemberRoles.mockImplementation(async (_org, _actor, userId) => member(userId));
  auth.setMemberActive.mockImplementation(async (_org, _actor, userId) => member(userId));
  auth.removeMember.mockResolvedValue(undefined);
  auth.setMemberLimit.mockResolvedValue({ used: 1 });
  auth.resetMemberPassword.mockResolvedValue({ temporary_password: "Rahasia-2" });
}

const NEW = { email: " Budi@X.com ", name: " Budi ", role_ids: [ROLE] };

describe("shop staff (org-wide members)", () => {
  const h = setupApp({}, { authService: auth as unknown as AuthService });

  beforeEach(async () => {
    // The caller acts in its org's shop, so the org needs one.
    await seedShop(h().db, SHOP_A);
    await seedShop(h().db, SHOP_B);
    await h()
      .db.insert(orgWideMembers)
      .values([SHOP_A, SHOP_B].map((orgId) => ({ orgId, userId: ID })));
    resetAuth([member(ID), member(ME)]);
  });

  const call = async (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    payload?: object,
    as: { permissions?: string[]; orgId?: string } = {}
  ) =>
    h().app.inject({
      method,
      url: `/v1/shop/staff${path}`,
      payload,
      headers: await h().as(as.permissions ?? MANAGE, as.orgId ? { orgId: as.orgId } : undefined),
    });
  const ROUTES = [
    ["GET", ""],
    ["GET", "/roles"],
    ["POST", "", NEW],
    ["PUT", `/${ID}/roles`, { role_ids: [ROLE] }],
    ["POST", `/${ID}/activate`],
    ["POST", `/${ID}/deactivate`],
    ["POST", `/${ID}/remove`],
    ["POST", `/${ID}/reset-password`],
    ["POST", `/${ID}/access`],
    ["DELETE", `/${ID}/access`],
    ["PUT", `/${ID}/org-wide`, { org_wide: true }],
  ] as const;

  it("lists the people as org-wide, marks the caller, and has nobody unassigned", async () => {
    const res = await call("GET", "");
    expect(res.statusCode).toBe(200);
    const { items, unassigned } = res.json().data;
    expect(
      items.map((m: { user_id: string; is_self: boolean; access: string }) => [
        m.user_id,
        m.is_self,
        m.access,
      ])
    ).toEqual([
      [ID, false, "org_wide"],
      [ME, true, "org_wide"],
    ]);
    expect(unassigned).toEqual([]);
    expect(auth.listMembers).toHaveBeenCalledWith(SHOP_A);
    const roles = await call("GET", "/roles");
    expect(roles.json().data.items).toEqual([KASIR]);
  });

  it("adds a person, grants this shop, and shows the temporary password once, uncached", async () => {
    const res = await call("POST", "", NEW);
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json().data).toEqual({
      member: { ...member(ID), is_self: false, access: "org_wide", shop_ids: [SHOP_A] },
      created: true,
      temporary_password: "Rahasia-1",
    });
    expect(auth.addMember).toHaveBeenCalledWith(SHOP_A, ME, {
      email: "budi@x.com",
      name: "Budi",
      role_ids: [ROLE],
    });
    const rows = await h().db.select().from(shopAccess);
    expect(rows).toMatchObject([{ orgId: SHOP_A, userId: ID, shopId: SHOP_A, createdBy: ME }]);
  });

  it("changes roles, access and password through monexa-auth", async () => {
    expect((await call("PUT", `/${ID}/roles`, { role_ids: [ROLE] })).statusCode).toBe(200);
    expect(auth.setMemberRoles).toHaveBeenCalledWith(SHOP_A, ME, ID, [ROLE]);
    await call("POST", `/${ID}/deactivate`);
    expect(auth.setMemberActive).toHaveBeenLastCalledWith(SHOP_A, ME, ID, false);
    await call("POST", `/${ID}/activate`);
    expect(auth.setMemberActive).toHaveBeenLastCalledWith(SHOP_A, ME, ID, true);
    expect((await call("POST", `/${ID}/remove`)).json().data).toEqual({
      user_id: ID,
      removed_from_org: true,
    });
    expect(auth.removeMember).toHaveBeenCalledWith(SHOP_A, ME, ID);
    const reset = await call("POST", `/${ID}/reset-password`);
    expect(reset.json().data).toEqual({ temporary_password: "Rahasia-2" });
    expect(reset.headers["cache-control"]).toBe("no-store");
  });

  it("never removes from the org on revoke of an org-wide member", async () => {
    await h().db.insert(shopAccess).values({ orgId: SHOP_A, userId: ID, shopId: SHOP_A });
    const res = await call("DELETE", `/${ID}/access`);
    expect(res.json().data).toEqual({ user_id: ID, removed_from_org: false });
    expect(auth.removeMember).not.toHaveBeenCalled();
    expect(await h().db.select().from(shopAccess)).toEqual([]);
  });

  it("takes the shop and the actor from the token, never from the body", async () => {
    const forged = { org_id: SHOP_A, shop_id: SHOP_A, actor_user_id: "someone-else" };
    await call("POST", "", { ...NEW, ...forged }, { orgId: SHOP_B });
    expect(auth.addMember).toHaveBeenCalledWith(SHOP_B, ME, {
      email: "budi@x.com",
      name: "Budi",
      role_ids: [ROLE],
    });
    await call("POST", `/${ID}/remove`, forged, { orgId: SHOP_B });
    expect(auth.removeMember).toHaveBeenCalledWith(SHOP_B, ME, ID);
  });

  it.each(ROUTES)("needs shop.staff:manage: %s %s", async (method, path, body?: object) => {
    const permissions = ["shop.settings:manage", "shop.order:view"];
    expect((await call(method, path, body, { permissions })).statusCode).toBe(403);
    for (const fn of Object.values(auth)) expect(fn).not.toHaveBeenCalled();
  });

  it("refuses a person without a role", async () => {
    expect((await call("POST", "", { ...NEW, role_ids: [] })).statusCode).toBe(422);
    expect((await call("PUT", `/${ID}/roles`, { role_ids: [] })).statusCode).toBe(422);
  });

  it.each([403, 404, 409, 422])("passes monexa-auth's refusal %i on", async (status) => {
    auth.addMember.mockRejectedValue(
      new AuthServiceError("x", { status, reason: "why", publicMessage: "Batas 5 staf" })
    );
    const res = await call("POST", "", NEW);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ message: "Batas 5 staf", data: { reason: "why" } });
    expect(await h().db.select().from(shopAccess)).toEqual([]);
  });

  it.each([401, 429, 500, undefined])(
    "answers 503 when monexa-auth fails with %s",
    async (status) => {
      auth.listMembers.mockRejectedValue(
        new AuthServiceError("internal detail", { status, publicMessage: "internal detail" })
      );
      const res = await call("GET", "");
      expect(res.statusCode).toBe(503);
      expect(res.json().message).toBe(MESSAGES_STAFF.unavailable);
      expect(res.body).not.toContain("internal detail");
    }
  );
});

describe("shop staff per shop (restricted members)", () => {
  const h = setupApp({}, { authService: auth as unknown as AuthService });

  const ORG = "00000000-0000-4000-8000-0000000000f1";
  const OWNER = "00000000-0000-4000-8000-0000000000a1"; // org-wide manager (the partner)
  const CLIENT = "00000000-0000-4000-8000-0000000000a2"; // restricted manager of shop A (client owner)
  const WIDE = "00000000-0000-4000-8000-0000000000d1"; // org-wide
  const ONLY_A = "00000000-0000-4000-8000-0000000000d2";
  const A_AND_B = "00000000-0000-4000-8000-0000000000d3";
  const ONLY_B = "00000000-0000-4000-8000-0000000000d4";
  const LOOSE = "00000000-0000-4000-8000-0000000000d5"; // in the org, no shop yet
  const ADMIN = {
    id: "00000000-0000-4000-8000-0000000000c2",
    name: "Admin",
    description: "",
    permissions: ["shop.order:view", "platform.shop:manage"],
  };

  beforeEach(async () => {
    const db = h().db;
    for (const [id, slug] of [
      [SHOP_A, "toko-a"],
      [SHOP_B, "toko-b"],
    ] as const) {
      await seedShop(db, id, slug);
      await db.update(shops).set({ orgId: ORG }).where(eq(shops.id, id));
    }
    await db.insert(orgWideMembers).values([
      { orgId: ORG, userId: OWNER },
      { orgId: ORG, userId: WIDE },
    ]);
    await db.insert(shopAccess).values([
      { orgId: ORG, userId: CLIENT, shopId: SHOP_A },
      { orgId: ORG, userId: ONLY_A, shopId: SHOP_A },
      { orgId: ORG, userId: A_AND_B, shopId: SHOP_A },
      { orgId: ORG, userId: A_AND_B, shopId: SHOP_B },
      { orgId: ORG, userId: ONLY_B, shopId: SHOP_B },
    ]);
    resetAuth([
      member(OWNER, "Owner"),
      member(CLIENT, "Client"),
      member(WIDE, "Wide"),
      member(ONLY_A, "Ana"),
      member(A_AND_B, "Abi"),
      member(ONLY_B, "Bea"),
      member(LOOSE, "Loose"),
    ]);
    auth.listRoles.mockResolvedValue([KASIR, ADMIN]);
  });

  const call = async (
    sub: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    payload?: object,
    shopId: string = SHOP_A
  ) =>
    h().app.inject({
      method,
      url: `/v1/shop/staff${path}`,
      payload,
      headers: { ...(await h().as(MANAGE, { orgId: ORG, sub })), "x-omza-shop": shopId },
    });
  const ids = (list: { user_id: string }[]) => list.map((m) => m.user_id);
  const accessRows = (userId: string) =>
    h().db.select().from(shopAccess).where(eq(shopAccess.userId, userId));
  const isOrgWide = async (userId: string) =>
    (
      await h()
        .db.select()
        .from(orgWideMembers)
        .where(and(eq(orgWideMembers.orgId, ORG), eq(orgWideMembers.userId, userId)))
    ).length === 1;

  it("a restricted manager sees this shop's restricted people only, no org-wide name", async () => {
    const res = await call(CLIENT, "GET", "");
    expect(res.statusCode).toBe(200);
    const { items, unassigned } = res.json().data;
    expect(ids(items)).toEqual([CLIENT, ONLY_A, A_AND_B]);
    expect(unassigned).toEqual([]);
    expect(res.body).not.toContain("Owner");
    expect(res.body).not.toContain("Wide");
    // Shop B is not the client's: it does not show in what they see.
    const abi = items.find((m: { user_id: string }) => m.user_id === A_AND_B);
    expect(abi).toMatchObject({ access: "shop", shop_ids: [SHOP_A] });
    expect(auth.listMembers).toHaveBeenCalledWith(ORG);
  });

  it("an org-wide manager sees this shop's people and the org members with no shop", async () => {
    const res = await call(OWNER, "GET", "", undefined, SHOP_B);
    const { items, unassigned } = res.json().data;
    expect(ids(items)).toEqual([OWNER, WIDE, A_AND_B, ONLY_B]);
    expect(items.find((m: { user_id: string }) => m.user_id === A_AND_B).shop_ids).toEqual(
      [SHOP_A, SHOP_B].sort()
    );
    expect(ids(unassigned)).toEqual([LOOSE]);
    expect(unassigned[0]).toMatchObject({ access: "shop", shop_ids: [] });
  });

  it.each([
    ["PUT", "/roles", { role_ids: [ROLE] }],
    ["POST", "/activate"],
    ["POST", "/deactivate"],
    ["POST", "/remove"],
    ["POST", "/reset-password"],
    ["POST", "/access"],
    ["DELETE", "/access"],
  ] as const)(
    "a restricted manager cannot %s %s an org-wide member, nor one also in shop B",
    async (method, path, body?: object) => {
      for (const target of [WIDE, A_AND_B, ONLY_B]) {
        const res = await call(CLIENT, method, `/${target}${path}`, body);
        expect(res.statusCode).toBe(403);
        expect(res.json().message).toBe("Anda tidak punya akses ke toko ini");
      }
      for (const fn of [
        auth.setMemberRoles,
        auth.setMemberActive,
        auth.removeMember,
        auth.resetMemberPassword,
      ]) {
        expect(fn).not.toHaveBeenCalled();
      }
      expect(await accessRows(A_AND_B)).toHaveLength(2);
      expect(await accessRows(ONLY_B)).toHaveLength(1);
    }
  );

  it("a restricted manager acts on a member whose every shop they hold, in the org", async () => {
    const res = await call(CLIENT, "PUT", `/${ONLY_A}/roles`, { role_ids: [ROLE] });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ user_id: ONLY_A, access: "shop", shop_ids: [SHOP_A] });
    expect(auth.setMemberRoles).toHaveBeenCalledWith(ORG, CLIENT, ONLY_A, [ROLE]);
    expect((await call(CLIENT, "POST", `/${ONLY_A}/reset-password`)).statusCode).toBe(200);
    expect(auth.resetMemberPassword).toHaveBeenCalledWith(ORG, CLIENT, ONLY_A);
  });

  it("a restricted manager only gets and gives shop roles, and never org-wide", async () => {
    const roles = await call(CLIENT, "GET", "/roles");
    expect(roles.json().data.items).toEqual([KASIR]);
    expect((await call(OWNER, "GET", "/roles")).json().data.items).toEqual([KASIR, ADMIN]);

    const setAdmin = await call(CLIENT, "PUT", `/${ONLY_A}/roles`, { role_ids: [ADMIN.id] });
    expect(setAdmin.statusCode).toBe(403);
    expect(setAdmin.json().message).toBe(MESSAGES_STAFF.roleNotAllowed);
    const addAdmin = await call(CLIENT, "POST", "", { ...NEW, role_ids: [ADMIN.id] });
    expect(addAdmin.statusCode).toBe(403);
    const addWide = await call(CLIENT, "POST", "", { ...NEW, org_wide: true });
    expect(addWide.statusCode).toBe(403);
    const makeWide = await call(CLIENT, "PUT", `/${ONLY_A}/org-wide`, { org_wide: true });
    expect(makeWide.statusCode).toBe(403);
    expect(auth.setMemberRoles).not.toHaveBeenCalled();
    expect(auth.addMember).not.toHaveBeenCalled();
    expect(await isOrgWide(ONLY_A)).toBe(false);
  });

  it("a restricted manager's new member gets this shop only", async () => {
    const res = await call(CLIENT, "POST", "", NEW);
    expect(res.statusCode).toBe(201);
    expect(res.json().data.member).toMatchObject({ access: "shop", shop_ids: [SHOP_A] });
    expect(auth.addMember).toHaveBeenCalledWith(ORG, CLIENT, {
      email: "budi@x.com",
      name: "Budi",
      role_ids: [ROLE],
    });
    expect(await accessRows(ID)).toMatchObject([{ orgId: ORG, shopId: SHOP_A, createdBy: CLIENT }]);
  });

  it("an org-wide manager adds an org-wide member", async () => {
    const res = await call(OWNER, "POST", "", { ...NEW, org_wide: true });
    expect(res.json().data.member).toMatchObject({ access: "org_wide" });
    expect(await isOrgWide(ID)).toBe(true);
    expect(await accessRows(ID)).toEqual([]);
  });

  it("revoking a member's last shop also removes them from the org", async () => {
    const res = await call(CLIENT, "DELETE", `/${ONLY_A}/access`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ user_id: ONLY_A, removed_from_org: true });
    expect(auth.removeMember).toHaveBeenCalledWith(ORG, CLIENT, ONLY_A);
    expect(await accessRows(ONLY_A)).toEqual([]);
  });

  it("revoking when the member still holds shop B keeps them in the org", async () => {
    const res = await call(OWNER, "DELETE", `/${A_AND_B}/access`);
    expect(res.json().data).toEqual({ user_id: A_AND_B, removed_from_org: false });
    expect(auth.removeMember).not.toHaveBeenCalled();
    expect(await accessRows(A_AND_B)).toMatchObject([{ shopId: SHOP_B }]);
  });

  it("keeps the grant when monexa-auth refuses the removal", async () => {
    auth.removeMember.mockRejectedValue(new AuthServiceError("x", { status: 409 }));
    expect((await call(CLIENT, "DELETE", `/${ONLY_A}/access`)).statusCode).toBe(409);
    expect(await accessRows(ONLY_A)).toHaveLength(1);
  });

  it("'remove' by a restricted manager revokes this shop", async () => {
    const res = await call(CLIENT, "POST", `/${ONLY_A}/remove`);
    expect(res.json().data).toEqual({ user_id: ONLY_A, removed_from_org: true });
    expect(auth.removeMember).toHaveBeenCalledWith(ORG, CLIENT, ONLY_A);
  });

  it("'remove' by an org-wide manager takes the member out of the org and every shop", async () => {
    const res = await call(OWNER, "POST", `/${A_AND_B}/remove`);
    expect(res.json().data).toEqual({ user_id: A_AND_B, removed_from_org: true });
    expect(auth.removeMember).toHaveBeenCalledWith(ORG, OWNER, A_AND_B);
    expect(await accessRows(A_AND_B)).toEqual([]);
  });

  it("refuses a grant onto a second shop unless both are Multi-channel", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    await seedSubscription(h().db, SHOP_B, { plan: "multichannel" });
    const res = await call(OWNER, "POST", `/${ONLY_A}/access`, undefined, SHOP_B);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(
      "Ana sudah memegang toko lain. Pemilik dengan banyak toko butuh paket Multi-channel di semua tokonya."
    );
    expect(await accessRows(ONLY_A)).toHaveLength(1);
  });

  it("an org-wide member granted another shop does not trip the multi-shop rule", async () => {
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" });
    await seedSubscription(h().db, SHOP_B, { plan: "mulai" });
    expect((await call(OWNER, "POST", `/${WIDE}/access`, undefined, SHOP_B)).statusCode).toBe(200);
  });

  it("an org-wide manager grants this shop to a member with none", async () => {
    const res = await call(OWNER, "POST", `/${LOOSE}/access`, undefined, SHOP_B);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ user_id: LOOSE, access: "shop", shop_ids: [SHOP_B] });
    expect(await accessRows(LOOSE)).toMatchObject([
      { orgId: ORG, shopId: SHOP_B, createdBy: OWNER },
    ]);
    const stranger = "00000000-0000-4000-8000-0000000000e9";
    expect((await call(OWNER, "POST", `/${stranger}/access`)).statusCode).toBe(404);
    expect(await accessRows(stranger)).toEqual([]);
  });

  it("an org-wide manager makes a member org-wide, and restricts them to this shop", async () => {
    const wide = await call(OWNER, "PUT", `/${A_AND_B}/org-wide`, { org_wide: true });
    expect(wide.json().data).toMatchObject({ access: "org_wide" });
    expect(await isOrgWide(A_AND_B)).toBe(true);
    const back = await call(OWNER, "PUT", `/${A_AND_B}/org-wide`, { org_wide: false }, SHOP_B);
    expect(back.json().data).toMatchObject({ access: "shop", shop_ids: [SHOP_B] });
    expect(await isOrgWide(A_AND_B)).toBe(false);
    expect(await accessRows(A_AND_B)).toMatchObject([{ shopId: SHOP_B }]);
  });

  it("nobody changes their own shop access", async () => {
    const own = await call(OWNER, "PUT", `/${OWNER}/org-wide`, { org_wide: false });
    expect(own.statusCode).toBe(403);
    expect(own.json().message).toBe(MESSAGES_STAFF.self);
    expect((await call(CLIENT, "DELETE", `/${CLIENT}/access`)).statusCode).toBe(403);
    const remove = await call(CLIENT, "POST", `/${CLIENT}/remove`);
    expect(remove.statusCode).toBe(403);
    expect(remove.json().message).toBe(MESSAGES_STAFF.self);
    expect(await accessRows(CLIENT)).toHaveLength(1);
  });

  it("a restricted manager grants this shop to a member whose every shop they hold", async () => {
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: CLIENT, shopId: SHOP_B });
    // Holding two shops takes Multi-channel on both.
    await seedSubscription(h().db, SHOP_A, { plan: "multichannel" });
    await seedSubscription(h().db, SHOP_B, { plan: "multichannel" });
    const res = await call(CLIENT, "POST", `/${ONLY_B}/access`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ user_id: ONLY_B, shop_ids: [SHOP_A, SHOP_B] });
    expect(await accessRows(ONLY_B)).toHaveLength(2);
  });

  it("a restricted manager cannot adopt a member with no shop", async () => {
    const res = await call(CLIENT, "POST", `/${LOOSE}/access`);
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe("Anda tidak punya akses ke toko ini");
    expect(await accessRows(LOOSE)).toEqual([]);
    expect((await call(CLIENT, "POST", `/${LOOSE}/reset-password`)).statusCode).toBe(403);
    expect(auth.resetMemberPassword).not.toHaveBeenCalled();
  });

  it("revoking from a member who does not hold this shop is 404 and removes nobody", async () => {
    for (const target of [LOOSE, ONLY_B]) {
      const res = await call(OWNER, "DELETE", `/${target}/access`);
      expect(res.statusCode).toBe(404);
      expect(res.json().message).toBe(MESSAGES_STAFF.notMember);
    }
    expect(auth.removeMember).not.toHaveBeenCalled();
    expect(await accessRows(ONLY_B)).toHaveLength(1);
  });

  it("an existing account added to the org gets this shop", async () => {
    auth.addMember.mockResolvedValue({ member: member(ID), created: false });
    const res = await call(CLIENT, "POST", "", NEW);
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({ created: false, member: { shop_ids: [SHOP_A] } });
    expect(await accessRows(ID)).toMatchObject([{ orgId: ORG, shopId: SHOP_A }]);
  });
});

describe("shop staff plan limit (AUTH_STAFF_LIMITS on)", () => {
  const h = setupApp({ AUTH_STAFF_LIMITS: "on" }, { authService: auth as unknown as AuthService });
  const add = async () =>
    h().app.inject({
      method: "POST",
      url: "/v1/shop/staff",
      payload: NEW,
      headers: await h().as(MANAGE),
    });

  beforeEach(async () => {
    await seedShop(h().db, SHOP_A);
    await seedSubscription(h().db, SHOP_A, { plan: "mulai" }); // 1 staff
  });

  it("in a single-shop org, every member counts: a full plan refuses another with a hint", async () => {
    resetAuth([member(ME)]);
    const res = await add();
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("Naik ke paket");
    expect(auth.addMember).not.toHaveBeenCalled();
  });

  it("lets one in while there is room", async () => {
    resetAuth([]);
    expect((await add()).statusCode).toBe(201);
  });
});

describe("shop staff plan limit in an org of two shops", () => {
  const h = setupApp({ AUTH_STAFF_LIMITS: "on" }, { authService: auth as unknown as AuthService });
  const ORG = "00000000-0000-4000-8000-0000000000f1";
  const OWNER = "owner-1";
  const ONLY_B = "only-b";
  const LOOSE = "00000000-0000-4000-8000-0000000000d5";
  const call = async (method: "POST", path: string, payload?: object, shopId = SHOP_A) =>
    h().app.inject({
      method,
      url: `/v1/shop/staff${path}`,
      payload,
      headers: { ...(await h().as(MANAGE, { orgId: ORG, sub: OWNER })), "x-omza-shop": shopId },
    });

  beforeEach(async () => {
    const db = h().db;
    for (const [id, slug] of [
      [SHOP_A, "toko-a"],
      [SHOP_B, "toko-b"],
    ] as const) {
      await seedShop(db, id, slug);
      await db.update(shops).set({ orgId: ORG }).where(eq(shops.id, id));
      await seedSubscription(db, id, { plan: "mulai" }); // 1 staff each
    }
    await db.insert(orgWideMembers).values({ orgId: ORG, userId: OWNER });
    await db.insert(shopAccess).values([
      { orgId: ORG, userId: "only-a", shopId: SHOP_A },
      { orgId: ORG, userId: ONLY_B, shopId: SHOP_B },
    ]);
    resetAuth([member(OWNER), member("only-a"), member(ONLY_B), member(LOOSE)]);
  });

  it("an org-wide add succeeds with restricted members filling the sum: auth hears the new limit first", async () => {
    const res = await call("POST", "", { ...NEW, org_wide: true });
    expect(res.statusCode).toBe(201);
    // 1 + 1 (shops) + 1 (OWNER) + 1 (the new org-wide member)
    expect(auth.setMemberLimit).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ max_members: 4 })
    );
    expect(auth.setMemberLimit.mock.invocationCallOrder[0]).toBeLessThan(
      auth.addMember.mock.invocationCallOrder[0] ?? 0
    );
  });

  it("fails the add when auth cannot be told the new limit", async () => {
    auth.setMemberLimit.mockRejectedValue(new AuthServiceError("down"));
    const res = await call("POST", "", { ...NEW, org_wide: true });
    expect(res.statusCode).toBe(503);
    expect(auth.addMember).not.toHaveBeenCalled();
  });

  it("refuses a grant onto a full shop with 409 and the upgrade hint", async () => {
    const res = await call("POST", `/${LOOSE}/access`, undefined, SHOP_B);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("Naik ke paket");
    expect(await h().db.select().from(shopAccess).where(eq(shopAccess.userId, LOOSE))).toEqual([]);
  });
});

describe("the owner role never goes with org-wide access", () => {
  const h = setupApp({}, { authService: auth as unknown as AuthService });
  const OWNER_ROLE = { id: ROLE, name: "Pemilik Toko", description: "", permissions: [] };
  const owner = { ...member(ID), roles: [{ id: ROLE, name: "Pemilik Toko" }] };
  const call = async (method: "POST" | "PUT", path: string, payload: object) =>
    h().app.inject({
      method,
      url: `/v1/shop/staff${path}`,
      payload,
      headers: await h().as(MANAGE),
    });
  const refused = (res: { statusCode: number; json(): { message: string } }) => {
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_STAFF.ownerOrgWide);
  };

  beforeEach(async () => {
    await seedShop(h().db, SHOP_A);
    resetAuth([owner, member(ME)]);
    auth.listRoles.mockResolvedValue([OWNER_ROLE]);
  });

  it("refuses adding an org-wide owner, but adds one for this shop", async () => {
    refused(await call("POST", "", { ...NEW, org_wide: true }));
    expect(auth.addMember).not.toHaveBeenCalled();
    expect((await call("POST", "", NEW)).statusCode).toBe(201);
  });

  it("refuses making an owner org-wide", async () => {
    refused(await call("PUT", `/${ID}/org-wide`, { org_wide: true }));
    const wide = await h().db.select().from(orgWideMembers).where(eq(orgWideMembers.userId, ID));
    expect(wide).toEqual([]);
  });

  it("refuses giving the owner role to an org-wide member", async () => {
    await h().db.insert(orgWideMembers).values({ orgId: SHOP_A, userId: ID });
    refused(await call("PUT", `/${ID}/roles`, { role_ids: [ROLE] }));
    expect(auth.setMemberRoles).not.toHaveBeenCalled();
  });
});

describe("shop staff in a single-shop deployment", () => {
  const h = setupApp({ SINGLE_SHOP_ID: SHOP_A }, { authService: auth as unknown as AuthService });

  it("lists every org member as org-wide, access rows or not", async () => {
    await seedShop(h().db, SHOP_A);
    resetAuth([member(ID), member(ME)]);
    const res = await h().app.inject({ url: "/v1/shop/staff", headers: await h().as(MANAGE) });
    const { items, unassigned } = res.json().data;
    expect(items.map((m: { access: string }) => m.access)).toEqual(["org_wide", "org_wide"]);
    expect(unassigned).toEqual([]);
  });
});
