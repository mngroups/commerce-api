import { createTestDb } from "../../../__tests__/db.js";
import { seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { adSpendDaily } from "../../../db/schema/index.js";
import { withShop, withSystem } from "../../../db/with-shop.js";
import { metaAdsRepository as repo, type SpendRow } from "../repository.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
});
afterEach(() => t.close());

const inA = <T>(fn: Parameters<typeof withShop<T>>[2]) => withShop(t.db, SHOP_A, fn);
const inB = <T>(fn: Parameters<typeof withShop<T>>[2]) => withShop(t.db, SHOP_B, fn);

const conn = (shopId: string) => ({
  shopId,
  status: "pending_account" as const,
  tokenSealed: "sealed",
  tokenExpiresAt: new Date("2027-02-01T00:00:00Z"),
  connectedBy: "user-1",
});
const spend = (adId: string, date: string, amount = "1000.00"): SpendRow => ({
  date,
  adId,
  campaignId: "c1",
  adsetId: "s1",
  adName: `Ad ${adId}`,
  adsetName: "Set",
  campaignName: "Camp",
  spend: amount,
  currency: "IDR",
});
const dates = async (shopId: string) =>
  (await withShop(t.db, shopId, (tx) => tx.select().from(adSpendDaily)))
    .map((r) => `${r.adAccountId}/${r.adId}/${r.date}`)
    .sort();

