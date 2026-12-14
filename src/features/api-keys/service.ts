import { createHash, randomBytes } from "node:crypto";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import { SHOP_API_SCOPES, type ShopApiScope } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { apiKeysRepository as repo } from "./repository.js";

/**
 * F9 (prepared): machine credentials for a shop's own systems (Juwal POS, project 9).
 * Project 9 adds the routes; the key format and its checks live here.
 */
const PREFIX = "omz_";
const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");

export async function issueShopApiKey(
  db: Db,
  shopId: string,
  p: { name: string; scopes: ShopApiScope[]; actor: string }
): Promise<{ id: string; key: string }> {
  if (p.scopes.length === 0 || p.scopes.some((s) => !SHOP_API_SCOPES.includes(s))) {
    throw new AppError(422, "Hak akses kunci API tidak dikenal");
  }
  const key = PREFIX + randomBytes(32).toString("base64url");
  const row = await withShop(db, shopId, (tx) =>
    repo.insert(tx, {
      shopId,
      name: p.name,
      keyPrefix: key.slice(0, 12),
      keyHash: hashOf(key),
      scopes: [...new Set(p.scopes)],
      createdBy: p.actor,
    })
  );
  return { id: row.id, key };
}

/** The key's shop and scopes, or null for a malformed, unknown or revoked key. */
export async function verifyShopApiKey(
  db: Db,
  key: string
): Promise<{ keyId: string; shopId: string; scopes: ShopApiScope[] } | null> {
  if (!key.startsWith(PREFIX)) return null;
  // system: an API key names its own shop; the lookup is by the key's unique hash
  const row = await withSystem(db, (tx) => repo.useByHash(tx, hashOf(key), new Date()));
  return row ? { keyId: row.id, shopId: row.shopId, scopes: row.scopes } : null;
}

/** Revoking another shop's key (or an unknown id) changes nothing. */
export async function revokeShopApiKey(db: Db, shopId: string, id: string): Promise<void> {
  await withShop(db, shopId, (tx) => repo.revoke(tx, id, new Date()));
}
