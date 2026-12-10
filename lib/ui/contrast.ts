/**
 * WCAG 2.x contrast helpers + a deterministic "readable meta color" for small
 * secondary text on chat bubbles (timestamps, delivery ticks, durations).
 *
 * `readableMetaColor(preferred, fallbackText, background, minRatio)`:
 *   - if `preferred` (as displayed over `background`) already reaches `minRatio`, return it unchanged;
 *   - otherwise blend the visible `preferred` color toward `fallbackText` in fixed 1% steps and
 *     return the first step that reaches `minRatio` (opaque #RRGGBB);
 *   - if even `fallbackText` is not enough, return the sampled blend with the highest contrast
 *     (the best color on the segment between the two colors).
 *
 * The result is always a point on the straight line between the preferred and fallback colors,
 * both composited over the background, so it never leaves the palette's own colors. Same input,
 * same output; no randomness, no theme-specific tables.
 */

export type RGBA = [number, number, number, number];

/** WCAG AA for normal/small text (bubble timestamps are 10–11px). */
export const META_MIN_CONTRAST_RATIO = 4.5;

/** Number of equal steps on the preferred → fallback segment (1% each). */
export const META_BLEND_STEPS = 100;

export function parseColor(c: string): RGBA {
  const s = c.trim();
  if (s.startsWith("#")) {
    const h = s.slice(1);
    const full = h.length === 3 || h.length === 4 ? h.split("").map((x) => x + x).join("") : h;
    if ((full.length !== 6 && full.length !== 8) || !/^[0-9a-fA-F]+$/.test(full)) {
      throw new Error(`unsupported color ${c}`);
    }
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), full.length === 8 ? n(6) / 255 : 1];
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (!m) throw new Error(`unsupported color ${c}`);
  const v = m[1]!.split(",").map((x) => Number(x.trim()));
  if (v.length < 3 || v.some((x) => Number.isNaN(x))) throw new Error(`unsupported color ${c}`);
  return [v[0]!, v[1]!, v[2]!, v[3] ?? 1];
}

/** Alpha-composite `fg` over an opaque `bg`. */
export function composite(fg: RGBA, bg: RGBA): RGBA {
  const a = fg[3];
  return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
}

export function relativeLuminance([r, g, b]: RGBA): number {
  const f = (x: number) => {
    const v = x / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function ratio(l1: number, l2: number): number {
  const [hi, lo] = [l1, l2].sort((a, b) => b - a) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const OPAQUE_WHITE: RGBA = [255, 255, 255, 1];

/**
 * Contrast ratio of `fg` over `bg`. Translucent colors are composited: `bg` over `behind`
 * (the page behind a translucent surface), then `fg` over that.
 */
export function contrastRatio(fg: string, bg: string, behind = "#FFFFFF"): number {
  const base = composite(parseColor(bg), parseColor(behind));
  const top = composite(parseColor(fg), base);
  return ratio(relativeLuminance(top), relativeLuminance(base));
}

export function toHex([r, g, b]: RGBA): string {
  const h = (x: number) => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`.toUpperCase();
}

/** Same RGB as `color`, with its alpha multiplied by `alpha` (e.g. theme onPrimary at 70%). */
export function withAlpha(color: string, alpha: number): string {
  const [r, g, b, a] = parseColor(color);
  const out = Math.round(a * alpha * 1000) / 1000;
  return `rgba(${r},${g},${b},${out})`;
}

/**
 * The candidate with the highest contrast against `background` (first one wins ties), so the
 * order expresses preference: e.g. [theme onPrimary, white, black].
 */
export function highestContrastCandidate(background: string, candidates: readonly string[]): string {
  if (candidates.length === 0) throw new Error("no candidates");
  let best = candidates[0]!;
  let bestRatio = contrastRatio(best, background);
  for (const c of candidates.slice(1)) {
    const r = contrastRatio(c, background);
    if (r > bestRatio) {
      best = c;
      bestRatio = r;
    }
  }
  return best;
}

function mix(a: RGBA, b: RGBA, t: number): RGBA {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, 1];
}

export function readableMetaColor(
  preferred: string,
  fallbackText: string,
  background: string,
  minRatio: number = META_MIN_CONTRAST_RATIO,
  steps: number = META_BLEND_STEPS,
): string {
  if (contrastRatio(preferred, background) >= minRatio) return preferred;

  const base = composite(parseColor(background), OPAQUE_WHITE);
  const baseLum = relativeLuminance(base);
  const start = composite(parseColor(preferred), base);
  const end = composite(parseColor(fallbackText), base);

  let bestColor = toHex(end);
  let bestRatio = -1;
  const n = Math.max(1, Math.floor(steps));
  for (let i = 1; i <= n; i++) {
    const hex = toHex(mix(start, end, i / n));
    // Evaluate the rounded 8-bit color that will actually be rendered.
    const r = ratio(relativeLuminance(parseColor(hex)), baseLum);
    if (r >= minRatio) return hex;
    if (r > bestRatio) {
      bestRatio = r;
      bestColor = hex;
    }
  }
  return bestColor;
}
