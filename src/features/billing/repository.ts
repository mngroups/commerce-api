import {
  and,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  notExists,
  type SQL,
  sql,
  sum,
} from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  addonPurchases,
  CURRENT_SUBSCRIPTION_STATUSES,
  type InvoiceKind,
  type InvoiceStatus,
  ledgerEntries,
  type PlanRow,
  type PlatformInvoiceLineRow,
  type PlatformInvoiceRow,
  plans,
  platformInvoiceLines,
  platformInvoices,
  type ShopRow,
  type ShopSubscriptionRow,
  shopStatusEvents,
  shopSubscriptions,
  shops,
} from "../../db/schema/index.js";
import type { ShopTimezone } from "../../lib/local-time.js";

export type SystemLine = Pick<
  PlatformInvoiceLineRow,
  "kind" | "description" | "amount" | "quantity"
>;

/** Queries only. Invoices are RLS-scoped; jobs and operators call these inside withSystem. */
export const billingRepository = {
  /** Every current subscription past setup, with its plan and shop (the billing job's work list). */
  billable(tx: Db): Promise<{ sub: ShopSubscriptionRow; plan: PlanRow; shop: ShopRow }[]> {
    return (
      tx
        .select({ sub: shopSubscriptions, plan: plans, shop: shops })
        .from(shopSubscriptions)
        .innerJoin(plans, eq(plans.code, shopSubscriptions.planCode))
        .innerJoin(shops, eq(shops.id, shopSubscriptions.shopId))
        // A sandbox shop (mode uji) is never billed: nothing it sells is real.
        .where(
          and(
            inArray(shopSubscriptions.status, [...CURRENT_SUBSCRIPTION_STATUSES]),
            ne(shopSubscriptions.status, "setup"),
            eq(shops.isSandbox, false)
          )
        )
    );
  },

  /** What the shop owes MN in mall fees over `[start, end)`: fees minus reversals. */
  async mallFeeNet(tx: Db, shopId: string, range: { start: Date; end: Date }): Promise<number> {
    const [row] = await tx
      .select({ total: sum(ledgerEntries.amount).mapWith(Number) })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.shopId, shopId),
          eq(ledgerEntries.type, "platform_fee"),
          gte(ledgerEntries.occurredAt, range.start),
          lt(ledgerEntries.occurredAt, range.end)
        )
      );
    return -(row?.total ?? 0) || 0;
  },

  async byShopPeriod(tx: Db, shopId: string, period: string): Promise<PlatformInvoiceRow | null> {
    const [row] = await tx
      .select()
      .from(platformInvoices)
      .where(
        and(
          eq(platformInvoices.shopId, shopId),
          eq(platformInvoices.period, period),
          eq(platformInvoices.kind, "monthly"),
          ne(platformInvoices.status, "void")
        )
      )
      .for("update");
    return row ?? null;
  },

  /**
   * Claims, once per invoice and rule, the issued invoices due before `cutoff` that this rule
   * has not acted on yet; returns their shops. A lift by an operator therefore sticks. Setup
   * invoices never count, and a shop in setup is left alone until it opens.
   */
  async claimOverdue(
    tx: Db,
    cutoff: Date,
    rule: "pastDue" | "suspend",
    now: Date
  ): Promise<string[]> {
    const column =
      rule === "pastDue" ? platformInvoices.pastDueAppliedAt : platformInvoices.suspendAppliedAt;
    const rows = await tx
      .update(platformInvoices)
      .set(rule === "pastDue" ? { pastDueAppliedAt: now } : { suspendAppliedAt: now })
      .where(
        and(
          eq(platformInvoices.kind, "monthly"),
          eq(platformInvoices.status, "issued"),
          lt(platformInvoices.dueAt, cutoff),
          isNull(column),
          notExists(
            tx
              .select({ id: shopSubscriptions.id })
              .from(shopSubscriptions)
              .where(
                and(
                  eq(shopSubscriptions.shopId, platformInvoices.shopId),
                  eq(shopSubscriptions.status, "setup")
                )
              )
          )
        )
      )
      .returning({ shopId: platformInvoices.shopId });
    return [...new Set(rows.map((r) => r.shopId))];
  },

  /** The shops' trial or active subscriptions become past_due; returns how many changed. */
  async markPastDue(tx: Db, shopIds: string[]): Promise<number> {
    if (shopIds.length === 0) return 0;
    const rows = await tx
      .update(shopSubscriptions)
      .set({ status: "past_due" })
      .where(
        and(
          inArray(shopSubscriptions.shopId, shopIds),
          inArray(shopSubscriptions.status, ["trial", "active"])
        )
      )
      .returning({ id: shopSubscriptions.id });
    return rows.length;
  },

  /**
   * The active shops become suspended for being overdue, each with its status event; returns
   * the ones that changed. A shop an operator closed stays closed for that reason. `clock` is
   * read once the shops are locked, so their events never run backwards.
   */
  async suspendShops(tx: Db, shopIds: string[], clock: () => Date): Promise<string[]> {
    if (shopIds.length === 0) return [];
    await tx
      .select({ id: shops.id })
      .from(shops)
      .where(inArray(shops.id, shopIds))
      .orderBy(shops.id)
      .for("update");
    const now = clock();
    const rows = await tx
      .update(shops)
      .set({ status: "suspended", suspendedReason: "overdue", suspendedAt: now })
      .where(and(inArray(shops.id, shopIds), eq(shops.status, "active")))
      .returning({ id: shops.id });
    if (rows.length === 0) return [];
    await tx.insert(shopStatusEvents).values(
      rows.map((r) => ({
        shopId: r.id,
        status: "suspended" as const,
        reason: "overdue" as const,
        at: now,
      }))
    );
    return rows.map((r) => r.id);
  },

  /** Trials that ended before `now`, oldest first; not of shops an operator closed. */
  trialsEnded(tx: Db, now: Date) {
    return tx
      .select({
        shopId: shopSubscriptions.shopId,
        shopName: shops.name,
        planCode: shopSubscriptions.planCode,
        trialEndedAt: shopSubscriptions.currentPeriodEnd,
      })
      .from(shopSubscriptions)
      .innerJoin(shops, eq(shops.id, shopSubscriptions.shopId))
      .where(
        and(
          eq(shopSubscriptions.status, "trial"),
          lt(shopSubscriptions.currentPeriodEnd, now),
          sql`${shops.suspendedReason} is distinct from 'operator'`
        )
      )
      .orderBy(shopSubscriptions.currentPeriodEnd);
  },

  /** Issued monthly and setup invoices past their due date, oldest due first. */
  overdueInvoices(tx: Db, now: Date) {
    return tx
      .select({
        invoiceId: platformInvoices.id,
        kind: platformInvoices.kind,
        number: platformInvoices.number,
        shopId: platformInvoices.shopId,
        shopName: shops.name,
        total: platformInvoices.total,
        dueAt: platformInvoices.dueAt,
      })
      .from(platformInvoices)
      .innerJoin(shops, eq(shops.id, platformInvoices.shopId))
      .where(
        and(
          inArray(platformInvoices.kind, ["monthly", "upfront"]),
          eq(platformInvoices.status, "issued"),
          lt(platformInvoices.dueAt, now)
        )
      )
      .orderBy(platformInvoices.dueAt);
  },

  /** Does the shop have an issued invoice whose due date is before `cutoff`? */
  async hasOverdue(tx: Db, shopId: string, cutoff: Date): Promise<boolean> {
    const [row] = await tx
      .select({ id: platformInvoices.id })
      .from(platformInvoices)
      .where(
        and(
          eq(platformInvoices.shopId, shopId),
          eq(platformInvoices.kind, "monthly"),
          eq(platformInvoices.status, "issued"),
          lt(platformInvoices.dueAt, cutoff)
        )
      )
      .limit(1);
    return Boolean(row);
  },

  /** The shop's past_due subscription back to active, or to trial if never activated. */
  async liftPastDue(tx: Db, shopId: string): Promise<number> {
    const rows = await tx
      .update(shopSubscriptions)
      .set({
        status: sql`case when ${shopSubscriptions.activatedAt} is null then 'trial' else 'active' end`,
      })
      .where(and(eq(shopSubscriptions.shopId, shopId), eq(shopSubscriptions.status, "past_due")))
      .returning({ id: shopSubscriptions.id });
    return rows.length;
  },

  async byId(tx: Db, id: string, opts: { lock?: boolean } = {}) {
    const q = tx.select().from(platformInvoices).where(eq(platformInvoices.id, id));
    const [row] = opts.lock ? await q.for("update") : await q;
    return row ?? null;
  },

  async insertInvoice(
    tx: Db,
    values: typeof platformInvoices.$inferInsert
  ): Promise<PlatformInvoiceRow> {
    const [row] = await tx.insert(platformInvoices).values(values).returning();
    return row as PlatformInvoiceRow;
  },

  async updateInvoice(
    tx: Db,
    id: string,
    values: Partial<PlatformInvoiceRow>
  ): Promise<PlatformInvoiceRow> {
    const [row] = await tx
      .update(platformInvoices)
      .set(values)
      .where(eq(platformInvoices.id, id))
      .returning();
    return row as PlatformInvoiceRow;
  },

  lines(tx: Db, invoiceIds: string[]): Promise<PlatformInvoiceLineRow[]> {
    if (invoiceIds.length === 0) return Promise.resolve([]);
    return tx
      .select()
      .from(platformInvoiceLines)
      .where(inArray(platformInvoiceLines.invoiceId, invoiceIds))
      .orderBy(platformInvoiceLines.createdAt);
  },

  /** Swaps the job's own lines; operator adjustments stay. */
  async replaceSystemLines(
    tx: Db,
    invoiceId: string,
    shopId: string,
    lines: SystemLine[]
  ): Promise<void> {
    await tx
      .delete(platformInvoiceLines)
      .where(
        and(
          eq(platformInvoiceLines.invoiceId, invoiceId),
          eq(platformInvoiceLines.createdBy, "system")
        )
      );
    if (lines.length === 0) return;
    await tx
      .insert(platformInvoiceLines)
      .values(lines.map((l) => ({ ...l, invoiceId, shopId, createdBy: "system" })));
  },

  async insertLine(tx: Db, values: typeof platformInvoiceLines.$inferInsert) {
    const [row] = await tx.insert(platformInvoiceLines).values(values).returning();
    return row as PlatformInvoiceLineRow;
  },

  async deleteAdjustment(tx: Db, invoiceId: string, lineId: string): Promise<boolean> {
    const rows = await tx
      .delete(platformInvoiceLines)
      .where(
        and(
          eq(platformInvoiceLines.id, lineId),
          eq(platformInvoiceLines.invoiceId, invoiceId),
          eq(platformInvoiceLines.kind, "adjustment")
        )
      )
      .returning({ id: platformInvoiceLines.id });
    return rows.length > 0;
  },

  /** The add-on purchase behind each add-on invoice, by invoice id. */
  async addonPurchaseIds(tx: Db, invoiceIds: string[]): Promise<Map<string, string>> {
    if (invoiceIds.length === 0) return new Map();
    const rows = await tx
      .select({ id: addonPurchases.id, invoiceId: addonPurchases.invoiceId })
      .from(addonPurchases)
      .where(inArray(addonPurchases.invoiceId, invoiceIds));
    return new Map(rows.map((r) => [r.invoiceId, r.id]));
  },

  /**
   * The shop's invoices with a setup line, newest first, void ones too: `upfront` ones, and
   * monthly ones from when setup was billed there.
   */
  setupInvoices(tx: Db, shopId: string): Promise<PlatformInvoiceRow[]> {
    return tx
      .select()
      .from(platformInvoices)
      .where(
        and(
          eq(platformInvoices.shopId, shopId),
          exists(
            tx
              .select({ id: platformInvoiceLines.id })
              .from(platformInvoiceLines)
              .where(
                and(
                  eq(platformInvoiceLines.invoiceId, platformInvoices.id),
                  eq(platformInvoiceLines.kind, "setup")
                )
              )
          )
        )
      )
      .orderBy(desc(platformInvoices.createdAt), desc(platformInvoices.number));
  },

  /** The shop's monthly drafts, locked: none of them is issued until the transaction ends. */
  async lockMonthlyDrafts(tx: Db, shopId: string): Promise<string[]> {
    const rows = await tx
      .select({ id: platformInvoices.id })
      .from(platformInvoices)
      .where(
        and(
          eq(platformInvoices.shopId, shopId),
          eq(platformInvoices.kind, "monthly"),
          eq(platformInvoices.status, "draft")
        )
      )
      .orderBy(platformInvoices.id)
      .for("update");
    return rows.map((r) => r.id);
  },

  /** Takes the job's setup lines off these drafts and corrects their totals. */
  async dropSetupLines(tx: Db, invoiceIds: string[]): Promise<void> {
    if (invoiceIds.length === 0) return;
    const dropped = await tx
      .delete(platformInvoiceLines)
      .where(
        and(
          inArray(platformInvoiceLines.invoiceId, invoiceIds),
          eq(platformInvoiceLines.kind, "setup"),
          eq(platformInvoiceLines.createdBy, "system")
        )
      )
      .returning({ invoiceId: platformInvoiceLines.invoiceId });
    for (const id of new Set(dropped.map((l) => l.invoiceId))) {
      await billingRepository.updateInvoice(tx, id, {
        total: await billingRepository.totalOf(tx, id),
      });
    }
  },

  /** `OMZ/YYMM/NNNN`, sequential per period; the lock makes concurrent drafts take turns. */
  async nextNumber(tx: Db, period: string): Promise<string> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`invoice-number:${period}`}))`);
    const [row] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(platformInvoices)
      .where(eq(platformInvoices.period, period));
    const seq = String((row?.n ?? 0) + 1).padStart(4, "0");
    return `OMZ/${period.slice(2, 4)}${period.slice(5, 7)}/${seq}`;
  },

  /** Invoices with their shop's name, newest period first. */
  async list(
    tx: Db,
    p: {
      shopId?: string;
      statuses?: readonly InvoiceStatus[];
      period?: string;
      kind?: InvoiceKind;
      offset: number;
      limit: number;
    }
  ): Promise<{ rows: { invoice: PlatformInvoiceRow; shopName: string }[]; total: number }> {
    const filters: SQL[] = [];
    if (p.shopId) filters.push(eq(platformInvoices.shopId, p.shopId));
    if (p.statuses) filters.push(inArray(platformInvoices.status, [...p.statuses]));
    if (p.period) filters.push(eq(platformInvoices.period, p.period));
    if (p.kind) filters.push(eq(platformInvoices.kind, p.kind));
    const where = filters.length ? and(...filters) : undefined;
    const [rows, totals] = await Promise.all([
      tx
        .select({ invoice: platformInvoices, shopName: shops.name })
        .from(platformInvoices)
        .innerJoin(shops, eq(shops.id, platformInvoices.shopId))
        .where(where)
        .orderBy(desc(platformInvoices.period), platformInvoices.number)
        .limit(p.limit)
        .offset(p.offset),
      tx.select({ total: count() }).from(platformInvoices).where(where),
    ]);
    return { rows, total: totals[0]?.total ?? 0 };
  },

  async shopBilling(
    tx: Db,
    shopId: string
  ): Promise<{ name: string; billingEmail: string | null; timezone: ShopTimezone }> {
    const [row] = await tx
      .select({ name: shops.name, billingEmail: shops.billingEmail, timezone: shops.timezone })
      .from(shops)
      .where(eq(shops.id, shopId));
    return row ?? { name: "", billingEmail: null };
  },

  async shopName(tx: Db, shopId: string): Promise<string> {
    const [row] = await tx.select({ name: shops.name }).from(shops).where(eq(shops.id, shopId));
    return row?.name ?? "";
  },

  /** Sum of `amount × quantity` over all of the invoice's lines. */
  async totalOf(tx: Db, invoiceId: string): Promise<number> {
    const [row] = await tx
      .select({
        total: sql<number>`coalesce(sum(${platformInvoiceLines.amount} * ${platformInvoiceLines.quantity}), 0)::bigint`,
      })
      .from(platformInvoiceLines)
      .where(eq(platformInvoiceLines.invoiceId, invoiceId));
    return Number(row?.total ?? 0);
  },
};
