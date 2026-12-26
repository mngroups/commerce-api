import { index, jsonb, pgTable, text, uuid, varchar } from "drizzle-orm/pg-core";
import { createdAt } from "./columns.js";
import { PLAN_CODES, plans } from "./plans.js";

/** Who changed what on a plan. Platform table like `plans`; rows are only ever added. */
export const planChanges = pgTable(
  "plan_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    planCode: varchar("plan_code", { length: 20, enum: PLAN_CODES })
      .notNull()
      .references(() => plans.code),
    /** The operator's name, as `shop_subscriptions.created_by`. */
    actor: text("actor").notNull(),
    /** Only the changed fields, `limits` only its changed keys: the old values. */
    before: jsonb("before").$type<Record<string, unknown>>().notNull(),
    /** The same fields' new values. */
    after: jsonb("after").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("plan_changes_plan_created_idx").on(t.planCode, t.createdAt.desc())]
);

export type PlanChangeRow = typeof planChanges.$inferSelect;
