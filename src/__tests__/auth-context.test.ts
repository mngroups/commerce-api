import type { AuthUser } from "@mono/server-kit";
import type { FastifyRequest } from "fastify";
import { MESSAGE_NO_ORG, shopCallerOf } from "../auth-context.js";
import type { Db } from "../db/client.js";
import { createTestDb } from "./db.js";
import { seedShop } from "./fixtures.js";
import { SHOP_A, SHOP_B } from "./helpers.js";

const user = (over: Partial<AuthUser> = {}): AuthUser =>
  ({
    id: "user-1",
    permissions: new Set(["shop:all"]),
    claims: {},
    orgId: SHOP_A,
    ...over,
  }) as AuthUser;

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
});
afterEach(() => t.close());

/** A request as `shopCallerOf` sees it: the user, the headers and the app's shop access deps. */
const request = (
  u: AuthUser | undefined,
  headers: Record<string, string | string[]> = {},
  db: Db = t.db
) =>
  ({
    user: u,
    headers,
    server: { shopAccess: { db, enforced: false } },
  }) as unknown as FastifyRequest;

async function caught(run: Promise<unknown>): Promise<{ code: number; message: string }> {
  return run.then(
    () => {
      throw new Error("expected a throw");
    },
    (err: { code: number; message: string }) => err
  );
}

describe("shopCallerOf", () => {
  it("rejects a missing user with 403", async () => {
    expect((await caught(shopCallerOf(request(undefined)))).code).toBe(403);
  });

  it("rejects a token without an org with the exact copy", async () => {
    const err = await caught(shopCallerOf(request(user({ orgId: undefined }))));
    expect(err.code).toBe(403);
    expect(err.message).toBe("Organisasi aktif tidak ditemukan");
    expect(MESSAGE_NO_ORG).toBe("Organisasi aktif tidak ditemukan");
  });

  it("uses the org's one shop, with the org and org-wide flag", async () => {
    expect(await shopCallerOf(request(user()))).toMatchObject({
      shopId: SHOP_A,
      orgId: SHOP_A,
      orgWide: true,
    });
  });

  it("reads the X-Omza-Shop header and refuses another org's shop", async () => {
    const own = await shopCallerOf(request(user(), { "x-omza-shop": SHOP_A }));
    expect(own.shopId).toBe(SHOP_A);
    const other = await caught(shopCallerOf(request(user(), { "x-omza-shop": SHOP_B })));
    expect(other).toMatchObject({ code: 403, message: "Anda tidak punya akses ke toko ini" });
    const repeated = await caught(
      shopCallerOf(request(user(), { "x-omza-shop": [SHOP_A, SHOP_A] }))
    );
    expect(repeated.code).toBe(403);
    expect((await shopCallerOf(request(user(), { "x-omza-shop": " " }))).shopId).toBe(SHOP_A);
  });

  it("resolves once per request", async () => {
    let transactions = 0;
    const counting = {
      transaction: (fn: (tx: Db) => Promise<unknown>) => {
        transactions += 1;
        return t.db.transaction(fn as never);
      },
    } as unknown as Db;
    const req = request(user(), {}, counting);
    const [a, b] = await Promise.all([shopCallerOf(req), shopCallerOf(req)]);
    expect(a).toBe(b);
    expect(transactions).toBe(1);
  });

  it("names the caller from claims, falling back to the user id", async () => {
    const nameOf = async (u: AuthUser) => (await shopCallerOf(request(u))).userName;
    expect(await nameOf(user({ claims: { name: "Sari" } }))).toBe("Sari");
    expect(await nameOf(user({ claims: { preferred_username: "sari" } }))).toBe("sari");
    expect(await nameOf(user())).toBe("user-1");
  });

  it("keeps the granted permissions", async () => {
    expect((await shopCallerOf(request(user()))).permissions.has("shop:all")).toBe(true);
  });
});
