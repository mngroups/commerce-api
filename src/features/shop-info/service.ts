import { type ShopInfo, shopInfoSchema } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { shops } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { type RevalidateNow, revalidateAfterCommit } from "../../jobs/revalidate.js";
import { hasFeature, MESSAGES_PLANS } from "../plans/service.js";

export const MESSAGES_SHOP_INFO = { notFound: "Toko tidak ditemukan" } as const;

export type ShopInfoView = { info: ShopInfo; locked: boolean };

/** The seller's store info (`/info` page): readable on every plan, writable with `ai_visibility`. */
export function createShopInfoService(
  db: Db,
  opts: {
    singleShopId?: string;
    revalidateNow?: RevalidateNow;
    log?: { warn(obj: object, msg: string): void };
  } = {}
) {
  const limits = { singleShop: Boolean(opts.singleShopId) };

  /** What is stored reads as a full `ShopInfo`; empty or outgrown data reads as empty. */
  const read = (raw: unknown): ShopInfo => {
    const parsed = shopInfoSchema.safeParse(raw ?? {});
    return parsed.success ? parsed.data : shopInfoSchema.parse({});
  };

  async function load(tx: Db, shopId: string) {
    const [row] = await tx.select({ info: shops.shopInfo }).from(shops).where(eq(shops.id, shopId));
    if (!row) throw new AppError(404, MESSAGES_SHOP_INFO.notFound);
    return row.info;
  }

  return {
    get(caller: ShopCaller): Promise<ShopInfoView> {
      // system: `shops` is the tenant table itself; filtered by the caller's own id.
      return withSystem(db, async (tx) => ({
        info: read(await load(tx, caller.shopId)),
        locked: !(await hasFeature(tx, caller.shopId, "ai_visibility", limits)),
      }));
    },

    /** Replaces the whole info. A plan without `ai_visibility` is refused with 403. */
    async put(caller: ShopCaller, info: ShopInfo): Promise<ShopInfoView> {
      // system: `shops` is the tenant table itself; filtered by the caller's own id.
      const saved = await withSystem(db, async (tx) => {
        await load(tx, caller.shopId);
        if (!(await hasFeature(tx, caller.shopId, "ai_visibility", limits))) {
          throw new AppError(403, MESSAGES_PLANS.aiVisibility);
        }
        await tx.update(shops).set({ shopInfo: info }).where(eq(shops.id, caller.shopId));
        await enqueue(tx, {
          shopId: caller.shopId,
          topic: "storefront.changed",
          payload: { tags: ["config"] },
        });
        return { info, locked: false } as ShopInfoView;
      });
      await revalidateAfterCommit(caller.shopId, opts);
      return saved;
    },
  };
}

export type ShopInfoService = ReturnType<typeof createShopInfoService>;