describe("meta ads repository", () => {
  it("upserts a connection and keeps the chosen account on reconnect", async () => {
    await inA((tx) => repo.upsertConnection(tx, conn(SHOP_A)));
    expect((await inA((tx) => repo.get(tx, SHOP_A)))?.status).toBe("pending_account");
    await inA((tx) =>
      repo.setAccount(tx, SHOP_A, {
        id: "123",
        name: "Toko",
        currency: "IDR",
        timezoneName: "Asia/Jakarta",
      })
    );
    await inA((tx) => repo.markError(tx, SHOP_A, "token expired", true));
    expect(await inA((tx) => repo.get(tx, SHOP_A))).toMatchObject({
      status: "reconnect",
      lastError: "token expired",
      adAccountId: "123",
    });
    await inA((tx) =>
      repo.upsertConnection(tx, { ...conn(SHOP_A), status: "active", tokenSealed: "new" })
    );
    expect(await inA((tx) => repo.get(tx, SHOP_A))).toMatchObject({
      status: "active",
      tokenSealed: "new",
      lastError: null,
      adAccountId: "123",
    });
  });

  it("setAccount activates; markSynced keeps the first spendSince; markError without reconnect keeps status", async () => {
    await inA((tx) => repo.upsertConnection(tx, conn(SHOP_A)));
    await inA((tx) =>
      repo.setAccount(tx, SHOP_A, {
        id: "123",
        name: "T",
        currency: "IDR",
        timezoneName: "Asia/Jakarta",
      })
    );
    expect((await inA((tx) => repo.get(tx, SHOP_A)))?.status).toBe("active");
    const at = new Date("2026-12-20T00:00:00Z");
    await inA((tx) => repo.markSynced(tx, SHOP_A, at, "2026-11-20"));
    await inA((tx) => repo.markSynced(tx, SHOP_A, at, "2026-12-01"));
    expect(await inA((tx) => repo.get(tx, SHOP_A))).toMatchObject({
      lastSyncedAt: at,
      spendSince: "2026-11-20",
    });
    await inA((tx) => repo.markError(tx, SHOP_A, "x".repeat(300), false));
    const row = await inA((tx) => repo.get(tx, SHOP_A));
    expect(row?.status).toBe("active");
    expect(row?.lastError).toHaveLength(200);
  });

  it("replaceSpend replaces only the window and only that account", async () => {
    await inA((tx) => repo.upsertConnection(tx, conn(SHOP_A)));
    await inA((tx) =>
      repo.replaceSpend(tx, SHOP_A, "111", "2026-12-01", "2026-12-31", [
        spend("a1", "2026-11-30"),
        spend("a1", "2026-12-01"),
        spend("a1", "2026-12-05"),
      ])
    );
    await inA((tx) =>
      repo.replaceSpend(tx, SHOP_A, "222", "2026-12-01", "2026-12-31", [spend("b1", "2026-12-05")])
    );
    await inA((tx) =>
      repo.replaceSpend(tx, SHOP_A, "111", "2026-12-01", "2026-12-10", [
        spend("a2", "2026-12-02", "55.50"),
      ])
    );
    expect(await dates(SHOP_A)).toEqual([
      "111/a1/2026-11-30",
      "111/a2/2026-12-02",
      "222/b1/2026-12-05",
    ]);
    const [row] = await inA((tx) => tx.select().from(adSpendDaily));
    expect(row?.shopId).toBe(SHOP_A);
  });

  it("deleteSpendExcept drops other accounts' rows", async () => {
    await inA((tx) =>
      repo.replaceSpend(tx, SHOP_A, "111", "2026-12-01", "2026-12-31", [spend("a1", "2026-12-05")])
    );
    await inA((tx) =>
      repo.replaceSpend(tx, SHOP_A, "222", "2026-12-01", "2026-12-31", [spend("b1", "2026-12-05")])
    );
    await inA((tx) => repo.deleteSpendExcept(tx, SHOP_A, "222"));
    expect(await dates(SHOP_A)).toEqual(["222/b1/2026-12-05"]);
  });

  it("remove deletes the connection and the shop's spend, not another shop's", async () => {
    for (const [shop, run] of [
      [SHOP_A, inA],
      [SHOP_B, inB],
    ] as const) {
      await run((tx) => repo.upsertConnection(tx, conn(shop)));
      await run((tx) =>
        repo.replaceSpend(tx, shop, "111", "2026-12-01", "2026-12-31", [spend("a1", "2026-12-05")])
      );
    }
    await inA((tx) => repo.remove(tx, SHOP_A));
    expect(await inA((tx) => repo.get(tx, SHOP_A))).toBeNull();
    expect(await dates(SHOP_A)).toEqual([]);
    expect(await inB((tx) => repo.get(tx, SHOP_B))).not.toBeNull();
    expect(await dates(SHOP_B)).toHaveLength(1);
  });

  it("RLS: shop B cannot read or write shop A's rows", async () => {
    await inA((tx) => repo.upsertConnection(tx, conn(SHOP_A)));
    await inA((tx) =>
      repo.replaceSpend(tx, SHOP_A, "111", "2026-12-01", "2026-12-31", [spend("a1", "2026-12-05")])
    );
    expect(await inB((tx) => repo.get(tx, SHOP_A))).toBeNull();
    expect(await inB((tx) => tx.select().from(adSpendDaily))).toEqual([]);
    await expect(
      inB((tx) =>
        repo.replaceSpend(tx, SHOP_A, "111", "2026-12-01", "2026-12-31", [spend("x", "2026-12-06")])
      )
    ).rejects.toThrow();
  });

  it("dueConnections lists active IDR connections across shops", async () => {
    for (const shop of [SHOP_A, SHOP_B]) {
      await withShop(t.db, shop, (tx) => repo.upsertConnection(tx, conn(shop)));
    }
    await inA((tx) =>
      repo.setAccount(tx, SHOP_A, {
        id: "1",
        name: "A",
        currency: "IDR",
        timezoneName: "Asia/Jakarta",
      })
    );
    expect((await withSystem(t.db, (tx) => repo.dueConnections(tx))).map((c) => c.shopId)).toEqual([
      SHOP_A,
    ]);
    await inB((tx) =>
      repo.setAccount(tx, SHOP_B, { id: "2", name: "B", currency: "USD", timezoneName: "UTC" })
    );
    expect(await withSystem(t.db, (tx) => repo.dueConnections(tx))).toHaveLength(1);
    await inA((tx) => repo.markError(tx, SHOP_A, "gone", true));
    expect(await withSystem(t.db, (tx) => repo.dueConnections(tx))).toHaveLength(0);
  });
});
