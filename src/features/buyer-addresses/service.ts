import type { BuyerAddress, BuyerAddressInput } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { BuyerAddressRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { type AddressValues, buyerAddressesRepository as repo } from "./repository.js";
import type { AddressPatch } from "./schema.js";

export const MESSAGES_ADDRESSES = {
  notFound: "Alamat tidak ditemukan",
  tooMany: "Maksimal 20 alamat tersimpan",
} as const;

export const MAX_ADDRESSES = 20;

export function toAddress(r: BuyerAddressRow): BuyerAddress {
  return {
    id: r.id,
    label: r.label,
    recipient: r.recipient,
    phone: r.phone,
    line1: r.line1,
    district: r.district,
    city: r.city,
    province: r.province,
    postal_code: r.postalCode,
    note: r.note,
    lat: r.lat,
    lng: r.lng,
    is_default: r.isDefault,
  };
}

function values(p: AddressPatch): Partial<AddressValues> {
  const v: Partial<AddressValues> = {
    label: p.label,
    recipient: p.recipient,
    phone: p.phone,
    line1: p.line1,
    district: p.district,
    city: p.city,
    province: p.province,
    postalCode: p.postal_code,
    note: p.note,
    lat: p.lat,
    lng: p.lng,
    isDefault: p.is_default,
  };
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined));
}

/** A buyer's saved addresses: at most 20, exactly one default while any exist. */
export function createBuyerAddressesService(db: Db) {
  const tx = <T>(fn: (tx: Db) => Promise<T>) =>
    // system: buyer addresses are platform-wide, like buyers; every query names the buyer.
    withSystem(db, fn);

  return {
    list(buyerId: string): Promise<{ items: BuyerAddress[] }> {
      return tx(async (t) => ({ items: (await repo.list(t, buyerId)).map(toAddress) }));
    },

    create(buyerId: string, input: BuyerAddressInput): Promise<BuyerAddress> {
      return tx(async (t) => {
        await repo.lockBuyer(t, buyerId);
        const n = await repo.count(t, buyerId);
        if (n >= MAX_ADDRESSES) throw new AppError(422, MESSAGES_ADDRESSES.tooMany);
        const isDefault = n === 0 || input.is_default === true;
        if (isDefault) await repo.clearDefault(t, buyerId);
        const row = await repo.insert(t, buyerId, {
          ...(values(input) as AddressValues),
          isDefault,
        });
        return toAddress(row);
      });
    },

    update(buyerId: string, id: string, patch: AddressPatch): Promise<BuyerAddress> {
      return tx(async (t) => {
        await repo.lockBuyer(t, buyerId);
        const current = await repo.find(t, buyerId, id);
        if (!current) throw new AppError(404, MESSAGES_ADDRESSES.notFound);
        const v = values(patch);
        // The default moves only by choosing another one.
        if (v.isDefault === false && current.isDefault) delete v.isDefault;
        if (v.isDefault) await repo.clearDefault(t, buyerId, id);
        return toAddress(await repo.update(t, buyerId, id, v));
      });
    },

    remove(buyerId: string, id: string): Promise<void> {
      return tx(async (t) => {
        await repo.lockBuyer(t, buyerId);
        const current = await repo.find(t, buyerId, id);
        if (!current) throw new AppError(404, MESSAGES_ADDRESSES.notFound);
        await repo.remove(t, buyerId, id);
        if (current.isDefault) await repo.promoteOldest(t, buyerId);
      });
    },
  };
}

export type BuyerAddressesService = ReturnType<typeof createBuyerAddressesService>;
