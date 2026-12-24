import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { type AuthService, AuthServiceError } from "../../integrations/auth-service.js";
import { orgWideCount } from "../shop-access/repository.js";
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
 * The member limit monexa-auth holds for an org, as a backstop to the per-shop check here. One
 * shop: that shop's `max_staff` (every member counts, org-wide ones too). Several: the sum of
 * every shop's `max_staff` plus the org-wide members, who count against no shop. `null` when any
 * shop is unlimited.
 */
export async function orgStaffLimit(
  tx: Db,
  orgId: string,
  /** Org-wide members about to be added, counted already (several shops only). */
  extraOrgWide = 0
): Promise<number | null> {
  const shopIds = await repo.shopIdsOfOrg(tx, orgId);
  let total = 0;
  for (const shopId of shopIds) {
    const max = (await limitsFor(tx, shopId, { singleShop: false }))?.limits.max_staff ?? null;
    if (max === null) return null;
    total += max;
  }
  return shopIds.length > 1 ? total + (await orgWideCount(tx, orgId)) + extraOrgWide : total;
}

/**
 * Tells monexa-auth, which enforces it, how many members the org may have. It sends the limit
 * of this moment, not of when it was queued, so late or repeated events do no harm. `id` is an
 * org id; an event queued before orgs owned shops carries a shop id, whose org is used.
 */
export async function deliverStaffLimit(
  deps: StaffLimitDeps,
  id: string,
  opts: { extraOrgWide?: number } = {}
): Promise<void> {
  // system: a background job for the one org named here.
  const limit = await withSystem(deps.db, async (tx) => {
    const orgId = (await repo.orgOfShop(tx, id)) ?? id;
    const max = await orgStaffLimit(tx, orgId, opts.extraOrgWide);
    const next =
      max === null
        ? undefined
        : await upgradeName(tx, (l) => l.max_staff === null || l.max_staff > max);
    return {
      orgId,
      limit: {
        max_members: max,
        upgrade_hint: next ? `Naik ke paket ${next} untuk menambah staf.` : null,
      },
    };
  });
  try {
    await deps.auth.setMemberLimit(limit.orgId, limit.limit);
  } catch (err) {
    if (!(err instanceof AuthServiceError) || err.status !== 404) throw err;
    // An org auth does not know (a seed, a deleted org) has no members to limit.
    deps.log?.warn(
      { orgId: limit.orgId },
      "staff limit not sent: auth does not know this organization"
    );
  }
}

/**
 * Queues every org's limit about once a day: it heals what was missed and reaches the orgs
 * that existed before the sync was switched on. Returns how many were queued.
 */
export function queueDailyStaffLimits(db: Db, now: Date): Promise<number> {
  // system: a cross-org job; each event names its org.
  return withSystem(db, (tx) =>
    repo.queueStaleStaffLimits(tx, new Date(now.getTime() - RESEND_AFTER_MS))
  );
}
