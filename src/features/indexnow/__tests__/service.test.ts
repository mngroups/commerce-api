import { eq } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import { markSandbox, seedProduct, seedShop } from "../../../__tests__/fixtures.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { shops } from "../../../db/schema/index.js";
import { createHandlers } from "../../../jobs/handlers.js";
import { createConsoleSender } from "../../../ports/notifications.js";
import { createIndexNow, INDEXNOW_ENDPOINT, INDEXNOW_THROTTLE_MS } from "../service.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
const calls: { url: string; body: Record<string, unknown> }[] = [];
let status = 200;
let boom = false;
const fetch = (async (url: string, init: RequestInit) => {
  if (url !== INDEXNOW_ENDPOINT) return new Response(null, { status: 200 });
  if (boom) throw new Error("network down");
  calls.push({ url, body: JSON.parse(String(init.body)) });
  return new Response(null, { status });
}) as typeof globalThis.fetch;
const warns: string[] = [];
const log = { warn: (_o: object, msg: string) => void warns.push(msg) };
const KEY = "abcdef1234567890";

beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  calls.length = 0;
  warns.length = 0;
  status = 200;
  boom = false;
});
afterEach(() => t.close());

const make = (over: Partial<Parameters<typeof createIndexNow>[0]> = {}) =>
  createIndexNow({ db: t.db, fetch, key: KEY, hostSuffix: ".omza.mngroup.id", log, ...over });

describe("IndexNow ping", () => {
  it("posts the home page and sitemap to the canonical host, with the changed product", async () => {
    const { product } = await seedProduct(t.db, SHOP_A, { slug: "kopi" });
    await make().ping(SHOP_A, { productIds: [product.id] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({
      host: "toko-a.omza.mngroup.id",
      key: KEY,
      keyLocation: "https://toko-a.omza.mngroup.id/indexnow.txt",
      urlList: [
        "https://toko-a.omza.mngroup.id/",
        "https://toko-a.omza.mngroup.id/sitemap.xml",
        "https://toko-a.omza.mngroup.id/produk/kopi",
      ],
    });
  });

  it("uses the shop's own domain as the host", async () => {
    await t.db.update(shops).set({ domain: "tokoa.com" }).where(eq(shops.id, SHOP_A));
    await make().ping(SHOP_A);
    expect(calls[0]?.body.host).toBe("tokoa.com");
    expect(calls[0]?.body.keyLocation).toBe("https://tokoa.com/indexnow.txt");
  });

  it("does nothing without a key, a shop, or a host", async () => {
    await make({ key: undefined }).ping(SHOP_A);
    await make().ping(null);
    await make().ping("00000000-0000-4000-8000-0000000000ff");
    await make({ hostSuffix: undefined }).ping(SHOP_A);
    expect(calls).toHaveLength(0);
  });

  it("skips demo and sandbox shops", async () => {
    await markSandbox(t.db);
    await make().ping(SHOP_A);
    await markSandbox(t.db, SHOP_A, false);
    await t.db.update(shops).set({ isDemo: true }).where(eq(shops.id, SHOP_A));
    await make().ping(SHOP_A);
    expect(calls).toHaveLength(0);
  });

  it("pings at most once per 10 minutes per shop", async () => {
    const start = new Date("2026-12-23T10:00:00Z");
    await make({ now: () => start }).ping(SHOP_A);
    await make({ now: () => new Date(start.getTime() + INDEXNOW_THROTTLE_MS - 1000) }).ping(SHOP_A);
    expect(calls).toHaveLength(1);
    await make({ now: () => new Date(start.getTime() + INDEXNOW_THROTTLE_MS + 1000) }).ping(SHOP_A);
    expect(calls).toHaveLength(2);
  });

  it("never throws: a refusal or a network error is logged", async () => {
    status = 429;
    await expect(make().ping(SHOP_A)).resolves.toBeUndefined();
    expect(warns).toEqual(["indexnow ping refused"]);
    await t.db.update(shops).set({ indexnowPingedAt: null });
    boom = true;
    await expect(make().ping(SHOP_A)).resolves.toBeUndefined();
    expect(warns).toContain("indexnow ping failed");
  });
});

describe("outbox handlers and IndexNow", () => {
  const handlers = () =>
    createHandlers({
      db: t.db,
      notifier: createConsoleSender(() => {}),
      fetch,
      indexnowKey: KEY,
      hostSuffix: ".omza.mngroup.id",
      log,
    });

  it("pings after revalidating when products or config changed, not for other tags", async () => {
    await handlers()["storefront.changed"]?.({ tags: ["themes"] }, { shopId: SHOP_A });
    expect(calls).toHaveLength(0);
    await handlers()["storefront.changed"]?.({ tags: ["config"] }, { shopId: SHOP_A });
    expect(calls).toHaveLength(1);
  });

  it("still succeeds when the ping fails", async () => {
    boom = true;
    await expect(
      handlers()["storefront.changed"]?.({ tags: ["products"] }, { shopId: SHOP_A })
    ).resolves.toBeUndefined();
    expect(warns).toContain("indexnow ping failed");
  });

  it("does not ping when the revalidate fails", async () => {
    await t.db.update(shops).set({ storefrontRevalidateUrl: "https://x.example/rv" });
    const failing = (async (url: string, init: RequestInit) =>
      url === "https://x.example/rv"
        ? new Response(null, { status: 500 })
        : fetch(url, init)) as typeof globalThis.fetch;
    const h = createHandlers({
      db: t.db,
      notifier: createConsoleSender(() => {}),
      fetch: failing,
      indexnowKey: KEY,
      hostSuffix: ".omza.mngroup.id",
    });
    await expect(
      h["storefront.changed"]?.({ tags: ["config"] }, { shopId: SHOP_A })
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("pings for product and category changes too, and never for a sandbox shop", async () => {
    const { product } = await seedProduct(t.db, SHOP_A, { slug: "kopi" });
    await handlers()["product.changed"]?.({ product_ids: [product.id] }, { shopId: SHOP_A });
    expect((calls[0]?.body.urlList as string[] | undefined)?.at(-1)).toBe(
      "https://toko-a.omza.mngroup.id/produk/kopi"
    );
    await t.db.update(shops).set({ indexnowPingedAt: null });
    await markSandbox(t.db);
    await handlers()["category.changed"]?.({}, { shopId: SHOP_A });
    expect(calls).toHaveLength(1);
  });
});
