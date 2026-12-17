import { BUILTIN_THEMES, type StorefrontConfig, type ThemeManifest } from "@mono/commerce";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { shops } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { storefrontRepository } from "../storefront/repository.js";
import { defaultFor, readable } from "../storefront/service.js";
import { themeFor } from "../storefront/themes.js";
import { brandColors } from "./colors.js";

type Heading = { family: string; fallback: string; weight: number; tracking: number };

/** How a mail looks: the shop's theme, reduced to what mail clients can show. */
export type MailLook = {
  name: string;
  /** Under the name in the footer: the shop's tagline, else its "about" text. */
  line2: string | null;
  /** An https address, `omza` for the platform's own, or null: the name is shown. */
  logo: string | null;
  mode: "light" | "dark";
  page: string;
  text: string;
  muted: string;
  line: string;
  button: string;
  onButton: string;
  footer: string;
  onFooter: string;
  /** Pixels. */
  radius: number;
  buttonRadius: number;
  heading: Heading;
  body: Heading;
  /** "Dibuat dengan Omza": on shops' mails, not on Omza's own. */
  credit: boolean;
};

/** The storefront's corner steps (`features/theme/theme-style.tsx`) in pixels. */
const RADIUS = {
  none: [0, 0],
  sm: [6, 6],
  md: [12, 10],
  lg: [18, 14],
  xl: [20, 999],
} as const;

const SANS = "Roboto,Helvetica,Arial,sans-serif";
const FONTS = {
  jakarta: { family: "Plus Jakarta Sans", fallback: SANS, weight: 800, tracking: -0.035 },
  nunito: { family: "Nunito", fallback: SANS, weight: 900, tracking: -0.025 },
  playfair: {
    family: "Playfair Display",
    fallback: "Georgia,'Times New Roman',serif",
    weight: 400,
    tracking: -0.02,
  },
  inter: { family: "Inter", fallback: SANS, weight: 500, tracking: -0.04 },
} as const;

export function lookOf(p: {
  shop: { name: string; isDemo: boolean };
  config: StorefrontConfig;
  theme: ThemeManifest;
  mediaBaseUrl?: string;
}): MailLook {
  const { brand, footer, theme } = p.config;
  const { tokens } = p.theme;
  // "system" follows the visitor's device on the web; a mail cannot, so it is light.
  const mode = theme.mode === "dark" ? "dark" : "light";
  const palette = tokens[mode];
  const [radius, buttonRadius] = RADIUS[tokens.radius];
  const base = p.mediaBaseUrl?.replace(/\/+$/, "");
  const ownLogo = base && brand.logo_key ? `${base}/${brand.logo_key}` : null;
  return {
    name: p.shop.name,
    line2: brand.tagline || footer.about || null,
    logo: ownLogo ?? (p.shop.isDemo ? "omza" : null),
    mode,
    page: palette.background,
    text: palette.text,
    muted: palette.muted,
    line: palette.line,
    ...brandColors(theme.brand_color, palette.background, mode === "dark"),
    radius,
    buttonRadius,
    heading: FONTS[tokens.font_heading],
    body: FONTS[tokens.font_body],
    credit: true,
  };
}

const omza = defaultFor("Omza");
/** Omza's own mails, and login codes asked for outside any shop. */
export const OMZA_LOOK: MailLook = {
  ...lookOf({
    shop: { name: "Omza", isDemo: true },
    config: {
      ...omza,
      theme: { preset: "hangat", brand_color: BUILTIN_THEMES.hangat.brand_color, mode: "light" },
    },
    theme: BUILTIN_THEMES.hangat,
  }),
  credit: false,
};

/** The look of a shop's live store. */
export function loadLook(db: Db, shopId: string | null, mediaBaseUrl?: string): Promise<MailLook> {
  if (!shopId) return Promise.resolve(OMZA_LOOK);
  // system: a background job for the one shop named here.
  return withSystem(db, async (tx) => {
    const [shop] = await tx
      .select({ name: shops.name, isDemo: shops.isDemo })
      .from(shops)
      .where(eq(shops.id, shopId));
    if (!shop) return OMZA_LOOK;
    const row = await storefrontRepository.find(tx, shopId);
    const config = readable(row?.published) ?? defaultFor(shop.name);
    return lookOf({ shop, config, theme: await themeFor(tx, config.theme.preset), mediaBaseUrl });
  });
}
