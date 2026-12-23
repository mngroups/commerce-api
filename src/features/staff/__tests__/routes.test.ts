import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { type AuthService, AuthServiceError } from "../../../integrations/auth-service.js";
import { MESSAGES_STAFF } from "../service.js";

const ID = "00000000-0000-4000-8000-0000000000b1";
const ROLE = "00000000-0000-4000-8000-0000000000c1";
const ME = "user-1";
const member = (user_id: string) => ({
  user_id,
  name: "Budi",
  email: "budi@x.com",
  roles: [{ id: ROLE, name: "Kasir" }],
  active: true,
  can_reset_password: true,
});

const auth = {
  listMembers: vi.fn<AuthService["listMembers"]>(),
  listRoles: vi.fn<AuthService["listRoles"]>(),
  addMember: vi.fn<AuthService["addMember"]>(),
  setMemberRoles: vi.fn<AuthService["setMemberRoles"]>(),
  setMemberActive: vi.fn<AuthService["setMemberActive"]>(),
  removeMember: vi.fn<AuthService["removeMember"]>(),
  resetMemberPassword: vi.fn<AuthService["resetMemberPassword"]>(),
};
const h = setupApp({}, { authService: auth as unknown as AuthService });
const MANAGE = ["shop.staff:manage"];

beforeEach(async () => {
  // The caller acts in its org's shop, so the org needs one.
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
  for (const fn of Object.values(auth)) fn.mockReset();
  auth.listMembers.mockResolvedValue([member(ID), member(ME)]);
  auth.listRoles.mockResolvedValue([{ id: ROLE, name: "Kasir", description: "" }]);
  auth.addMember.mockResolvedValue({
    member: member(ID),
    created: true,
    temporary_password: "Rahasia-1",
  });
  auth.setMemberRoles.mockResolvedValue(member(ID));
  auth.setMemberActive.mockResolvedValue(member(ID));
  auth.removeMember.mockResolvedValue(undefined);
  auth.resetMemberPassword.mockResolvedValue({ temporary_password: "Rahasia-2" });
});

const call = async (
  method: "GET" | "POST" | "PUT",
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
const NEW = { email: " Budi@X.com ", name: " Budi ", role_ids: [ROLE] };
const ROUTES = [
  ["GET", ""],
  ["GET", "/roles"],
  ["POST", "", NEW],
  ["PUT", `/${ID}/roles`, { role_ids: [ROLE] }],
  ["POST", `/${ID}/activate`],
  ["POST", `/${ID}/deactivate`],
  ["POST", `/${ID}/remove`],
  ["POST", `/${ID}/reset-password`],
] as const;

describe("shop staff", () => {
  it("lists the people and marks the caller", async () => {
    const res = await call("GET", "");
    expect(res.statusCode).toBe(200);
    const { items } = res.json().data;
    expect(items.map((m: { user_id: string; is_self: boolean }) => [m.user_id, m.is_self])).toEqual(
      [
        [ID, false],
        [ME, true],
      ]
    );
    expect(auth.listMembers).toHaveBeenCalledWith(SHOP_A);
    const roles = await call("GET", "/roles");
    expect(roles.json().data.items).toEqual([{ id: ROLE, name: "Kasir", description: "" }]);
  });

  it("adds a person and shows the temporary password once, uncached", async () => {
    const res = await call("POST", "", NEW);
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json().data).toEqual({
      member: { ...member(ID), is_self: false },
      created: true,
      temporary_password: "Rahasia-1",
    });
    expect(auth.addMember).toHaveBeenCalledWith(SHOP_A, ME, {
      email: "budi@x.com",
      name: "Budi",
      role_ids: [ROLE],
    });
  });

  it("changes roles, access and password through monexa-auth", async () => {
    expect((await call("PUT", `/${ID}/roles`, { role_ids: [ROLE] })).statusCode).toBe(200);
    expect(auth.setMemberRoles).toHaveBeenCalledWith(SHOP_A, ME, ID, [ROLE]);
    await call("POST", `/${ID}/deactivate`);
    expect(auth.setMemberActive).toHaveBeenLastCalledWith(SHOP_A, ME, ID, false);
    await call("POST", `/${ID}/activate`);
    expect(auth.setMemberActive).toHaveBeenLastCalledWith(SHOP_A, ME, ID, true);
    expect((await call("POST", `/${ID}/remove`)).json().data).toEqual({ user_id: ID });
    expect(auth.removeMember).toHaveBeenCalledWith(SHOP_A, ME, ID);
    const reset = await call("POST", `/${ID}/reset-password`);
    expect(reset.json().data).toEqual({ temporary_password: "Rahasia-2" });
    expect(reset.headers["cache-control"]).toBe("no-store");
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
