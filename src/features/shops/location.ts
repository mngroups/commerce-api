import type { ShopLocation, ShopLocationInput } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { ShopRow } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import type { ShopsRepository } from "./repository.js";
import { MESSAGES_SHOPS } from "./service.js";

const toLocation = (row: ShopRow): ShopLocation => ({
  address: row.address ?? null,
  lat: row.lat,
  lng: row.lng,
  region_code: row.regionCode,
  service_radius_m: row.serviceRadiusM,
});

/** F5 (prepared): operators set a shop's location; its staff can read it. */
export function createShopLocationService(db: Db, repo: ShopsRepository) {
  return {
    async get(shopId: string): Promise<ShopLocation> {
      const row = await withShop(db, shopId, (tx) => repo.findShop(tx, shopId));
      if (!row) throw new AppError(404, MESSAGES_SHOPS.notFound);
      return toLocation(row);
    },

    async getAny(shopId: string): Promise<ShopLocation> {
      // system: an operator reads any shop's location; the query names the shop
      const row = await withSystem(db, (tx) => repo.findShop(tx, shopId));
      if (!row) throw new AppError(404, MESSAGES_SHOPS.notFound);
      return toLocation(row);
    },

    /** A full replace: null clears a field. */
    async set(shopId: string, input: ShopLocationInput): Promise<ShopLocation> {
      // system: an operator edits any shop's location; the query names the shop
      return withSystem(db, async (tx) => {
        if (!(await repo.findShop(tx, shopId))) throw new AppError(404, MESSAGES_SHOPS.notFound);
        const row = await repo.updateShop(tx, shopId, {
          address: input.address,
          lat: input.lat,
          lng: input.lng,
          regionCode: input.region_code,
          serviceRadiusM: input.service_radius_m,
        });
        return toLocation(row);
      });
    },
  };
}

export type ShopLocationService = ReturnType<typeof createShopLocationService>;
