/**
 * Typed i18n helper for GDOT-chat (Option C + Option 3 compressed locale packs).
 * - Source of truth & built-in fallback: locales/en.ts
 * - Non-en locales load lazily from SHA-256-verified gzipped packs (only active locale in RAM)
 * - Type-safe keys and {placeholder} checking at compile time
 * - Full CLDR 6-category plurals (zero/one/two/few/many/other) with Hermes-safe fallback
 * - RTL synchronization via I18nManager + Unicode LTR isolation helper
 */
import * as Localization from "expo-localization";
import { useEffect, useState } from "react";
import { I18nManager } from "react-native";

import { EN_MESSAGES, type MessageKey } from "@/locales/en";
import { getActiveDigitsPreference, setActiveCalendarPreference, setActiveDigitsPreference } from "./format";
import { resolveDigitSystem, toLocaleDigits, type CalendarPreference, type DigitsPreference } from "./locale-conventions";
import {
  ALL_LOCALE_CODES,
  LOCALE_META_BY_CODE,
  LOCALE_META_LIST,
  matchDeviceLocale,
  RTL_LOCALES,
  VAZIRMATN_LOCALES,
  type AppLocale,
  type LanguagePreference,
  type LocaleMeta,
  type PackLocale,
} from "./locales-meta";
import { getCachedPack, loadLocalePack, loadPackSyncInNode } from "./pack-loader";
import { selectPluralCategory, type PluralCategory } from "./plural-rules";

export type { AppLocale, CalendarPreference, DigitsPreference, LanguagePreference, LocaleMeta, MessageKey, PackLocale, PluralCategory };
export { setActiveCalendarPreference, setActiveDigitsPreference };
export { ALL_LOCALE_CODES, LOCALE_META_BY_CODE, LOCALE_META_LIST, matchDeviceLocale, RTL_LOCALES, VAZIRMATN_LOCALES };

/** Extract "{placeholder}" names from a string literal type. */
type ExtractPlaceholders<S extends string> =
  S extends `${string}{${infer P}}${infer Rest}`
    ? P | ExtractPlaceholders<Rest>
    : never;

export type ParamsFor<K extends MessageKey> =
  ExtractPlaceholders<(typeof EN_MESSAGES)[K]> extends never
    ? undefined
    : Record<ExtractPlaceholders<(typeof EN_MESSAGES)[K]>, string | number>;

export type PluralForms = Partial<Record<PluralCategory, MessageKey>> & { other: MessageKey };

let activeLocale: AppLocale = "en";
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function resolveDeviceLocale(): AppLocale {
  try {
    const locales = Localization.getLocales?.();
    if (Array.isArray(locales)) {
      for (const entry of locales) {
        const matched = matchDeviceLocale(entry);
        if (matched) return matched;
      }
    }
  } catch {
    // Non-native test or web fallback.
  }
  return "en";
}

export function resolveLocale(pref: LanguagePreference): AppLocale {
  return pref === "system" ? resolveDeviceLocale() : pref;
}

export function getActiveLocale(): AppLocale {
  return activeLocale;
}

export function isRtlLocale(locale: AppLocale = activeLocale): boolean {
  return RTL_LOCALES.has(locale);
}

export function usesVazirmatnFont(locale: AppLocale = activeLocale): boolean {
  return VAZIRMATN_LOCALES.has(locale);
}

/** Switch active locale synchronously (auto-loads pack synchronously in Node tests; kicks off async load on RN). */
export function setActiveLocale(locale: AppLocale): void {
  if (locale !== "en" && !getCachedPack(locale)) {
    const syncLoaded = loadPackSyncInNode(locale);
    if (!syncLoaded) {
      void loadLocalePack(locale).then((loaded) => {
        if (loaded && activeLocale === locale) notifyListeners();
      });
    }
  }
  if (activeLocale === locale) return;
  activeLocale = locale;
  notifyListeners();
}

/** Load the pack for `locale` before switching active locale; falls back to en silently on error. */
export async function ensureLocaleLoaded(locale: AppLocale): Promise<AppLocale> {
  if (locale === "en") {
    setActiveLocale("en");
    return "en";
  }
  const loaded = await loadLocalePack(locale);
  const next: AppLocale = loaded ? locale : "en";
  if (activeLocale !== next) {
    activeLocale = next;
  }
  notifyListeners();
  return next;
}

