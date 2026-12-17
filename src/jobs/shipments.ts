import { and, asc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { shipments as t } from "../db/schema/index.js";
import { withShop, withSystem } from "../db/with-shop.js";
import { shipmentsRepository } from "../features/shipments/repository.js";
import { UNFINISHED_SHIPMENTS } from "../features/shipping/accounts.js";

const BATCH = 20;
const UNANSWERED_MS = 2 * 60_000;
const QUIET_MS = 6 * 60 * 60_000;
/** Cron services give a call about 30 s; the rest of the batch waits for the next run. */
const BUDGET_MS = 20_000;

/**
 * Webhooks get lost (a shop may not have turned on Biteship's retries), so parcels that have
 * been quiet too long are asked about, the longest-quiet first. Answers how many went well.
 */
export async function recoverShipments(
  db: Db,
  sync: (shipmentId: string, shopId: string) => Promise<void>,
  now: Date,
  log?: { warn(obj: object, msg: string): void }
): Promise<number> {
  const before = (ms: number) => new Date(now.getTime() - ms);
  const lastHeard = sql`coalesce(${t.syncedAt}, ${t.updatedAt})`;
  // system: finds due parcels across shops; each is then handled inside its own shop.
  const due = await withSystem(db, (tx) =>
    tx
      .select({ id: t.id, shopId: t.operatorShopId })
      .from(t)
      .where(
        and(
          eq(t.providerKind, "aggregator"),
          or(
            // With a `failure`, it was refused as a duplicate: never sent again.
            and(eq(t.status, "booking"), isNull(t.failure), lt(t.updatedAt, before(UNANSWERED_MS))),
            and(
              ne(t.status, "booking"),
              inArray(t.status, UNFINISHED_SHIPMENTS),
              lt(lastHeard, sql`${before(QUIET_MS).toISOString()}::timestamptz`)
            )
          )
        )
      )
      .orderBy(asc(lastHeard))
      .limit(BATCH)
  );
  const startedAt = Date.now();
  let done = 0;
  for (const { id, shopId } of due) {
    if (Date.now() - startedAt > BUDGET_MS) break;
    try {
      await sync(id, shopId);
      done++;
    } catch (err) {
      log?.warn({ err, shipmentId: id }, "courier status not recovered");
      // To the back of the queue, so one broken parcel never starves the others.
      await withShop(db, shopId, (tx) => shipmentsRepository.update(tx, id, { syncedAt: now }));
    }
  }
  return done;
}
