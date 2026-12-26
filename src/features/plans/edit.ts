import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { PlanCode, PlanLimits, PlanRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { plansRepository as repo } from "./repository.js";
import {
  type PlanChangeList,
  type PlanPatchBody,
  type PlanValues,
  type PlanView,
  planLimitsSchema,
} from "./schema.js";

export const MESSAGES_PLAN_EDIT = {
  noPlan: "Paket tidak ditemukan",
  stale: "Paket ini baru diubah orang lain. Muat ulang dulu.",
  lastOnSale: "Minimal satu paket harus tetap dijual",
  recommendOffSale: "Paket yang tidak dijual tidak bisa direkomendasikan",
} as const;

/** The patch's names for the plan's columns, `limits` aside. */
const COLUMNS = {
  monthly_price: "monthlyPrice",
  annual_price: "annualPrice",
  setup_price: "setupPrice",
  price_from: "priceFrom",
  setup_from: "setupFrom",
  recommended: "recommended",
  active: "active",
  mall_fee_bps: "mallFeeBps",
} as const;
type Field = keyof typeof COLUMNS;

const toPlanView = (p: PlanRow, shopCount: number): PlanView => ({
  code: p.code,
  name: p.name,
  monthly_price: p.monthlyPrice,
  annual_price: p.annualPrice,
  setup_price: p.setupPrice,
  price_from: p.priceFrom,
  setup_from: p.setupFrom,
  recommended: p.recommended,
  mall_fee_bps: p.mallFeeBps,
  // Fills the switches a stored row does not have: the response schema wants each one.
  limits: planLimitsSchema.parse(p.limits),
  active: p.active,
  shop_count: shopCount,
  updated_at: p.updatedAt.toISOString(),
});

async function planViews(tx: Db): Promise<PlanView[]> {
  const [rows, counts] = [await repo.listPlans(tx), await repo.shopCounts(tx)];
  return rows.map((p) => toPlanView(p, counts.get(p.code) ?? 0));
}

async function planView(tx: Db, code: PlanCode): Promise<PlanView> {
  const view = (await planViews(tx)).find((p) => p.code === code);
  if (!view) throw new AppError(404, MESSAGES_PLAN_EDIT.noPlan);
  return view;
}

/** What `body` would really change on `plan`: the old values, the new ones and the columns. */
function diffOf(plan: PlanRow, body: Omit<PlanPatchBody, "expected_updated_at">) {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const columns: Record<string, unknown> = {};
  for (const [field, column] of Object.entries(COLUMNS) as [Field, keyof PlanRow][]) {
    const value = body[field];
    if (value === undefined || value === plan[column]) continue;
    before[field] = plan[column];
    after[field] = value;
    columns[column] = value;
  }
  const oldLimits: Record<string, unknown> = {};
  const newLimits: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body.limits ?? {})) {
    // A missing switch reads as off, so turning it "off" is no change.
    const old = plan.limits[key as keyof PlanLimits] ?? (typeof value === "boolean" ? false : null);
    if (value === undefined || value === old) continue;
    oldLimits[key] = old;
    newLimits[key] = value;
  }
  if (Object.keys(newLimits).length) {
    before.limits = oldLimits;
    after.limits = newLimits;
    // Merged: keys not sent, `marketplace_channels` included, stay.
    columns.limits = { ...plan.limits, ...newLimits };
  }
  return { before, after, columns: columns as Partial<PlanRow> };
}

/** The plan a shop without a subscription is held to, from rows in any order. */
const fallbackOf = (all: PlanRow[]) =>
  [...all]
    .sort((a, b) => a.monthlyPrice - b.monthlyPrice || (a.code < b.code ? -1 : 1))
    .find((p) => p.active);

/**
 * Saves an operator's edit of one plan, its history and the events it causes, in the caller's
 * transaction. Current shops keep their agreed prices; limits reach them now.
 */
