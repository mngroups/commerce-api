import { and, eq, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { outbox } from "../db/schema/index.js";

export type OutboxTopic =
  | "product.changed"
  | "stock.changed"
  | "order.status_changed"
  | "notification.send"
  | "storefront.changed"
  | "category.changed"
  | "staff_limit.changed"
  | "server_event.send"
  | "order.refund"
  | "operator.alert"
  | "shop.consent_changed"
  // Payload `{ host }`: the new shop's address, to register on Vercel.
  | "shop.domain_needed"
  // Payload `{ shopId }`.
  | "meta_ads.sync";

export type OutboxPayload = Record<string, unknown>;

export type OutboxContext = {
  shopId: string | null;
  /** The drain's transaction. Reads through it need no second connection; nest them in a savepoint. */
  tx?: Db;
  /**
   * Queues work that must not run inside the drain's transaction (a slow call to a third party).
   * It runs once the drain has committed; a failure there is logged, not retried by the outbox.
   */
  after?: (run: () => Promise<void>) => void;
};

export type OutboxHandlers = Partial<
  Record<OutboxTopic, (payload: OutboxPayload, ctx: OutboxContext) => Promise<void>>
>;

/** After this many failures an event is closed with its last error (dead letter). */
export const MAX_ATTEMPTS = 10;

/** Writes an event in the caller's transaction, so it exists only if the change commits. */
export async function enqueue(
  tx: Db,
  e: { shopId: string | null; topic: OutboxTopic; payload: OutboxPayload }
): Promise<void> {
  await tx.insert(outbox).values(e);
}

/**
 * Delivers due events at least once. Rows are claimed with `FOR UPDATE SKIP LOCKED`, so
 * concurrent drains (worker + cron) never hand one row to two handlers.
 */
export async function drainOutbox(
  db: Db,
  handlers: OutboxHandlers,
  limit = 50,
  log?: { warn(obj: object, msg: string): void }
): Promise<{ done: number; failed: number }> {
  const later: Array<() => Promise<void>> = [];
  const result = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(outbox)
      .where(and(isNull(outbox.doneAt), lte(outbox.availableAt, sql`now()`)))
      .orderBy(outbox.id)
      .limit(limit)
      .for("update", { skipLocked: true });
    let done = 0;
    let failed = 0;
    for (const row of rows) {
      // Queued work counts only once this row is done: a handler that fails is retried whole.
      const queued: Array<() => Promise<void>> = [];
      const handler = handlers[row.topic as OutboxTopic];
      try {
        await handler?.(row.payload, {
          shopId: row.shopId,
          tx: tx as unknown as Db,
          after: (run) => void queued.push(run),
        });
        await tx.update(outbox).set({ doneAt: sql`now()` }).where(eq(outbox.id, row.id));
        later.push(...queued);
        done += 1;
      } catch (err) {
        const attempts = row.attempts + 1;
        const backoff = Math.min(2 ** attempts, 3600);
        await tx
          .update(outbox)
          .set({
            attempts,
            lastError: err instanceof Error ? err.message : String(err),
            availableAt: sql`now() + make_interval(secs => ${backoff})`,
            doneAt: attempts >= MAX_ATTEMPTS ? sql`now()` : null,
          })
          .where(eq(outbox.id, row.id));
        failed += 1;
      }
    }
    return { done, failed };
  });
  // Locks are released: slow third-party calls queued by handlers run now.
  for (const run of later) {
    await run().catch((err: unknown) => log?.warn({ err }, "outbox after-commit work failed"));
  }
  return result;
}
