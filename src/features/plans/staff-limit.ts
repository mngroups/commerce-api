import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { type AuthService, AuthServiceError } from "../../integrations/auth-service.js";
import { plansRepository as repo } from "./repository.js";
import { limitsFor, upgradeName } from "./service.js";

/** A day, less some room: a daily cron that fires a little early must not skip a day. */
const RESEND_AFTER_MS = 20 * 60 * 60 * 1000;

export type StaffLimitDeps = {
  db: Db;
  auth: AuthService;
  log?: { warn(obj: object, msg: string): void };
};

/**
 * Tells monexa-auth, which enforces it, how many members the shop may have. It sends the limit
 * of this moment, not of when it was queued, so late or repeated events do no harm.
 */
export async function deliverStaffLimit(deps: StaffLimitDeps, shopId: string): Promise<void> {
  // system: a background job for the one shop named here.
  const limit = await withSystem(deps.db, async (tx) => {
    const max = (await limitsFor(tx, shopId, { singleShop: false }))?.limits.max_staff ?? null;
    const next =
      max === null
        ? undefined
        : await upgradeName(tx, (l) => l.max_staff === null || l.max_staff > max);
    return {
      max_members: max,
      upgrade_hint: next ? `Naik ke paket ${next} untuk menambah staf.` : null,
    };
  });
  try {
    await deps.auth.setMemberLimit(shopId, limit);
  } catch (err) {
    if (!(err instanceof AuthServiceError) || err.status !== 404) throw err;
    // A shop without an organization (a seed, a deleted org) has no members to limit.
    deps.log?.warn({ shopId }, "staff limit not sent: auth does not know this organization");
  }
}

/**
 * Queues every shop's limit about once a day: it heals what was missed and reaches the shops
 * that existed before the sync was switched on. Returns how many were queued.
 */
export function queueDailyStaffLimits(db: Db, now: Date): Promise<number> {
  // system: a cross-shop job; each event names its shop.
  return withSystem(db, (tx) =>
    repo.queueStaleStaffLimits(tx, new Date(now.getTime() - RESEND_AFTER_MS))
  );
}
