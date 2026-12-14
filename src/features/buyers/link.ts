import type { IdentityVerify, IdentityVerifyResult } from "@mono/commerce";
import type { Db } from "../../db/client.js";
import type { BuyerRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { mergeBuyers } from "./merge.js";
import { buyersRepository as repo } from "./repository.js";
import {
  type BuyersService,
  type Identifier,
  identifierOf,
  ownerOf,
  toProfile,
} from "./service.js";

/** The columns that hold a verified identifier. A phone is also the contact number. */
export function identityPatch(id: Identifier) {
  return id.channel === "email"
    ? { email: id.destination }
    : { phoneE164: id.destination, phone: id.destination, phoneVerified: true };
}

/**
 * A signed-in buyer proves a second email or number. Unowned → it is attached (replacing
 * one of the same kind: that is how a buyer changes it). Owned by another buyer → merge.
 */
export async function linkIdentity(
  db: Db,
  buyers: BuyersService,
  caller: BuyerRow,
  body: IdentityVerify
): Promise<IdentityVerifyResult> {
  const id = identifierOf(body);
  const now = new Date();
  const codeId = await buyers.check(id, body.code, now);
  // Spent in its own transaction, so a refused merge (409) still uses the code up.
  // system: login codes are platform-wide.
  await withSystem(db, (tx) => buyers.consume(tx, codeId, now));
  // system: a merge moves the orders and customer rows of every shop the buyers used.
  return withSystem(db, async (tx) => {
    const owner = await ownerOf(tx, id);
    if (!owner) {
      const row = await repo.updateBuyer(tx, caller.id, identityPatch(id));
      return { profile: toProfile(row), session: null };
    }
    if (owner.id === caller.id) return { profile: toProfile(caller), session: null };
    const { survivor } = await mergeBuyers(tx, caller.id, owner.id);
    // The caller's own sessions went with the absorbed row: hand them the survivor's.
    const session =
      survivor.id === caller.id ? null : await buyers.startSession(tx, survivor.id, now);
    return { profile: toProfile(survivor), session };
  });
}
