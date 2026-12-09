import { eq } from "drizzle-orm";
import { createTestDb } from "../../__tests__/db.js";
import { seedShop } from "../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../__tests__/helpers.js";
import { shops } from "../../db/schema/index.js";
import { resolveShop } from "../resolve-shop.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A, "contoh");
  await seedShop(t.db, SHOP_B, "batik");
  await t.db.update(shops).set({ domain: "tokobatik.id" }).where(eq(shops.id, SHOP_B));
});
afterEach(() => t.close());

const env = { SINGLE_SHOP_ID: undefined, PLATFORM_HOST_SUFFIX: ".monexa.shop" };

async function code(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 0;
  } catch (err) {
    return (err as { code: number }).code;
  }
}

describe("resolveShop", () => {
  it("pins the single shop when configured", async () => {
    const s = await resolveShop(t.db, { host: "anything.com" }, { ...env, SINGLE_SHOP_ID: SHOP_A });
    expect(s.id).toBe(SHOP_A);
  });
  it("prefers an explicit slug", async () => {
    expect((await resolveShop(t.db, { slug: "batik", host: "x" }, env)).id).toBe(SHOP_B);
  });
  it("matches a custom domain, ignoring port and case", async () => {
    expect((await resolveShop(t.db, { host: "TokoBatik.id:443" }, env)).id).toBe(SHOP_B);
  });
  it("matches a platform subdomain", async () => {
    expect((await resolveShop(t.db, { host: "contoh.monexa.shop" }, env)).id).toBe(SHOP_A);
  });
  it("answers 404 for unknown and suspended shops", async () => {
    expect(await code(resolveShop(t.db, { host: "nope.com" }, env))).toBe(404);
    expect(
      await code(
        resolveShop(t.db, {}, { SINGLE_SHOP_ID: undefined, PLATFORM_HOST_SUFFIX: undefined })
      )
    ).toBe(404);
    await t.db.update(shops).set({ status: "suspended" }).where(eq(shops.id, SHOP_A));
    expect(await code(resolveShop(t.db, { slug: "contoh" }, env))).toBe(404);
  });
});
