/**
 * Meta (timestamp / ticks / duration) colors for chat message bubbles.
 *
 * Kinds, by what the meta text is drawn on:
 *   - received: text bubbles from the peer, on `surfaceElevated`;
 *   - sent:     text bubbles from me, on `primary`;
 *   - media:    voice/video bubbles are transparent, so the time sits on the chat background
 *               (`background`), for both directions.
 *
 * The preferred (soft, "secondary") color is the theme's `textMuted` for received/media and the
 * theme's `onPrimary` at 70% alpha for sent (the old hard-coded look was white at 70%, which is the
 * same thing when onPrimary is white). If that is below 4.5:1 against its bubble, it is blended
 * toward the theme's `text` (received/media) or, for sent, toward the most readable of
 * [onPrimary, white, black], until it reaches 4.5:1. See lib/ui/contrast.ts.
 *
 * Optional palette overrides (`bubbleMetaReceived` / `bubbleMetaSent` / `bubbleMetaMedia`) pin a
 * color for a theme + mode. The contrast test over all themes fails if an override is too faint.
 */

import type { AppColorScheme } from "@/constants/theme";

import {
  highestContrastCandidate,
  META_MIN_CONTRAST_RATIO,
  readableMetaColor,
  withAlpha,
} from "./contrast";

export type BubbleMetaColors = {
  received: string;
  sent: string;
  media: string;
};

export type BubbleTickColors = {
  /** High-contrast "read" (seen) tick color on outgoing text/file bubbles (colors.primary). */
  sentRead: string;
  /** High-contrast "read" (seen) tick color on outgoing media bubbles (colors.background). */
  mediaRead: string;
  /** High-contrast "failed" tick color on outgoing text/file bubbles (colors.primary). */
  sentFailed: string;
  /** High-contrast "failed" tick color on outgoing media bubbles (colors.background). */
  mediaFailed: string;
};

/** Opacity of the "soft" timestamp look on sent bubbles (legacy hard-coded white was 70%). */
export const SENT_META_PREFERRED_ALPHA = 0.7;

export function computeBubbleMetaColors(colors: AppColorScheme): BubbleMetaColors {
  const sentPreferred = withAlpha(colors.onPrimary, SENT_META_PREFERRED_ALPHA);
  const sentFallback = highestContrastCandidate(colors.primary, [
    colors.onPrimary,
    "#FFFFFF",
    "#000000",
  ]);
  return {
    received:
      colors.bubbleMetaReceived ??
      readableMetaColor(colors.textMuted, colors.text, colors.surfaceElevated, META_MIN_CONTRAST_RATIO),
    sent:
      colors.bubbleMetaSent ??
      readableMetaColor(sentPreferred, sentFallback, colors.primary, META_MIN_CONTRAST_RATIO),
    media:
      colors.bubbleMetaMedia ??
      readableMetaColor(colors.textMuted, colors.text, colors.background, META_MIN_CONTRAST_RATIO),
  };
}

export function computeBubbleTickColors(colors: AppColorScheme): BubbleTickColors {
  const sentFallback = highestContrastCandidate(colors.primary, [
    colors.onPrimary,
    "#FFFFFF",
    "#000000",
  ]);
  return {
    sentRead: readableMetaColor(
      colors.accentGlow,
      sentFallback,
      colors.primary,
      META_MIN_CONTRAST_RATIO,
    ),
    mediaRead: readableMetaColor(
      colors.tint,
      colors.text,
      colors.background,
      META_MIN_CONTRAST_RATIO,
    ),
    sentFailed: readableMetaColor(
      colors.error,
      sentFallback,
      colors.primary,
      META_MIN_CONTRAST_RATIO,
    ),
    mediaFailed: readableMetaColor(
      colors.error,
      colors.text,
      colors.background,
      META_MIN_CONTRAST_RATIO,
    ),
  };
}

const cache = new WeakMap<AppColorScheme, BubbleMetaColors>();

/** Cached per colors object (the theme store hands out stable palette objects). */
export function bubbleMetaColorsFor(colors: AppColorScheme): BubbleMetaColors {
  let v = cache.get(colors);
  if (!v) {
    v = computeBubbleMetaColors(colors);
    cache.set(colors, v);
  }
  return v;
}

const tickCache = new WeakMap<AppColorScheme, BubbleTickColors>();

/** Cached per colors object for read/failed delivery tick accent colors. */
export function bubbleTickColorsFor(colors: AppColorScheme): BubbleTickColors {
  let v = tickCache.get(colors);
  if (!v) {
    v = computeBubbleTickColors(colors);
    tickCache.set(colors, v);
  }
  return v;
}
