import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { BuyerRow } from "../../db/schema/index.js";
import { mergeRepository as merges } from "./merge-repository.js";
import { buyersRepository as repo } from "./repository.js";
import { MESSAGES_BUYERS } from "./service.js";

/**
 * Every table with a foreign key to `buyers`. A test compares this with the database, so
 * a new referencing table fails until `mergeBuyers` handles it.
 */
export const BUYER_REFERENCES = [
  "orders",
  "checkouts",
  "carts",
  "buyer_addresses",
  "buyer_businesses",
  "shop_customers",
  "buyer_sessions",
  "buyer_merges",
] as const;

const older = (a: BuyerRow, b: BuyerRow) => {
  const diff = a.createdAt.getTime() - b.createdAt.getTime();
  return diff < 0 || (diff === 0 && a.id < b.id) ? a : b;
};
const clash = (x: string | null, y: string | null) => x !== null && y !== null && x !== y;

/**
 * One person, two buyer rows: everything moves to the older row and the newer one is
 * deleted, recorded in `buyer_merges`. Call inside `withSystem` (orders and customers of
 * every shop move). Two different emails or numbers can't be one account: 409, no writes.
 */
export async function mergeBuyers(
  tx: Db,
  aId: string,
  bId: string
): Promise<{ survivor: BuyerRow; absorbedId: string }> {
  const [a, b] = await merges.lockPair(tx, aId, bId);
  if (!a || !b) throw new AppError(404, MESSAGES_BUYERS.signIn);
  if (clash(a.email, b.email) || clash(a.phoneE164, b.phoneE164)) {
    throw new AppError(409, MESSAGES_BUYERS.identityConflict);
  }
  const keep = older(a, b);
  const gone = keep === a ? b : a;

  const moved: Record<string, number> = {
    orders: await merges.moveOrders(tx, gone.id, keep.id),
    checkouts: await merges.moveCheckouts(tx, gone.id, keep.id),
    carts: await merges.moveCarts(tx, gone.id, keep.id),
    buyer_addresses: await merges.moveAddresses(tx, gone.id, keep.id),
    buyer_businesses: await merges.moveBusiness(tx, gone.id, keep.id),
    shop_customers: await merges.combineCustomers(tx, gone.id, keep.id),
    buyer_sessions: await merges.deleteSessions(tx, gone.id),
    buyer_merges: await merges.repointMerges(tx, gone.id, keep.id),
  };
  // Deleted before the survivor takes its identifiers: both are unique columns.
  await merges.deleteBuyer(tx, gone.id);
  const takePhone = !keep.phone && gone.phone !== null;
  const survivor = await repo.updateBuyer(tx, keep.id, {
    email: keep.email ?? gone.email,
    phoneE164: keep.phoneE164 ?? gone.phoneE164,
    name: keep.name ?? gone.name,
    ...(takePhone ? { phone: gone.phone, phoneVerified: gone.phoneVerified } : {}),
  });
  await merges.insertMerge(tx, {
    survivorId: keep.id,
    absorbedId: gone.id,
    absorbedEmail: gone.email,
    absorbedPhoneE164: gone.phoneE164,
    moved,
  });
  return { survivor, absorbedId: gone.id };
}
