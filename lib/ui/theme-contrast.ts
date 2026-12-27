/**
 * Contrast-safe theme token derivation (GC-248).
 *
 * Some palette colors are fine as decoration but too faint when used as small text or controls.
 * These helpers nudge a preferred color toward a target (black/white or the theme's own text)
 * in 1% steps and return the first opaque color that reaches the requested WCAG ratio on every
 * listed background. Colors that already pass are returned unchanged, so palettes keep their look
 * wherever contrast is already fine. Deterministic: same input, same output.
 */

import {
  composite,
  contrastRatio,
  highestContrastCandidate,
  parseColor,
  toHex,
  withAlpha,
  type RGBA,
} from "@/lib/ui/contrast";

/** WCAG AA for small text (tab labels are 11px). */
export const TEXT_MIN_CONTRAST = 4.5;
/** WCAG 1.4.11 non-text contrast for UI controls (switch track / thumb). */
export const UI_MIN_CONTRAST = 3;

/** Opacity of the selected-tab pill (colors.primary drawn over the tab bar's surfaceElevated). */
export const TAB_ACTIVE_PILL_OPACITY = 0.2;

const WHITE: RGBA = [255, 255, 255, 1];

/** Opaque #RRGGBB of `color` drawn over `behind` (which is itself drawn over white). */
export function flattenColor(color: string, behind = "#FFFFFF"): string {
  const base = composite(parseColor(behind), WHITE);
  return toHex(composite(parseColor(color), base));
}

function mix(a: RGBA, b: RGBA, t: number): RGBA {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, 1];
}

function worstRatio(color: string, backgrounds: readonly string[]): number {
  return Math.min(...backgrounds.map((bg) => contrastRatio(color, bg)));
}

/**
 * Returns `preferred` if it reaches `minRatio` on every background; otherwise blends it toward
 * `toward` until it does. If no blend reaches the target, returns the blend with the best
 * worst-case ratio (callers' guards will flag that).
 */
export function ensureContrastOn(
  preferred: string,
  toward: string,
  backgrounds: readonly string[],
  minRatio: number = TEXT_MIN_CONTRAST,
): string {
  if (worstRatio(preferred, backgrounds) >= minRatio) return preferred;
  const start = composite(parseColor(preferred), WHITE);
  const end = composite(parseColor(toward), WHITE);
  let best = preferred;
  let bestScore = worstRatio(preferred, backgrounds);
  for (let i = 1; i <= 100; i++) {
    const hex = toHex(mix(start, end, i / 100));
    const score = worstRatio(hex, backgrounds);
    if (score >= minRatio) return hex;
    if (score > bestScore) {
      bestScore = score;
      best = hex;
    }
  }
  return best;
}

/** The visible color of the selected-tab pill: primary at TAB_ACTIVE_PILL_OPACITY over the tab bar. */
export function tabActivePillColor(primary: string, surfaceElevated: string, background: string): string {
  const bar = flattenColor(surfaceElevated, background);
  return flattenColor(withAlpha(primary, TAB_ACTIVE_PILL_OPACITY), bar);
}

export type ContrastAdjustable = {
  text: string;
  textMuted: string;
  background: string;
  backgroundSecondary: string;
  surface: string;
  surfaceElevated: string;
  surfaceBorder: string;
  tint: string;
  link: string;
  tabIconDefault: string;
  tabIconSelected: string;
  primary: string;
  success: string;
  error: string;
};

export type SwitchColors = {
  /** Off-state switch track */
  switchTrackOff: string;
  /** Off-state switch thumb */
  switchThumbOff: string;
};

/**
 * Adjusts text-role tokens so they are readable on every surface of the theme.
 * `mode` decides the direction: light themes darken, dark themes lighten.
 */
export function adjustTextContrast<T extends ContrastAdjustable>(base: T, mode: "light" | "dark"): T & SwitchColors {
  const pole = mode === "dark" ? "#FFFFFF" : "#000000";
  const bg = base.background;
  const surfaces = [
    flattenColor(base.background, bg),
    flattenColor(base.backgroundSecondary, bg),
    flattenColor(base.surface, bg),
    flattenColor(base.surfaceElevated, bg),
  ];
  const bar = surfaces[3]!;
  const pill = tabActivePillColor(base.primary, base.surfaceElevated, bg);

  const textMuted = ensureContrastOn(base.textMuted, base.text, surfaces);
  const tint = ensureContrastOn(base.tint, pole, surfaces);
  const link = ensureContrastOn(base.link, pole, surfaces);
  const success = ensureContrastOn(base.success, pole, surfaces);
  const error = ensureContrastOn(base.error, pole, surfaces);
  const tabIconDefault = ensureContrastOn(base.tabIconDefault, base.text, [bar]);
  const tabIconSelected = ensureContrastOn(base.tabIconSelected, base.text, [pill]);

  // Off switch: track must stand out from the settings card (surfaceElevated) and other surfaces;
  // thumb must stand out from the track. Thumb takes the surface color when that is enough,
  // otherwise black or white.
  const switchTrackOff = ensureContrastOn(flattenColor(base.surfaceBorder, surfaces[2]!), pole, surfaces, UI_MIN_CONTRAST);
  const thumbPreferred = surfaces[2]!;
  const switchThumbOff =
    contrastRatio(thumbPreferred, switchTrackOff) >= UI_MIN_CONTRAST
      ? thumbPreferred
      : highestContrastCandidate(switchTrackOff, ["#FFFFFF", "#000000"]);

  return {
    ...base,
    textMuted,
    tint,
    link,
    success,
    error,
    tabIconDefault,
    tabIconSelected,
    switchTrackOff,
    switchThumbOff,
  };
}
