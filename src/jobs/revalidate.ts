import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { shops } from "../db/schema/index.js";

/** A shop's own revalidate hook, when it has one. */
export type RevalidateHook = { url: string | null; secret: string | null };

/** Tells a shop's storefront which cache tags went stale; throws when it refuses. */
export type Revalidator = (
  shopId: string | null,
  tags: string[],
  opts?: {
    timeoutMs?: number;
    /** Read before the shop was deleted; otherwise it is looked up. */
    hook?: RevalidateHook;
  }
) => Promise<void>;

/**
 * The storefront's revalidate hook: the shop's own url, else the Omza storefront deployment.
 * The outbox handler is the guarantee; a request may also call it right after its commit.
 */
export function createRevalidator(deps: {
  db: Db;
  fetch: typeof fetch;
  /** The Omza storefront deployment: used for shops without their own revalidate url. */
  storefront?: { url?: string; secret?: string };
}): Revalidator {
  return async (shopId, tags, opts = {}) => {
    if (!shopId) return;
    const [shop] = opts.hook
      ? [opts.hook]
      : await deps.db
          .select({ url: shops.storefrontRevalidateUrl, secret: shops.storefrontRevalidateSecret })
          .from(shops)
          .where(eq(shops.id, shopId));
    if (!shop) return;
    const target = shop.url
      ? { url: shop.url, secret: shop.secret }
      : { url: deps.storefront?.url, secret: deps.storefront?.secret };
    if (!target.url) return;
    const res = await deps.fetch(target.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(target.secret ? { authorization: `Bearer ${target.secret}` } : {}),
      },
      body: JSON.stringify({ shop_id: shopId, tags }),
      // A storefront that hangs must not hold the outbox batch (and its row locks).
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
    if (!res.ok) throw new Error(`storefront revalidate failed: ${res.status}`);
  };
}

/** Revalidates a shop's storefront config right after a request's commit. */
export type RevalidateNow = (shopId: string, hook?: RevalidateHook) => Promise<void>;

/**
 * Best effort, after the commit and never inside it, so the seller who opens the store at
 * once sees the change. A refusal is only logged: the outbox event delivers it anyway. A deleted
 * shop has no event and no row left, so its `hook` is passed and the cache expires by itself.
 */
export async function revalidateAfterCommit(
  shopId: string,
  deps: { revalidateNow?: RevalidateNow; log?: { warn(obj: object, msg: string): void } },
  hook?: RevalidateHook
): Promise<void> {
  await deps.revalidateNow?.(shopId, hook).catch((err) => {
    deps.log?.warn({ err, shopId }, "storefront revalidate after save failed");
  });
}