export function syncRtlDirection(locale: AppLocale): { needsRestart: boolean } {
  const rtl = isRtlLocale(locale);
  const needsRestart = I18nManager.isRTL !== rtl;
  try {
    I18nManager.allowRTL(rtl);
    I18nManager.forceRTL(rtl);
  } catch {
    // Ignore in headless test environments.
  }
  return { needsRestart };
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook that re-renders when the active locale changes or its pack finishes loading. */
export function useI18n() {
  // A new snapshot is needed even when the locale code stays the same:
  // the locale can become active before its asynchronous pack load completes.
  const [snapshot, setSnapshot] = useState(() => ({ locale: activeLocale }));
  useEffect(() => subscribeLocale(() => setSnapshot({ locale: activeLocale })), []);
  const { locale } = snapshot;
  return {
    locale,
    isRtl: isRtlLocale(locale),
    t,
    tPlural,
  };
}

function interpolate(
  template: string,
  params: Record<string, string | number> | undefined,
  locale: AppLocale,
): string {
  if (!params) return template;
  const digitSystem = resolveDigitSystem(locale, getActiveDigitsPreference());
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
    const val = params[name];
    const raw = String(val);
    if (digitSystem !== "latn") {
      if (typeof val === "number") return toLocaleDigits(val, digitSystem);
      if (!raw.startsWith("\u2066") && !/^(?:https?:|gdotchat:|gdot-s1-|sha256\/|@)/.test(raw)) {
        return toLocaleDigits(raw, digitSystem);
      }
    }
    return raw;
  });
}

function activeCatalogFor(locale: AppLocale): Record<MessageKey, string> | null {
  if (locale === "en") return EN_MESSAGES;
  return getCachedPack(locale) ?? loadPackSyncInNode(locale);
}

/** Translate a message key with compile-time key and placeholder checking. */
export function t<K extends MessageKey>(
  ...args: ParamsFor<K> extends undefined ? [key: K] : [key: K, params: ParamsFor<K>]
): string {
  const [key, params] = args;
  const catalog = activeCatalogFor(activeLocale);
  const template = catalog?.[key] ?? EN_MESSAGES[key];
  return interpolate(template, params as Record<string, string | number> | undefined, activeLocale);
}

/**
 * Plural-aware translation supporting all 6 CLDR categories (zero/one/two/few/many/other)
 * with built-in Hermes-safe fallback and 'other' fallback when a category is omitted.
 */
export function tPlural(
  count: number,
  forms: PluralForms,
  params?: Record<string, string | number>,
  locale: AppLocale = activeLocale,
): string {
  const catalog = activeCatalogFor(locale);
  const effectiveLocale: AppLocale = catalog ? locale : "en";
  const category = selectPluralCategory(count, effectiveLocale);
  let template: string | undefined;
  const explicitKey = forms[category];
  if (explicitKey) {
    template = catalog?.[explicitKey] ?? EN_MESSAGES[explicitKey];
  } else if (forms.other.endsWith(".other")) {
    const derivedKey = `${forms.other.slice(0, -6)}.${category}`;
    template = (catalog as Record<string, string> | null)?.[derivedKey];
  }
  if (template === undefined) {
    template = catalog?.[forms.other] ?? EN_MESSAGES[forms.other];
  }
  return interpolate(template, { count, ...params }, effectiveLocale);
}

/**
 * Wrap LTR-only tokens (usernames, @server, URLs, security codes, safety numbers)
 * in Unicode Left-to-Right Isolate (U+2066 .. U+2069) when the active locale is RTL.
 */
export function ltrIsolate(text: string, locale: AppLocale = activeLocale): string {
  return isRtlLocale(locale) ? `\u2066${text}\u2069` : text;
}

export function getVazirmatnFontFamily(weight?: string | number): string {
  const w = String(weight ?? "400");
  if (w === "bold" || w === "700" || w === "800" || w === "900") return "Vazirmatn-Bold";
  if (w === "600") return "Vazirmatn-Bold";
  return "Vazirmatn-Regular";
}
