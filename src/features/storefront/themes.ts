import {
  BUILTIN_THEMES,
  STOREFRONT_PRESETS,
  type StorefrontPreset,
  type ThemeManifest,
} from "@mono/commerce";
import type { Db } from "../../db/client.js";
import type { PlanLimits } from "../../db/schema/index.js";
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

/** Every theme this shop may see; one outside its plan is locked, anything else is left out. */
export async function themesOf(
  _tx: Db,
  _shopId: string,
  limits: PlanLimits | null
): Promise<ThemeOption[]> {
  const allowed = allowedPresets(limits);
  return STOREFRONT_PRESETS.map((id) => option(BUILTIN_THEMES[id], !allowed.includes(id), false));
}

/** The manifest behind a config's theme id; an id that no longer exists renders as Segar. */
export async function themeFor(_tx: Db, id: string): Promise<ThemeManifest> {
  return Object.hasOwn(BUILTIN_THEMES, id)
    ? BUILTIN_THEMES[id as StorefrontPreset]
    : BUILTIN_THEMES.segar;
}
