import { AppError } from "@mono/server-kit";
import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

/**
 * Runs `fn` in a transaction as the `commerce_app` role with `app.shop_id` set, so Postgres
 * row-level security hides and rejects every other shop's rows even if a query forgets its
 * `shop_id` filter. Both settings are transaction-local.
 */
export function withShop<T>(db: Db, shopId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
  return retryable(
    db.transaction(async (tx) => {
      await tx.execute(sql`set local role commerce_app`);
      await tx.execute(sql`select set_config('app.shop_id', ${shopId}, true)`);
      return fn(tx as unknown as Db);
    })
  );
}

/**
 * A transaction without the RLS role: for work that legitimately spans shops (checkout,
 * jobs, platform operators). Every call site carries a `// system:` comment saying why.
 */
export function withSystem<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  return retryable(db.transaction(async (tx) => fn(tx as unknown as Db)));
}

export const MESSAGE_BUSY = "Sedang sibuk, coba lagi sebentar";

/** Postgres gave up on the transaction (deadlock, serialization): the client should retry. */
function retryable<T>(run: Promise<T>): Promise<T> {
  return run.catch((err: unknown) => {
    const code = (err as { code?: unknown; cause?: { code?: unknown } })?.code;
    const cause = (err as { cause?: { code?: unknown } })?.cause?.code;
    if ([code, cause].some((c) => c === "40P01" || c === "40001")) {
      throw new AppError(503, MESSAGE_BUSY, { cause: err });
    }
    throw err;
  });
}
