import { bigint, timestamp, uuid } from "drizzle-orm/pg-core";

/** The owning shop (= monexa-auth org id). RLS policies key on this column. */
export const shopId = () => uuid("shop_id").notNull();
/** Whole rupiah. */
export const money = (name: string) => bigint(name, { mode: "number" });
export const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
export const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

/** `check` SQL listing an enum's values, e.g. `in ('a', 'b')`. */
export const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");
