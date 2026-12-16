import {
  BUILTIN_THEMES,
  STOREFRONT_PRESETS,
  type StorefrontPreset,
  type ThemeManifest,
  themeManifestSchema,
} from "@mono/commerce";
import type { Db } from "../../db/client.js";
import type { PlanLimits } from "../../db/schema/index.js";
import { storefrontRepository as repo } from "./repository.js";
import type { ThemeOption } from "./schema.js";

/** `null` limits (no subscription) or `themes: null` unlock every preset; else the first N. */
export function allowedPresets(limits: PlanLimits | null): readonly StorefrontPreset[] {
  if (!limits || limits.themes === null) return STOREFRONT_PRESETS;
  return STOREFRONT_PRESETS.slice(0, limits.themes);
}

const option = (m: ThemeManifest, locked: boolean, custom: boolean): ThemeOption => ({
  id: m.id,
  name: m.name,
  description: m.description,
  brand_color: m.brand_color,
  palette: m.tokens.light,
  locked,
  custom,
});

/** A stored manifest that still fits the schema; a newer schema may have outgrown an old row. */
export function usable(raw: unknown): ThemeManifest | null {
  const parsed = themeManifestSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Every theme this shop may see: the built-ins, locked beyond its plan, then the custom ones
 * granted to it, which no plan locks. Anything else is left out.
 */
export async function themesOf(
  tx: Db,
  shopId: string,
  limits: PlanLimits | null
): Promise<ThemeOption[]> {
  const allowed = allowedPresets(limits);
  const custom = (await repo.grantedManifests(tx, shopId)).map(usable);
  return [
    ...STOREFRONT_PRESETS.map((id) => option(BUILTIN_THEMES[id], !allowed.includes(id), false)),
    ...custom.filter((m) => m !== null).map((m) => option(m, false, true)),
  ];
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
