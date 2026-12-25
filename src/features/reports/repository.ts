import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  CURRENT_SUBSCRIPTION_STATUSES,
  plans,
  platformInvoices,
  shopSubscriptions,
  shops,
} from "../../db/schema/index.js";

/** Invoices that were really sent: never a draft or a void one. */
const BILLED = ["issued", "paid"] as const;

/** Queries for the platform report: named columns only, demo shops never. */
export const reportsRepository = {
  /** Every real shop with its current subscription, if any (at most one by a unique index). */
  shops(tx: Db) {
    return (
      tx
        .select({
          id: shops.id,
          name: shops.name,
          status: shops.status,
          createdAt: shops.createdAt,
          planCode: shopSubscriptions.planCode,
          subscriptionStatus: shopSubscriptions.status,
          monthlyPrice: plans.monthlyPrice,
          periodEnd: shopSubscriptions.currentPeriodEnd,
          activatedAt: shopSubscriptions.activatedAt,
        })
        .from(shops)
        .leftJoin(
          shopSubscriptions,
          and(
            eq(shopSubscriptions.shopId, shops.id),
            inArray(shopSubscriptions.status, [...CURRENT_SUBSCRIPTION_STATUSES])
          )
        )
        .leftJoin(plans, eq(plans.code, shopSubscriptions.planCode))
        // Sandbox shops (mode uji) are tests, not revenue.
        .where(and(eq(shops.isDemo, false), eq(shops.isSandbox, false)))
        .orderBy(asc(shops.createdAt), asc(shops.id))
    );
  },

  invoices(tx: Db) {
    return tx
      .select({
        id: platformInvoices.id,
        shopId: platformInvoices.shopId,
        number: platformInvoices.number,
        period: platformInvoices.period,
        kind: platformInvoices.kind,
        status: platformInvoices.status,
        total: platformInvoices.total,
        issuedAt: platformInvoices.issuedAt,
        dueAt: platformInvoices.dueAt,
        paidAt: platformInvoices.paidAt,
      })
      .from(platformInvoices)
      .innerJoin(shops, eq(shops.id, platformInvoices.shopId))
      .where(
        and(
          eq(shops.isDemo, false),
          eq(shops.isSandbox, false),
          inArray(platformInvoices.status, [...BILLED])
        )
      )
      .orderBy(asc(platformInvoices.period), asc(platformInvoices.number));
  },
};
