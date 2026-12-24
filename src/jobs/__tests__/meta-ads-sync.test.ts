import { eq } from "drizzle-orm";
import { createTestDb } from "../../__tests__/db.js";
import { markSandbox, seedShop, seedSubscription } from "../../__tests__/fixtures.js";
import { SHOP_A, SHOP_B } from "../../__tests__/helpers.js";
import {
  MetaApiError,
  type MetaMarketing,
  type MetaSpendRow,
  MetaTokenError,
} from "../../adapters/ads/meta-marketing.js";
import { adSpendDaily, shopSubscriptions } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { metaAdsRepository as repo } from "../../features/meta-ads/repository.js";
import { createSecretBox } from "../../lib/secret-box.js";
import { createHandlers } from "../handlers.js";
import { dateIn, syncMetaAds } from "../meta-ads-sync.js";
import { drainOutbox, enqueue } from "../outbox.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
const box = createSecretBox(Buffer.alloc(32, 9).toString("base64"));
const now = new Date("2026-12-24T10:00:00Z");
const env = { META_ADS_SHOP_IDS: ["*"] };

type Call = { token: string; account: string; since: string; until: string };
function fake(rows: MetaSpendRow[] | Error = []) {
  const calls: Call[] = [];
  const meta: MetaMarketing = {
    authorizeUrl: () => "",
    exchangeCode: async () => ({ token: "", expiresAt: null }),
    adAccounts: async () => [],
    spend: async (token, account, since, until) => {
      calls.push({ token, account, since, until });
      if (rows instanceof Error) throw rows;
      return rows;
    },
  };
  return { meta, calls };
}
const row = (ad: string, date: string): MetaSpendRow => ({
  date,
  ad_id: ad,
  ad_name: null,
  adset_id: null,
  adset_name: null,
  campaign_id: "c1",
  campaign_name: null,
  spend: "1000.00",
  currency: "IDR",
});

async function connect(
  shopId = SHOP_A,
  over: { currency?: string; tz?: string; expires?: Date | null } = {}
) {
  await withShop(t.db, shopId, async (tx) => {
    await repo.upsertConnection(tx, {
      shopId,
      status: "pending_account",
      tokenSealed: box.seal("tok-1"),
      tokenExpiresAt: over.expires === undefined ? new Date("2027-02-01T00:00:00Z") : over.expires,
      connectedBy: "u",
    });
    await repo.setAccount(tx, shopId, {
      id: "111",
      name: "Toko",
      currency: over.currency ?? "IDR",
      timezoneName: over.tz ?? "Asia/Jakarta",
    });
  });
}
const setPlan = (plan: "mulai" | "tumbuh") =>
  t.db
    .update(shopSubscriptions)
    .set({ planCode: plan })
    .where(eq(shopSubscriptions.shopId, SHOP_A));
const conn = (shopId = SHOP_A) => withShop(t.db, shopId, (tx) => repo.get(tx, shopId));
const spendKeys = async (shopId = SHOP_A) =>
  (await withShop(t.db, shopId, (tx) => tx.select().from(adSpendDaily)))
    .map((r) => `${r.adId}/${r.date}`)
    .sort();
const run = (meta: MetaMarketing | null, opts?: { shopId?: string }, e = env, at = now) =>
  syncMetaAds({ db: t.db, box, meta, env: e }, at, opts);

beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  await seedShop(t.db, SHOP_B);
  await seedSubscription(t.db, SHOP_A);
  await seedSubscription(t.db, SHOP_B);
});
afterEach(() => t.close());

