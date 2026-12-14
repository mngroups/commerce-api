import type { IdentityVerify, IdentityVerifyResult } from "@mono/commerce";
import type { Db } from "../../db/client.js";
import type { BuyerRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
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
  // system: buyers and login codes are platform-wide.
  return withSystem(db, async (tx) => {
    await buyers.consume(tx, codeId, now);
    const owner = await ownerOf(tx, id);
    if (owner && owner.id !== caller.id) throw new Error("merge not implemented");
    const row = owner ? caller : await repo.updateBuyer(tx, caller.id, identityPatch(id));
    return { profile: toProfile(row), session: null };
  });
}
