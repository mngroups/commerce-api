import { contrastRatio } from "@mono/commerce";

// The storefront's brand maths (omza-storefront `features/theme/brand.ts`), so a mail's
// button and footer are the same colours as the shop's. Keep the two in step.

const WHITE = "#ffffff";
const BLACK = "#000000";
const NEAR_BLACK = "#111827";

const channels = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

/** `weight` of `a` mixed with the rest of `b`, per sRGB channel. */
export function mix(a: string, b: string, weight: number): string {
  const other = channels(b);
  const mixed = channels(a).map((c, i) => Math.round(c * weight + (other[i] ?? 0) * (1 - weight)));
  return `#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

/** `color`, moved toward black or white just far enough to reach `min` contrast on `page`. */
function readableOn(color: string, page: string, min: number): string {
  const toward = contrastRatio(WHITE, page) > contrastRatio(BLACK, page) ? WHITE : BLACK;
  for (let keep = 1; keep > 0; keep -= 0.05) {
    const c = mix(color, toward, keep);
    if (contrastRatio(c, page) >= min) return c;
  }
  return toward;
}

const inkOn = (color: string) =>
  contrastRatio(WHITE, color) >= contrastRatio(NEAR_BLACK, color) ? WHITE : NEAR_BLACK;

/** The button and the brand-coloured footer. A dark page lifts a brand that would vanish on it. */
export function brandColors(hex: string, page: string, dark: boolean) {
  const brand = hex.toLowerCase();
  const onBrand = contrastRatio(WHITE, brand) >= 3 ? WHITE : NEAR_BLACK;
  const lift = dark && contrastRatio(brand, page) < 3;
  const button = lift ? readableOn(brand, page, 10) : brand;
  return {
    button,
    onButton: lift ? inkOn(button) : onBrand,
    footer: readableOn(brand, onBrand, 4.5),
    onFooter: onBrand,
  };
}
