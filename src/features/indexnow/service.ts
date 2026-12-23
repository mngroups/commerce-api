import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { products, shops } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { storefrontHost } from "../marketing/service.js";

export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
/** At most one ping per shop in this window. */
export const INDEXNOW_THROTTLE_MS = 10 * 60_000;
const TIMEOUT_MS = 5000;
/** IndexNow takes up to 10 000 urls; a handful of products is all one change names. */
const MAX_SLUGS = 50;

export type IndexNow = {
  /**
   * Tells Bing and friends the shop's public pages changed: the home page and sitemap, plus
   * the given products. Never throws; a hint that fails is only logged. Does nothing without a
   * key, for demo, sandbox and unknown shops, and within 10 minutes of the last ping.
   */
  ping(shopId: string | null, opts?: { productIds?: string[] }): Promise<void>;
};

export function createIndexNow(deps: {
  db: Db;
  fetch: typeof fetch;
  /** `INDEXNOW_KEY`; unset turns pinging off. */
  key?: string;
  hostSuffix?: string;
  log?: { warn(obj: object, msg: string): void };
  now?: () => Date;
}): IndexNow {
  const now = deps.now ?? (() => new Date());
  return {
    async ping(shopId, opts = {}) {
      if (!deps.key || !shopId) return;
      try {
        const [shop] = await deps.db.select().from(shops).where(eq(shops.id, shopId));
        if (!shop || shop.isDemo || shop.isSandbox) return;
        const host = storefrontHost(shop, deps.hostSuffix);
        if (!host) return;
        // Claim the slot first, so two events at once ping once. A failed ping keeps it: a hint.
        const at = now();
        const claimed = await deps.db
          .update(shops)
          .set({ indexnowPingedAt: at })
          .where(
            and(
              eq(shops.id, shopId),
              or(
                isNull(shops.indexnowPingedAt),
                lt(shops.indexnowPingedAt, new Date(at.getTime() - INDEXNOW_THROTTLE_MS))
              )
            )
          )
          .returning({ id: shops.id });
        if (claimed.length === 0) return;
        const slugs = opts.productIds?.length
          ? await withShop(deps.db, shopId, (tx) =>
              tx
                .select({ slug: products.slug })
                .from(products)
                .where(
                  and(
                    inArray(products.id, opts.productIds?.slice(0, MAX_SLUGS) ?? []),
                    eq(products.status, "active")
                  )
                )
            )
          : [];
        const base = `https://${host}`;
        const res = await deps.fetch(INDEXNOW_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            host,
            key: deps.key,
            keyLocation: `${base}/indexnow.txt`,
            urlList: [
              `${base}/`,
              `${base}/sitemap.xml`,
              ...slugs.map((s) => `${base}/produk/${s.slug}`),
            ],
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        // 200 and 202 are accepted; anything else is only worth a log line.
        if (!res.ok) deps.log?.warn({ shopId, status: res.status }, "indexnow ping refused");
      } catch (err) {
        deps.log?.warn({ err, shopId }, "indexnow ping failed");
      }
    },
  };
}