export async function editPlan(
  tx: Db,
  p: { code: PlanCode; body: PlanPatchBody; actor: string; syncStaff: boolean }
): Promise<PlanView> {
  const { expected_updated_at: expected, ...body } = p.body;
  const all = await repo.lockPlans(tx);
  const plan = all.find((row) => row.code === p.code);
  if (!plan) throw new AppError(404, MESSAGES_PLAN_EDIT.noPlan);
  if (new Date(expected).getTime() !== plan.updatedAt.getTime()) {
    throw new AppError(409, MESSAGES_PLAN_EDIT.stale);
  }
  const active = body.active ?? plan.active;
  if (body.recommended && !active) {
    throw new AppError(422, MESSAGES_PLAN_EDIT.recommendOffSale);
  }
  if (!active && !all.some((row) => row.active && row.code !== p.code)) {
    throw new AppError(422, MESSAGES_PLAN_EDIT.lastOnSale);
  }
  // A plan taken off sale loses the badge.
  const { before, after, columns } = diffOf(plan, active ? body : { ...body, recommended: false });
  if (Object.keys(columns).length === 0) return planView(tx, p.code);

  // Taken under the lock, so history and `updated_at` follow the order of the saves.
  const now = new Date();
  const save = async (row: PlanRow, values: Partial<PlanRow>, old: PlanValues, set: PlanValues) => {
    // Always later than before, so an editor who loaded the old row is refused.
    const updatedAt = new Date(Math.max(now.getTime(), row.updatedAt.getTime() + 1));
    await repo.updatePlan(tx, row.code, { ...values, updatedAt });
    await repo.insertChange(tx, {
      planCode: row.code,
      actor: p.actor,
      before: old,
      after: set,
      createdAt: now,
    });
  };
  // The other badge goes first: only one row may hold it.
  if (columns.recommended) {
    for (const other of all.filter((row) => row.recommended && row.code !== p.code)) {
      await save(other, { recommended: false }, { recommended: true }, { recommended: false });
    }
  }
  await save(plan, columns, before, after);

  const was = fallbackOf(all);
  const is = fallbackOf(all.map((row) => (row.code === p.code ? { ...row, ...columns } : row)));
  const limitsChanged = columns.limits !== undefined;
  const fallbackChanged = was?.code !== is?.code || (limitsChanged && is?.code === p.code);
  if (limitsChanged || fallbackChanged) {
    await repo.queuePlanEvents(tx, {
      planCodes: limitsChanged ? [p.code] : [],
      unsubscribed: fallbackChanged,
      staffLimit: p.syncStaff,
    });
  }
  return planView(tx, p.code);
}

/** MN operators: the plans, their history and their editing. */
export function createPlanEditService(db: Db, opts: { syncStaff: boolean }) {
  return {
    async listPlans(): Promise<{ items: PlanView[] }> {
      // system: plans is a platform table; the shop counts cover every shop.
      return { items: await withSystem(db, planViews) };
    },

    getPlan(code: PlanCode): Promise<PlanView> {
      // system: plans is a platform table; the shop count covers every shop.
      return withSystem(db, (tx) => planView(tx, code));
    },

    async planChanges(code: PlanCode): Promise<PlanChangeList> {
      // system: plans and their history are platform tables, read by operators.
      const rows = await withSystem(db, async (tx) => {
        if (!(await repo.byCode(tx, code))) throw new AppError(404, MESSAGES_PLAN_EDIT.noPlan);
        return repo.listChanges(tx, code);
      });
      return {
        items: rows.map((r) => ({
          id: r.id,
          actor: r.actor,
          before: r.before,
          after: r.after,
          created_at: r.createdAt.toISOString(),
        })),
      };
    },

    updatePlan(code: PlanCode, body: PlanPatchBody, actor: string): Promise<PlanView> {
      // system: an edit reaches every shop on the plan; events name each shop.
      return withSystem(db, (tx) => editPlan(tx, { code, body, actor, syncStaff: opts.syncStaff }));
    },
  };
}