describe("daily Meta spend sync", () => {
  it("first sync asks for 90 days with the opened token and sets spend_since", async () => {
    await connect();
    const f = fake([row("a1", "2026-12-20")]);
    expect(await run(f.meta)).toBe(1);
    expect(f.calls).toEqual([
      { token: "tok-1", account: "111", since: "2026-09-26", until: "2026-12-24" },
    ]);
    expect(await spendKeys()).toEqual(["a1/2026-12-20"]);
    expect(await conn()).toMatchObject({ spendSince: "2026-09-26", lastError: null });
    expect((await conn())?.lastSyncedAt).toEqual(now);
  });

  it("later syncs replace only the last 28 days and keep spend_since", async () => {
    await connect();
    await run(fake([row("old", "2026-10-01"), row("gone", "2026-12-10")]).meta);
    expect(await spendKeys()).toEqual(["gone/2026-12-10", "old/2026-10-01"]);
    const f = fake([row("new", "2026-12-11")]);
    await run(f.meta);
    expect(f.calls[0]).toMatchObject({ since: "2026-11-27", until: "2026-12-24" });
    expect(await spendKeys()).toEqual(["new/2026-12-11", "old/2026-10-01"]);
    expect((await conn())?.spendSince).toBe("2026-09-26");
  });

  it("after a 40-day gap a reconnect fetches from the day before the last sync", async () => {
    await connect();
    await run(fake().meta, undefined, env, new Date("2026-11-14T10:00:00Z"));
    const f = fake();
    await run(f.meta);
    expect(f.calls[0]).toMatchObject({ since: "2026-11-13", until: "2026-12-24" });
    expect((await conn())?.spendSince).toBe("2026-08-17");
  });

  it("a gap over 89 days is a first sync: 90 days, and spend_since moves up", async () => {
    await connect();
    await run(fake().meta, undefined, env, new Date("2026-09-01T10:00:00Z"));
    expect((await conn())?.spendSince).toBe("2026-06-04");
    const f = fake();
    await run(f.meta);
    expect(f.calls[0]).toMatchObject({ since: "2026-09-26", until: "2026-12-24" });
    expect((await conn())?.spendSince).toBe("2026-09-26");
  });

  it("a token replaced while Meta answers is not flipped to reconnect by the old token's error", async () => {
    await connect();
    const meta: MetaMarketing = {
      ...fake().meta,
      spend: async () => {
        await withShop(t.db, SHOP_A, (tx) =>
          repo.upsertConnection(tx, {
            shopId: SHOP_A,
            status: "active",
            tokenSealed: box.seal("tok-2"),
            tokenExpiresAt: null,
            connectedBy: "u",
          })
        );
        throw new MetaTokenError("Meta 401: old token");
      },
    };
    expect(await run(meta)).toBe(0);
    expect(await conn()).toMatchObject({ status: "active", lastError: null });
  });

  it("in single-shop mode the plan gate matches the routes (no limits)", async () => {
    await connect();
    await setPlan("mulai");
    const f = fake();
    expect(await run(f.meta)).toBe(0);
    expect(await syncMetaAds({ db: t.db, box, meta: f.meta, env, singleShopId: SHOP_A }, now)).toBe(
      1
    );
  });

  it("computes today in the account's zone", async () => {
    expect(dateIn(new Date("2026-12-24T20:00:00Z"), "Asia/Jakarta")).toBe("2026-12-25");
    expect(dateIn(new Date("2026-12-24T20:00:00Z"), "America/Los_Angeles")).toBe("2026-12-24");
    expect(dateIn(new Date("2026-12-24T20:00:00Z"), "Nope/Zone")).toBe("2026-12-24");
    await connect(SHOP_A, { tz: "Asia/Jayapura" });
    const f = fake();
    await syncMetaAds({ db: t.db, box, meta: f.meta, env }, new Date("2026-12-24T16:00:00Z"));
    expect(f.calls[0]?.until).toBe("2026-12-25");
  });

  it("a token error sets reconnect and keeps the rows", async () => {
    await connect();
    await run(fake([row("a1", "2026-12-20")]).meta);
    expect(await run(fake(new MetaTokenError("Meta 401: expired")).meta)).toBe(0);
    expect(await conn()).toMatchObject({ status: "reconnect", lastError: "Meta 401: expired" });
    expect(await spendKeys()).toEqual(["a1/2026-12-20"]);
  });

  it("any other failure records the error and stays active", async () => {
    await connect();
    expect(await run(fake(new MetaApiError("Meta 500: boom")).meta)).toBe(0);
    expect(await conn()).toMatchObject({ status: "active", lastError: "Meta 500: boom" });
  });

  it("an expired token goes to reconnect without calling Meta", async () => {
    await connect(SHOP_A, { expires: new Date("2026-12-24T09:00:00Z") });
    const f = fake();
    expect(await run(f.meta)).toBe(0);
    expect(f.calls).toHaveLength(0);
    expect((await conn())?.status).toBe("reconnect");
  });

  it("skips shops outside the list, on Mulai, in sandbox and with a non-IDR account", async () => {
    await connect(SHOP_A);
    const f = fake();
    expect(await run(f.meta, undefined, { META_ADS_SHOP_IDS: [SHOP_B] })).toBe(0);
    expect(await run(f.meta, undefined, { META_ADS_SHOP_IDS: [] })).toBe(0);

    await setPlan("mulai");
    expect(await run(f.meta)).toBe(0);
    await setPlan("tumbuh");

    await markSandbox(t.db, SHOP_A);
    expect(await run(f.meta)).toBe(0);
    await markSandbox(t.db, SHOP_A, false);

    await connect(SHOP_B, { currency: "USD" });
    expect(await run(f.meta, { shopId: SHOP_B })).toBe(0);
    expect(f.calls).toHaveLength(0);
    expect((await conn())?.status).toBe("active");
  });

  it("does nothing without a client or a box", async () => {
    await connect();
    expect(await run(null)).toBe(0);
    const f = fake();
    expect(await syncMetaAds({ db: t.db, box: null, meta: f.meta, env }, now)).toBe(0);
    expect(f.calls).toHaveLength(0);
  });

  it("opts.shopId syncs only that shop", async () => {
    await connect(SHOP_A);
    await connect(SHOP_B);
    const f = fake([]);
    expect(await run(f.meta, { shopId: SHOP_B })).toBe(1);
    expect(f.calls).toHaveLength(1);
    expect((await conn(SHOP_A))?.lastSyncedAt).toBeNull();
    expect(await run(f.meta)).toBe(2);
  });

  it("the meta_ads.sync outbox event syncs that shop after the drain commits", async () => {
    await connect(SHOP_A);
    await connect(SHOP_B);
    const f = fake([row("a1", "2026-12-20")]);
    const handlers = createHandlers({
      db: t.db,
      notifier: { send: async () => {} },
      fetch: globalThis.fetch,
      box,
      metaAds: { meta: f.meta, env },
    });
    await withShop(t.db, SHOP_A, (tx) =>
      enqueue(tx, { shopId: SHOP_A, topic: "meta_ads.sync", payload: { shopId: SHOP_A } })
    );
    expect(await drainOutbox(t.db, handlers)).toEqual({ done: 1, failed: 0 });
    expect(f.calls).toHaveLength(1);
    expect((await conn(SHOP_A))?.lastSyncedAt).toEqual(expect.any(Date));
    expect((await conn(SHOP_B))?.lastSyncedAt).toBeNull();
  });
});
