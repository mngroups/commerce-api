import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  ne,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  CURRENT_SUBSCRIPTION_STATUSES,
  outbox,
  type PlanChangeRow,
  type PlanCode,
  type PlanRow,
  planChanges,
  plans,
  products,
  type ShopRow,
  type ShopSubscriptionRow,
  shopSubscriptions,
  shops,
} from "../../db/schema/index.js";
import type { OutboxTopic } from "../../jobs/outbox.js";
import type { ShopTimezone } from "../../lib/local-time.js";

/** The storefront's cache tags that follow the plan. */
export const PLAN_REFRESH_TAGS = ["config", "products"];

/** Queries only. `plans` is a platform table; `shop_subscriptions` is RLS-scoped. */
export const plansRepository = {
  async current(
    tx: Db,
    shopId: string
  ): Promise<{ sub: ShopSubscriptionRow; plan: PlanRow } | null> {
    const [row] = await tx
      .select({ sub: shopSubscriptions, plan: plans })
      .from(shopSubscriptions)
      .innerJoin(plans, eq(plans.code, shopSubscriptions.planCode))
      .where(
        and(
          eq(shopSubscriptions.shopId, shopId),
          inArray(shopSubscriptions.status, [...CURRENT_SUBSCRIPTION_STATUSES])
        )
      )
      .orderBy(desc(shopSubscriptions.createdAt))
      .limit(1);
    return row ?? null;
  },

  /** The shop's last subscription, cancelled ones included. */
  async newest(tx: Db, shopId: string): Promise<ShopSubscriptionRow | null> {
    const [row] = await tx
      .select()
      .from(shopSubscriptions)
      .where(eq(shopSubscriptions.shopId, shopId))
      .orderBy(desc(shopSubscriptions.createdAt))
      .limit(1);
    return row ?? null;
  },

  async byCode(tx: Db, code: PlanCode): Promise<PlanRow | null> {
    const [row] = await tx.select().from(plans).where(eq(plans.code, code));
    return row ?? null;
  },

  listPlans(tx: Db): Promise<PlanRow[]> {
    // By code too: the cheapest active plan is the fallback, so a tie must not be random.
    return tx.select().from(plans).orderBy(asc(plans.monthlyPrice), asc(plans.code));
  },

  /**
   * Every plan, locked until the transaction ends. Always in code order, so two edits of
   * different plans wait for each other instead of deadlocking or breaking a rule that spans
   * rows (one plan stays on sale, one is recommended).
   */
  lockPlans(tx: Db): Promise<PlanRow[]> {
    return tx.select().from(plans).orderBy(asc(plans.code)).for("update");
  },

  async updatePlan(tx: Db, code: PlanCode, values: Partial<PlanRow>): Promise<void> {
    await tx.update(plans).set(values).where(eq(plans.code, code));
  },

  /** How many shops have a current subscription on each plan. */
  async shopCounts(tx: Db): Promise<Map<PlanCode, number>> {
    const rows = await tx
      .select({ code: shopSubscriptions.planCode, n: count() })
      .from(shopSubscriptions)
      .where(inArray(shopSubscriptions.status, [...CURRENT_SUBSCRIPTION_STATUSES]))
      .groupBy(shopSubscriptions.planCode);
    return new Map(rows.map((r) => [r.code, r.n]));
  },

  async insertChange(tx: Db, values: typeof planChanges.$inferInsert): Promise<void> {
    await tx.insert(planChanges).values(values);
  },

  listChanges(tx: Db, code: PlanCode): Promise<PlanChangeRow[]> {
    return tx
      .select()
      .from(planChanges)
      .where(eq(planChanges.planCode, code))
      .orderBy(desc(planChanges.createdAt), desc(planChanges.id));
  },

  /**
   * One event per shop and topic, in one statement each: for the shops whose current
   * subscription is on a plan in `planCodes`, and, when `unsubscribed`, the shops without one.
   */
  async queuePlanEvents(
    tx: Db,
    p: { planCodes: PlanCode[]; unsubscribed: boolean; staffLimit: boolean }
  ): Promise<void> {
    const current = (extra?: SQL) =>
      exists(
        tx
          .select({ one: sql`1` })
          .from(shopSubscriptions)
          .where(
            and(
              eq(shopSubscriptions.shopId, shops.id),
              inArray(shopSubscriptions.status, [...CURRENT_SUBSCRIPTION_STATUSES]),
              extra
            )
          )
      );
    const reached = or(
      p.planCodes.length ? current(inArray(shopSubscriptions.planCode, p.planCodes)) : sql`false`,
      p.unsubscribed ? not(current()) : sql`false`
    );
    const queue = (topic: OutboxTopic, payload: SQL) =>
      tx.execute(sql`insert into ${outbox} (shop_id, topic, payload)
        select ${shops.id}, ${topic}::text, ${payload} from ${shops} where ${reached}`);
    if (p.staffLimit) {
      await queue("staff_limit.changed", sql`jsonb_build_object('org_id', ${shops.orgId})`);
    }
    await queue("storefront.changed", sql`${JSON.stringify({ tags: PLAN_REFRESH_TAGS })}::jsonb`);
  },

  /**
   * Serialises subscription writes for one shop (two operators, a double click). Taken
   * before reading the current row, so the second writer sees the first one's result.
   */
  async lockShop(tx: Db, shopId: string): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`subscription:${shopId}`}))`);
  },

  /**
   * `lockShop`, then the shop's own row: it cannot be closed, deleted or made a sandbox until
   * the transaction ends. Not `for update`: that would block, and could deadlock with, inserts
   * that reference the shop.
   */
  async lockShopRow(tx: Db, shopId: string): Promise<ShopRow | null> {
    await plansRepository.lockShop(tx, shopId);
    const [row] = await tx.select().from(shops).where(eq(shops.id, shopId)).for("no key update");
    return row ?? null;
  },

  async insertSubscription(
    tx: Db,
    values: typeof shopSubscriptions.$inferInsert
  ): Promise<ShopSubscriptionRow> {
    const [row] = await tx.insert(shopSubscriptions).values(values).returning();
    return row as ShopSubscriptionRow;
  },

  async updateSubscription(
    tx: Db,
    id: string,
    values: Partial<ShopSubscriptionRow>
  ): Promise<ShopSubscriptionRow> {
    const [row] = await tx
      .update(shopSubscriptions)
      .set(values)
      .where(eq(shopSubscriptions.id, id))
      .returning();
    return row as ShopSubscriptionRow;
  },

  async orgOfShop(tx: Db, shopId: string): Promise<string | null> {
    const [row] = await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.id, shopId));
    return row?.orgId ?? null;
  },

  /** The shops of an org, in a stable order. */
  async shopIdsOfOrg(tx: Db, orgId: string): Promise<string[]> {
    const rows = await tx.select({ id: shops.id }).from(shops).where(eq(shops.orgId, orgId));
    return rows.map((r) => r.id).sort();
  },

  async shopTimezone(tx: Db, shopId: string): Promise<ShopTimezone | null> {
    const [row] = await tx.select({ tz: shops.timezone }).from(shops).where(eq(shops.id, shopId));
    return row?.tz ?? null;
  },

  /**
   * One `staff_limit.changed` event for every org that has none waiting and none newer than
   * `since` (a waiting or recent event of any of its shops counts). The event is filed under one
   * of the org's shops and names the org.
   */
  async queueStaleStaffLimits(tx: Db, since: Date): Promise<number> {
    const topic = "staff_limit.changed" satisfies OutboxTopic;
    const all = await tx.select({ id: shops.id, orgId: shops.orgId }).from(shops).orderBy(shops.id);
    const busy = await tx
      .selectDistinct({ orgId: shops.orgId })
      .from(outbox)
      .innerJoin(shops, eq(shops.id, outbox.shopId))
      .where(and(eq(outbox.topic, topic), or(isNull(outbox.doneAt), gt(outbox.createdAt, since))));
    const skip = new Set(busy.map((b) => b.orgId));
    const firstShop = new Map<string, string>();
    for (const shop of all) {
      if (!skip.has(shop.orgId) && !firstShop.has(shop.orgId)) firstShop.set(shop.orgId, shop.id);
    }
    if (firstShop.size === 0) return 0;
    await tx
      .insert(outbox)
      .values(
        [...firstShop].map(([orgId, shopId]) => ({ shopId, topic, payload: { org_id: orgId } }))
      );
    return firstShop.size;
  },

  /** Products toward `max_products`: archived ones do not count, so archiving frees room. */
  async countProducts(tx: Db, shopId: string): Promise<number> {
    const [row] = await tx
      .select({ n: count() })
      .from(products)
      .where(and(eq(products.shopId, shopId), ne(products.status, "archived")));
    return row?.n ?? 0;
  },
};
