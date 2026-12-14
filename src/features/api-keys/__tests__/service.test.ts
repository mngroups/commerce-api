import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { shopApiKeys } from "../../../db/schema/index.js";
import { withShop } from "../../../db/with-shop.js";
import { issueShopApiKey, revokeShopApiKey, verifyShopApiKey } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
});
afterEach(() => t.close());

const issue = (scopes: string[] = ["orders:create"]) =>
  issueShopApiKey(t.db, SHOP_A, { name: "Kasir Juwal", scopes: scopes as never, actor: "op" });

describe("shop API keys", () => {
  it("issues a key whose plain value is never stored", async () => {
    const { id, key } = await issue();
    expect(key).toMatch(/^omz_[A-Za-z0-9_-]{43}$/);
    const [row] = await t.db.select().from(shopApiKeys).where(eq(shopApiKeys.id, id));
    expect(row?.keyHash).toBe(createHash("sha256").update(key).digest("hex"));
    expect(row?.keyPrefix).toBe(key.slice(0, 12));
    expect(JSON.stringify(row)).not.toContain(key);
  });

  it("verifies a key and records its use", async () => {
    const { id, key } = await issue();
    expect(await verifyShopApiKey(t.db, key)).toEqual({
      keyId: id,
      shopId: SHOP_A,
      scopes: ["orders:create"],
    });
    const [row] = await t.db.select().from(shopApiKeys).where(eq(shopApiKeys.id, id));
    expect(row?.lastUsedAt).toBeInstanceOf(Date);
  });

  it("refuses a revoked, unknown or malformed key", async () => {
    const { id, key } = await issue();
    expect(await verifyShopApiKey(t.db, "omz_unknown")).toBeNull();
    expect(await verifyShopApiKey(t.db, key.slice(4))).toBeNull();
    expect(await verifyShopApiKey(t.db, "")).toBeNull();
    await revokeShopApiKey(t.db, SHOP_A, id);
    expect(await verifyShopApiKey(t.db, key)).toBeNull();
  });

  it("refuses an unknown scope", async () => {
    await expect(issue(["admin"])).rejects.toThrow();
    await expect(issue([])).rejects.toThrow();
  });

  it("hides another shop's keys under RLS", async () => {
    const { id } = await issue();
    expect(await withShop(t.db, SHOP_B, (tx) => tx.select().from(shopApiKeys))).toHaveLength(0);
    await revokeShopApiKey(t.db, SHOP_B, id);
    const [row] = await t.db.select().from(shopApiKeys).where(eq(shopApiKeys.id, id));
    expect(row?.revokedAt).toBeNull();
  });
});
