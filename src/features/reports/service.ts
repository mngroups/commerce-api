import type { Db } from "../../db/client.js";
import type { CurrentSubscriptionStatus } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { reportsRepository as repo } from "./repository.js";
import type { PlatformReport } from "./schema.js";

const iso = (at: Date | null) => at?.toISOString() ?? null;

/** Business logic: no Fastify, no SQL. `now` is injectable for tests. */
export function createReportsService(db: Db, now: () => Date = () => new Date()) {
  return {
    async platform(): Promise<PlatformReport> {
      // system: the platform report covers every real shop, for the platform owner only.
      const { shops, invoices } = await withSystem(db, async (tx) => ({
        shops: await repo.shops(tx),
        invoices: await repo.invoices(tx),
      }));
      return {
        schema_version: 1,
        generated_at: now().toISOString(),
        shops: shops.map((s) => ({
          id: s.id,
          name: s.name,
          status: s.status,
          created_at: s.createdAt.toISOString(),
          subscription:
            s.planCode && s.periodEnd
              ? {
                  plan_code: s.planCode,
                  status: s.subscriptionStatus as CurrentSubscriptionStatus,
                  monthly_price: s.monthlyPrice ?? 0,
                  period_end: s.periodEnd.toISOString(),
                  activated_at: iso(s.activatedAt),
                }
              : null,
        })),
        platform_invoices: invoices.map((i) => ({
          id: i.id,
          shop_id: i.shopId,
          number: i.number,
          period: i.period,
          kind: i.kind,
          status: i.status as "issued" | "paid",
          total: i.total,
          issued_at: iso(i.issuedAt),
          due_at: iso(i.dueAt),
          paid_at: iso(i.paidAt),
        })),
      };
    },
  };
}

export type ReportsService = ReturnType<typeof createReportsService>;
