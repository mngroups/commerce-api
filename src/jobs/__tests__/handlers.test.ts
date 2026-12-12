import { createTestDb } from "../../__tests__/db.js";
import { seedShop } from "../../__tests__/fixtures.js";
import { SHOP_A } from "../../__tests__/helpers.js";
import { shops } from "../../db/schema/index.js";
import type { NotificationSender } from "../../ports/notifications.js";
import { createHandlers } from "../handlers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
const sent: unknown[] = [];
const notifier: NotificationSender = { send: async (m) => void sent.push(m) };
beforeEach(async () => {
  t = await createTestDb();
  await seedShop(t.db, SHOP_A);
  sent.length = 0;
});
afterEach(() => t.close());

describe("outbox handlers", () => {
  it("posts changed tags to the shop's storefront with its bearer secret", async () => {
    await t.db.update(shops).set({
      storefrontRevalidateUrl: "https://toko.example/api/revalidate",
      storefrontRevalidateSecret: "s3cret",
    });
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 200 });
    }) as typeof globalThis.fetch;
    const h = createHandlers({ db: t.db, notifier, fetch });
    await h["product.changed"]?.({ product_ids: ["p1"] }, { shopId: SHOP_A });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://toko.example/api/revalidate");
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer s3cret" });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      shop_id: SHOP_A,
      tags: ["products", "product:p1"],
    });
    await h["stock.changed"]?.({ variant_ids: ["v1"] }, { shopId: SHOP_A });
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      shop_id: SHOP_A,
      tags: ["products", "variant:v1"],
    });
  });

  it("falls back to the deployment-wide storefront when the shop has no url", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 200 });
    }) as typeof globalThis.fetch;
    const storefront = { url: "https://omza.mngroup.id/api/revalidate", secret: "f".repeat(32) };
    const h = createHandlers({ db: t.db, notifier, fetch, storefront });
    await h["product.changed"]?.({ product_ids: ["p1"] }, { shopId: SHOP_A });
    expect(calls[0]?.url).toBe(storefront.url);
    expect(calls[0]?.init.headers).toMatchObject({ authorization: `Bearer ${storefront.secret}` });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      shop_id: SHOP_A,
      tags: ["products", "product:p1"],
    });
  });

  it("prefers the shop's own storefront over the fallback", async () => {
    await t.db.update(shops).set({
      storefrontRevalidateUrl: "https://toko.example/r",
      storefrontRevalidateSecret: "own",
    });
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 200 });
    }) as typeof globalThis.fetch;
    const h = createHandlers({
      db: t.db,
      notifier,
      fetch,
      storefront: { url: "https://omza.mngroup.id/api/revalidate", secret: "f".repeat(32) },
    });
    await h["product.changed"]?.({ product_ids: [] }, { shopId: SHOP_A });
    expect(calls[0]?.url).toBe("https://toko.example/r");
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer own" });
  });

  it("revalidates the config on publish and categories on a category change", async () => {
    const bodies: unknown[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 200 });
    }) as typeof globalThis.fetch;
    const h = createHandlers({ db: t.db, notifier, fetch, storefront: { url: "https://s/r" } });
    await h["storefront.changed"]?.({ tags: ["config"] }, { shopId: SHOP_A });
    await h["category.changed"]?.({}, { shopId: SHOP_A });
    expect(bodies).toEqual([
      { shop_id: SHOP_A, tags: ["config"] },
      { shop_id: SHOP_A, tags: ["categories"] },
    ]);
  });

  it("fails the delivery when the storefront answers an error, so it is retried", async () => {
    await t.db.update(shops).set({ storefrontRevalidateUrl: "https://toko.example/r" });
    const fetch = (async () => new Response(null, { status: 500 })) as typeof globalThis.fetch;
    const h = createHandlers({ db: t.db, notifier, fetch });
    await expect(h["product.changed"]?.({ product_ids: [] }, { shopId: SHOP_A })).rejects.toThrow(
      /500/
    );
  });

  it("skips revalidation when the shop has no storefront url", async () => {
    let called = false;
    const fetch = (async () => {
      called = true;
      return new Response(null);
    }) as typeof globalThis.fetch;
    const h = createHandlers({ db: t.db, notifier, fetch });
    await h["product.changed"]?.({ product_ids: ["p1"] }, { shopId: SHOP_A });
    await h["product.changed"]?.({ product_ids: ["p1"] }, { shopId: null });
    expect(called).toBe(false);
  });

  it("sends notifications through the notifier", async () => {
    const h = createHandlers({ db: t.db, notifier, fetch: globalThis.fetch });
    await h["notification.send"]?.(
      { to: "a@x.com", subject: "Hai", text: "Halo" },
      { shopId: null }
    );
    expect(sent).toEqual([{ to: "a@x.com", subject: "Hai", text: "Halo" }]);
  });
});
