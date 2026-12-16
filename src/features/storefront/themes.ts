import {
  BUILTIN_THEMES,
  STOREFRONT_PRESETS,
  type StorefrontPreset,
  type ThemeManifest,
  themeManifestSchema,
} from "@mono/commerce";
import type { Db } from "../../db/client.js";
import type { PlanLimits } from "../../db/schema/index.js";
import { upgradeName } from "../plans/service.js";
import { storefrontRepository as repo } from "./repository.js";
import type { ThemeOption } from "./schema.js";

/** `null` limits (a single shop) or `themes: null` unlock every preset; else the first N. */
export function allowedPresets(limits: PlanLimits | null): readonly StorefrontPreset[] {
  if (!limits || limits.themes === null) return STOREFRONT_PRESETS;
  return STOREFRONT_PRESETS.slice(0, limits.themes);
}

/** The theme ids a shop uses now; they stay usable when the plan no longer has them. */
export type ThemesInUse = { published: string | null; draft: string | null };

type PlanState = Pick<ThemeOption, "locked" | "outside_plan" | "unlocked_by">;
const IN_PLAN: PlanState = { locked: false, outside_plan: false, unlocked_by: null };

const option = (m: ThemeManifest, state: PlanState, custom: boolean): ThemeOption => ({
  id: m.id,
  name: m.name,
  description: m.description,
  brand_color: m.brand_color,
  palette: m.tokens.light,
  ...state,
  custom,
});

/** A stored manifest that still fits the schema; a newer schema may have outgrown an old row. */
export function usable(raw: unknown): ThemeManifest | null {
  const parsed = themeManifestSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Every theme this shop may see: the built-ins, locked beyond its plan unless in use, then the
 * custom ones granted to it, which no plan locks. Anything else is left out.
 */
export async function themesOf(
  tx: Db,
  shopId: string,
  limits: PlanLimits | null,
  inUse: ThemesInUse
): Promise<ThemeOption[]> {
  const allowed = allowedPresets(limits);
  const builtins: ThemeOption[] = [];
  for (const [i, id] of STOREFRONT_PRESETS.entries()) {
    const state = allowed.includes(id)
      ? IN_PLAN
      : {
          locked: id !== inUse.published && id !== inUse.draft,
          outside_plan: true,
          unlocked_by: (await upgradeName(tx, (l) => l.themes === null || l.themes > i)) ?? null,
        };
    builtins.push(option(BUILTIN_THEMES[id], state, false));
  }
  const custom = (await repo.grantedManifests(tx, shopId)).map(usable);
  return [...builtins, ...custom.filter((m) => m !== null).map((m) => option(m, IN_PLAN, true))];
}

export const isBuiltin = (id: string): id is StorefrontPreset => Object.hasOwn(BUILTIN_THEMES, id);

/**
 * The manifest behind a config's theme id. It never asks whether the shop still has the grant,
 * so taking one away cannot change a live store; a missing or broken theme renders as Segar.
 */
export async function themeFor(tx: Db, id: string): Promise<ThemeManifest> {
  if (isBuiltin(id)) return BUILTIN_THEMES[id];
  return usable(await repo.newestManifest(tx, id)) ?? BUILTIN_THEMES.segar;
}
