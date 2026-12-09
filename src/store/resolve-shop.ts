import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type ShopRow, shops } from "../db/schema/index.js";
import type { Env } from "../env.js";

export const MESSAGE_SHOP_NOT_FOUND = "Toko tidak ditemukan";

/**
 * Which shop a Store API request is for, in order: the pinned single shop, an explicit
 * slug (the mall), the custom domain, then `<slug><PLATFORM_HOST_SUFFIX>`.
 */
export async function resolveShop(
  db: Db,
  input: { host?: string; slug?: string },
  env: Pick<Env, "SINGLE_SHOP_ID" | "PLATFORM_HOST_SUFFIX">
): Promise<ShopRow> {
  const host = input.host?.toLowerCase().replace(/:\d+$/, "");
  const suffix = env.PLATFORM_HOST_SUFFIX;
  const where = env.SINGLE_SHOP_ID
    ? eq(shops.id, env.SINGLE_SHOP_ID)
    : input.slug
      ? eq(shops.slug, input.slug)
      : host && suffix && host.endsWith(suffix)
        ? eq(shops.slug, host.slice(0, -suffix.length))
        : host
          ? eq(shops.domain, host)
          : undefined;
  const [row] = where ? await db.select().from(shops).where(where) : [];
  if (!row || row.status !== "active") throw new AppError(404, MESSAGE_SHOP_NOT_FOUND);
  return row;
}
