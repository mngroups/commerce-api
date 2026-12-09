import type { AuthUser } from "@mono/server-kit";
import { MESSAGE_NO_ORG, shopCallerOf } from "../auth-context.js";
import { SHOP_A } from "./helpers.js";

const user = (over: Partial<AuthUser> = {}): AuthUser =>
  ({
    id: "user-1",
    permissions: new Set(["shop:all"]),
    claims: {},
    orgId: SHOP_A,
    ...over,
  }) as AuthUser;

function caught(fn: () => unknown): { code: number; message: string } {
  try {
    fn();
  } catch (err) {
    return err as { code: number; message: string };
  }
  throw new Error("expected a throw");
}

describe("shopCallerOf", () => {
  it("rejects a missing user with 403", () => {
    expect(caught(() => shopCallerOf(undefined)).code).toBe(403);
  });

  it("rejects a token without an org with the exact copy", () => {
    const err = caught(() => shopCallerOf(user({ orgId: undefined })));
    expect(err.code).toBe(403);
    expect(err.message).toBe("Organisasi aktif tidak ditemukan");
    expect(MESSAGE_NO_ORG).toBe("Organisasi aktif tidak ditemukan");
  });

  it("uses the active org as the shop", () => {
    expect(shopCallerOf(user()).shopId).toBe(SHOP_A);
  });

  it("names the caller from claims, falling back to the user id", () => {
    expect(shopCallerOf(user({ claims: { name: "Sari" } })).userName).toBe("Sari");
    expect(shopCallerOf(user({ claims: { preferred_username: "sari" } })).userName).toBe("sari");
    expect(shopCallerOf(user()).userName).toBe("user-1");
  });

  it("keeps the granted permissions", () => {
    expect(shopCallerOf(user()).permissions.has("shop:all")).toBe(true);
  });
});
