import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { type AuthService, AuthServiceError } from "../../integrations/auth-service.js";
import { localMonthStart } from "../../lib/local-time.js";
import { billingRepository } from "../billing/repository.js";
import { memberAccessIn } from "../shop-access/grants.js";
import { OWNER_ROLE_NAME } from "../shop-access/owner-role.js";
import { platformOverviewRepository as repo } from "./repository.js";
import type { PlatformOverview } from "./schema.js";

const TRIAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

type ShopRef = { id: string; orgId: string; name: string };
type Options = {
  auth?: Pick<AuthService, "listMembers">;
  log?: { warn: (obj: object, msg: string) => void };
};

/** The platform operator's dashboard: every shop, computed on read. */
export function createPlatformOverviewService(db: Db, { auth, log }: Options = {}) {
  /**
   * The org's shops that no restricted "Pemilik Toko" holds. An org auth does not know (seed
   * or demo orgs) has none to report.
   */
  async function ownerlessIn(
    authService: Pick<AuthService, "listMembers">,
    orgId: string,
    shops: ShopRef[]
  ): Promise<ShopRef[]> {
    let members: Awaited<ReturnType<AuthService["listMembers"]>>;
    try {
      members = await authService.listMembers(orgId);
    } catch (err) {
      if (err instanceof AuthServiceError && err.status === 404) return [];
      throw err;
    }
    const access = await memberAccessIn(db, orgId);
    const owned = new Set(
      members
        .filter((m) => m.roles.some((r) => r.name === OWNER_ROLE_NAME))
        .flatMap((m) => {
          const a = access.get(m.user_id);
          return a && !a.orgWide ? a.shopIds : [];
        })
    );
    return shops.filter((shop) => !owned.has(shop.id));
  }

  /** `null` when auth cannot answer: a partial list would read as "the rest have an owner". */
  async function shopsWithoutOwner(
    shops: ShopRef[]
  ): Promise<PlatformOverview["shops_without_owner"]> {
    if (!auth) return null;
    const byOrg = new Map<string, ShopRef[]>();
    for (const shop of shops) byOrg.set(shop.orgId, [...(byOrg.get(shop.orgId) ?? []), shop]);
    try {
      const lists = await Promise.all(
        [...byOrg].map(([orgId, orgShops]) => ownerlessIn(auth, orgId, orgShops))
      );
      const missing = new Set(lists.flat().map((shop) => shop.id));
      return shops.filter((s) => missing.has(s.id)).map(({ id, name }) => ({ id, name }));
    } catch (err) {
      log?.warn({ err }, "platform overview: owners unknown");
      return null;
    }
  }

  return {
    async get(): Promise<PlatformOverview> {
      const now = new Date();
      // system: the operator's overview spans every shop.
      const { shops, overdue } = await withSystem(db, async (tx) => ({
        shops: await repo.shopsWithPlan(tx),
        overdue: await billingRepository.overdueInvoices(tx, now),
      }));

      const monthStart = localMonthStart(now, "Asia/Jakarta");
      const byPlan = new Map<string, PlatformOverview["shops_by_plan"][number]>();
      const trials: (PlatformOverview["trials_ending"][number] & { end: number })[] = [];
      // An operator closed the others on purpose: nothing to follow up there.
      const open = shops.filter((s) => s.suspendedReason !== "operator");
      for (const { planCode, status, periodEnd } of shops) {
        if (!planCode || !status || !periodEnd) continue;
        const key = `${planCode}:${status}`;
        const entry = byPlan.get(key) ?? { plan_code: planCode, status, count: 0 };
        entry.count += 1;
        byPlan.set(key, entry);
      }
      for (const { id, name, planCode, status, periodEnd } of open) {
        if (!planCode || !periodEnd) continue;
        const end = periodEnd.getTime();
        const left = end - now.getTime();
        if (status === "trial" && left >= 0 && left <= TRIAL_WINDOW_MS) {
          trials.push({ id, name, plan_code: planCode, period_end: periodEnd.toISOString(), end });
        }
      }

      return {
        total_shops: shops.length,
        shops_by_plan: [...byPlan].sort(([a], [b]) => a.localeCompare(b)).map(([, entry]) => entry),
        new_shops_this_month: shops.filter((s) => s.createdAt >= monthStart).length,
        trials_ending: trials.sort((a, b) => a.end - b.end).map(({ end: _, ...trial }) => trial),
        overdue_invoices: {
          count: overdue.length,
          total: overdue.reduce((sum, invoice) => sum + invoice.total, 0),
        },
        shops_without_owner: await shopsWithoutOwner(open),
      };
    },
  };
}

export type PlatformOverviewService = ReturnType<typeof createPlatformOverviewService>;
