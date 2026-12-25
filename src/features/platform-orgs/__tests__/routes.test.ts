import { setupApp } from "../../../__tests__/harness.js";
import { type AuthService, AuthServiceError } from "../../../integrations/auth-service.js";
import { MESSAGES_PLATFORM_ORGS } from "../service.js";

const auth = { listOrgs: vi.fn<AuthService["listOrgs"]>() };
const ORG = { id: "00000000-0000-4000-8000-00000000000a", name: "Toko Budi", slug: "toko-budi" };

describe("GET /v1/platform/orgs", () => {
  const h = setupApp({}, { authService: auth as unknown as AuthService });
  const get = async (permissions: string[]) =>
    h().app.inject({
      method: "GET",
      url: "/v1/platform/orgs",
      headers: await h().as(permissions),
    });

  beforeEach(() => {
    auth.listOrgs.mockReset();
    auth.listOrgs.mockResolvedValue([ORG]);
  });

  it("lists the orgs of auth for the platform operator", async () => {
    const res = await get(["platform.shop:manage"]);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ items: [ORG] });
  });

  it("refuses a caller without platform.shop:manage", async () => {
    const res = await get(["shop.order:view"]);
    expect(res.statusCode).toBe(403);
    expect(auth.listOrgs).not.toHaveBeenCalled();
  });

  it("answers 503 with its own copy when auth fails", async () => {
    auth.listOrgs.mockRejectedValue(new AuthServiceError("auth service unreachable"));
    const res = await get(["platform.shop:manage"]);
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe("Daftar organisasi tidak bisa dimuat");
    expect(MESSAGES_PLATFORM_ORGS.unavailable).toBe("Daftar organisasi tidak bisa dimuat");
  });
});
